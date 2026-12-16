import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import parsePrismaCategory from '@/utils/parsePrismaCategory.js';
import { requireSpaceAccess } from '@/utils/access.js';
import { fileManager } from '@/cdn/FileManager.js';
import { deleteTranscriptDataOfThreads } from '@/services/callTranscripts/callTranscriptCleanup.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import type { Category } from '@/types/types.js';

/**
 * Droits sur une catégorie : résolus sur son espace (surcharges comprises) et
 * réservés aux membres de cet espace — ils étaient résolus sur la seule org,
 * si bien qu'un DENY posé sur l'espace restait sans effet (audit QA13).
 */
async function resolveCategoryPermission(userId: string, catId: string) {
    const cat = await prisma.category.findUnique({
        where: { id: catId },
        select: { organizationId: true, workspaceId: true, workspace: { select: { orgId: true } } },
    });
    const orgId = cat?.organizationId ?? cat?.workspace?.orgId;
    if (!cat || !orgId) return { cat: null, perm: null };
    if (cat.workspaceId) {
        const access = await requireSpaceAccess(userId, cat.workspaceId);
        return { cat, perm: access.ok ? access.perm : null };
    }
    return { cat, perm: await getPermission(userId, { orgId }) };
}

/** Catégories de l'accueil de l'org (GET /categories/org/:orgId). */
export async function listOrgCategories(userId: string, orgId: string): Promise<ServiceResult<Category[]>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, 'Forbidden');

    const categories = await prisma.category.findMany({ where: { organizationId: orgId }, orderBy: { index: 'asc' } });
    return ok(categories.map(cat => parsePrismaCategory(cat)));
}

/** Catégories d'un espace (GET /categories/space/:spaceId). */
export async function listSpaceCategories(userId: string, spaceId: string): Promise<ServiceResult<Category[]>> {
    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) return fail(403, 'Forbidden');

    const categories = await prisma.category.findMany({
        where: { workspaceId: spaceId, membersId: { has: userId } },
        orderBy: { index: 'asc' },
    });
    return ok(categories.map(cat => parsePrismaCategory(cat)));
}

export interface UpdateCategoryInput {
    name?: string;
    index?: number;
}

/** Renomme ou déplace une catégorie (PATCH /categories/:catId). */
export async function updateCategory(userId: string, catId: string, input: UpdateCategoryInput): Promise<ServiceResult<Category>> {
    const { cat, perm } = await resolveCategoryPermission(userId, catId);
    if (!cat) return fail(404, 'Category not found');
    if (!perm || !perm.permissions['CATEGORY_MANAGE']) return fail(403, 'Forbidden');

    const category = await prisma.category.update({
        where: { id: catId },
        data: {
            ...(input.name && { name: input.name }),
            ...(input.index !== undefined && { index: input.index }),
        },
    });
    return ok(parsePrismaCategory(category));
}

/** Supprime une catégorie ET ses salons, en cascade (DELETE /categories/:catId). */
export async function deleteCategory(userId: string, catId: string): Promise<ServiceResult<{ threadsDeleted: number }>> {
    const { cat, perm } = await resolveCategoryPermission(userId, catId);
    if (!cat) return fail(404, 'Category not found');
    if (!perm || !perm.permissions['CATEGORY_MANAGE']) return fail(403, 'Forbidden');

    // La suppression part en cascade sur les salons : pas question d'effacer
    // un salon privé auquel on n'a pas accès (audit QA13).
    const threads = await prisma.thread.findMany({ where: { categoryId: catId }, select: { id: true, isPrivate: true, membersId: true } });
    if (!perm.isOwner && threads.some(t => t.isPrivate && !t.membersId.includes(userId))) {
        return fail(403, 'Cette catégorie contient un salon privé auquel vous n\'avez pas accès');
    }

    // La cascade Thread -> Message -> StoredFile supprime les lignes, jamais
    // les blobs chiffrés sur disque : on les efface d'abord, comme
    // DELETE /threads/:id.
    const attachments = await prisma.storedFile.findMany({
        where: { message: { thread: { categoryId: catId } } },
        select: { id: true },
    });
    for (const file of attachments) {
        await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /categories] Failed to delete attachment file', file.id, err));
    }

    // Transcriptions d'appel des salons (L19a) : leurs fichiers ne sont plus lisibles sans la clé des salons.
    await deleteTranscriptDataOfThreads(prisma, threads.map(t => t.id), (id) => fileManager.deleteFile(id));

    await prisma.category.delete({ where: { id: catId } });
    return ok({ threadsDeleted: threads.length });
}

/** Garde des outils IA : la catégorie doit appartenir à l'org de la conversation (l'identifiant vient du modèle, cf. audit QI8). */
export async function ensureCategoryInOrg(orgId: string, catId: string): Promise<ServiceResult<null>> {
    const cat = await prisma.category.findFirst({
        where: { id: catId, OR: [{ organizationId: orgId }, { workspace: { orgId } }] },
        select: { id: true },
    });
    return cat ? ok(null) : fail(404, 'Catégorie introuvable dans cette organisation.');
}

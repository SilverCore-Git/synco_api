import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import parsePrismaWorkSpace from '@/utils/parsePrismaWorkSpace.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

export interface CreateSpaceMetaInput {
    name: string;
    logo?: string;
    membersId?: string[];
}

/** Crée un WorkSpace (métadonnées + catégories par défaut) — ne crée aucun salon à l'intérieur. */
export async function createSpaceMeta(userId: string, orgId: string, input: CreateSpaceMetaInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm || !perm.permissions['SPACE_CREATE']) {
        return fail(403, 'Forbidden: you do not have permission to create workspaces');
    }

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organization not found');

    // Le créateur doit pouvoir accéder à son propre espace (isSpaceMember ne
    // passe que par membersId ou l'appartenance à l'org) — sans cet ajout,
    // un créateur qui n'est pas owner d'org et n'a pas listé son propre id
    // se retrouvait exclu de l'espace qu'il vient de créer.
    const membersId = Array.from(new Set([...(input.membersId || []), userId]));

    // Même règle que PATCH /:spaceId/members (§3) : un membre assigné à
    // l'espace à la création doit appartenir à l'organisation, sinon un
    // tiers extérieur reçoit l'arborescence de l'espace et les événements
    // temps réel de sa room (audit QA19).
    if (membersId.length > 0) {
        const validSpaceMembers = await prisma.orgMember.count({
            where: { userId: { in: membersId }, organizationId: orgId },
        });
        if (validSpaceMembers !== membersId.length) {
            return fail(400, "Un ou plusieurs membres ne font pas partie de l'organisation");
        }
    }

    const workspace = await prisma.workSpace.create({
        data: {
            orgId,
            name: input.name,
            ownerId: userId,
            membersId,
            logo: input.logo || '',
            categories: {
                create: [
                    { name: 'Salons textuels', index: 0, ownerId: userId, membersId },
                    { name: 'Salons vocaux', index: 1, ownerId: userId, membersId }
                ]
            }
        },
        include: { categories: true }
    });

    return ok(parsePrismaWorkSpace(workspace));
}

export interface UpdateSpaceMetaInput {
    name?: string;
    logo?: string;
}

export async function updateSpaceMeta(userId: string, spaceId: string, input: UpdateSpaceMetaInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { spaceId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['SPACE_MANAGE'])) {
        return fail(403, 'Forbidden: you do not have permission to update this workspace');
    }

    const workspace = await prisma.workSpace.update({
        where: { id: spaceId },
        data: {
            ...(input.name && { name: input.name }),
            ...(input.logo && { logo: input.logo }),
        },
        include: {
            categories: { orderBy: { index: 'asc' } },
            threads: {
                where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
                orderBy: { index: 'asc' },
            },
        },
    });

    return ok(parsePrismaWorkSpace(workspace));
}

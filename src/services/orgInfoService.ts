import { prisma } from '@/lib/prisma.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import getPermission from '@/utils/getPermission.js';
import { requireSpaceAccess } from '@/utils/access.js';

/**
 * Outils IA d'exploration de l'organisation.
 *
 * L'identifiant d'espace vient des arguments de l'outil — donc du modèle,
 * pilotable par injection de prompt, ou directement de la route
 * POST /ai/tools/:name/execute. Il est recoupé avec l'org du contexte et avec
 * l'appartenance de l'appelant : list_threads listait les salons (privés
 * compris, noms déchiffrés) de n'importe quel espace de la plateforme
 * (audit QI8).
 */
export async function listSpaces(userId: string, orgId: string): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    const spaces = await prisma.workSpace.findMany({
        where: perm.isOwner ? { orgId } : { orgId, membersId: { has: userId } },
        select: { id: true, name: true, logo: true },
        orderBy: { createdAt: 'asc' },
    });
    return ok(spaces);
}

/** Plafond de salons rendus (outils de l'agent : une org compte beaucoup de salons). */
const THREADS_TAKE = 200;

export async function listThreads(userId: string, orgId: string, spaceId?: string): Promise<ServiceResult<any>> {
    if (spaceId) {
        const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true } });
        if (!space) return fail(404, 'Espace introuvable dans cette organisation.');
        const access = await requireSpaceAccess(userId, spaceId);
        if (!access.ok) return fail(access.status, access.error);
    } else if (!(await getPermission(userId, { orgId }))) {
        return fail(403, "Vous n'êtes pas membre de cette organisation.");
    }
    const threads = await prisma.thread.findMany({
        where: spaceId
            ? { workspaceId: spaceId, OR: [{ isPrivate: false }, { membersId: { has: userId } }] }
            : { organizationId: orgId, OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
        select: { id: true, name: true, type: true, workspaceId: true, isPrivate: true },
        orderBy: { index: 'asc' },
        take: THREADS_TAKE,
    });
    return ok(threads);
}

export async function listMembers(orgId: string): Promise<ServiceResult<any>> {
    const members = await prisma.orgMember.findMany({
        where: { organizationId: orgId },
        include: { user: { select: { id: true, name: true, avatarUrl: true } } },
    });
    return ok(members.map((m) => ({ id: m.user.id, name: m.user.name, avatarUrl: m.user.avatarUrl })));
}

import { prisma } from '@/lib/prisma.js';

/**
 * Réduit une liste d'ids utilisateur aux seuls membres réels de l'organisation.
 * Empêche d'inviter/assigner (et donc de notifier) un utilisateur avec lequel
 * l'appelant ne partage aucune organisation — cf. audit N3 (contournement de M11
 * via attendeeIds/assigneeIds non filtrés).
 */
export async function filterOrgMemberIds(orgId: string, userIds: string[]): Promise<string[]> {
    const uniqueIds = Array.from(new Set(userIds));
    if (uniqueIds.length === 0) return [];

    const members = await prisma.orgMember.findMany({
        where: { organizationId: orgId, userId: { in: uniqueIds } },
        select: { userId: true }
    });

    const memberIds = new Set(members.map(m => m.userId));
    return uniqueIds.filter(id => memberIds.has(id));
}

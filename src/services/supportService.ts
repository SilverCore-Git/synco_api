import { prisma } from '@/lib/prisma.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';

/**
 * Rôle dans l'équipe support (SUPPORT_FEATURE.md §1) :
 * équipe support = super-admin + AdminGrant + ModeratorGrant.
 * Un modérateur n'a PAS accès à /api/admin (seul adminMiddleware le permet,
 * et il ne regarde que AdminGrant/super-admin) — ce rôle est distinct de
 * celui du panel admin, même si l'équipe support les recoupe tous les deux.
 */
export type SupportRole = 'superadmin' | 'admin' | 'moderator' | null;

/**
 * Résout le rôle support d'un utilisateur. Une seule requête (OR) plutôt que
 * deux lectures séquentielles — ce helper est appelé sur chaque route et
 * chaque événement WebSocket support, mieux vaut qu'il reste bon marché.
 */
export async function getSupportRole(userId: string): Promise<SupportRole> {
    if (userId === SUPER_ADMIN_ID) return 'superadmin';

    const [adminGrant, moderatorGrant] = await Promise.all([
        prisma.adminGrant.findUnique({ where: { userId }, select: { userId: true } }),
        prisma.moderatorGrant.findUnique({ where: { userId }, select: { userId: true } }),
    ]);
    if (adminGrant) return 'admin';
    if (moderatorGrant) return 'moderator';
    return null;
}

/** Vrai si `userId` fait partie de l'équipe support (quel que soit le rôle). */
export async function isSupportStaff(userId: string): Promise<boolean> {
    return (await getSupportRole(userId)) !== null;
}

/**
 * Liste des membres de l'équipe support (super-admin + AdminGrant +
 * ModeratorGrant), sans doublon : le super-admin a pu aussi recevoir un
 * AdminGrant par erreur de données, mais il ne compte qu'une fois.
 */
export async function getSupportStaffIds(): Promise<string[]> {
    const [admins, moderators] = await Promise.all([
        prisma.adminGrant.findMany({ select: { userId: true } }),
        prisma.moderatorGrant.findMany({ select: { userId: true } }),
    ]);
    const ids = new Set<string>([SUPER_ADMIN_ID, ...admins.map((a) => a.userId), ...moderators.map((m) => m.userId)]);
    return [...ids];
}

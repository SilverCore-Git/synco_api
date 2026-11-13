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

/**
 * Supprime toutes les notifications (client comme équipe) qui pointent vers
 * ces tickets. Les notifications n'ont pas de clé étrangère vers le ticket
 * (le lien vit dans `data.ticketId`) : sans ce nettoyage, un ticket supprimé
 * — p. ex. en cascade avec le compte de son créateur — laisse chez chaque
 * modérateur des notifications non lues qu'aucune ouverture de ticket ne
 * pourra plus jamais marquer lues (favicon « 9+ » permanent).
 */
export async function deleteSupportTicketNotifications(ticketIds: string[]): Promise<number> {
    if (ticketIds.length === 0) return 0;
    const { count } = await prisma.notification.deleteMany({
        where: {
            type: { in: ['SUPPORT_TICKET_NEW', 'SUPPORT_TICKET_ASSIGNED', 'SUPPORT_TICKET_REPLY', 'SUPPORT_TICKET_MENTION', 'SUPPORT_TICKET_STATUS', 'SUPPORT_TICKET_PRIORITY'] },
            OR: ticketIds.map((id) => ({ data: { path: ['ticketId'], equals: id } })),
        },
    });
    return count;
}

/**
 * À appeler AVANT `prisma.user.delete` : ses tickets partent en cascade
 * (SupportTicket.creator onDelete: Cascade), il faut donc relever leurs ids
 * tant qu'ils existent encore.
 */
export async function deleteSupportNotificationsForCreator(userId: string): Promise<number> {
    const tickets = await prisma.supportTicket.findMany({ where: { creatorId: userId }, select: { id: true } });
    return deleteSupportTicketNotifications(tickets.map((t) => t.id));
}

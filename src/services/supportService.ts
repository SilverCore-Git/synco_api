import { prisma } from '@/lib/prisma.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import { io } from '@/websocket/ws.js';
import type { Prisma, SupportTicketStatus } from '@prisma/client';
import { fail, ok, type ServiceResult } from '@/services/ai/serviceResult.js';
import { parsePlanHeader } from '@/services/aiRuntime/actionPlanSchemas.js';
import { defaultConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx } from '@/services/aiRuntime/conversationResult.js';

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

// ---------------------------------------------------------------------------
// DTO — projection serveur (SUPPORT_FEATURE.md §4)
// ---------------------------------------------------------------------------

export type LiteUser = { id: string; name: string; avatarUrl: string | null };

export const userLiteSelect = { id: true, name: true, avatarUrl: true } as const;

export function toUserLite(user: LiteUser | null | undefined): LiteUser | null {
    if (!user) return null;
    return { id: user.id, name: user.name, avatarUrl: user.avatarUrl };
}

export type KeyRow = {
    kind: string;
    encryptedKey: string;
    staffKeyVersion: number | null;
    creatorId: string | null;
    commitment: string | null;
    signature: string | null;
};

export function toKeyDTO(key: KeyRow | null | undefined) {
    if (!key) return null;
    return {
        kind: key.kind as 'PUBLIC' | 'INTERNAL',
        encryptedKey: key.encryptedKey,
        staffKeyVersion: key.staffKeyVersion,
        creatorId: key.creatorId,
        commitment: key.commitment,
        signature: key.signature,
    };
}

export const ticketWithRelationsInclude = {
    organization: { select: { id: true, name: true } },
    assignee: { select: userLiteSelect },
    // publicSignKey : nécessaire à l'équipe pour vérifier l'enveloppe FC4
    // d'une clé de ticket créée par ce client (SUPPORT_FEATURE.md §2.2).
    creator: { select: { ...userLiteSelect, email: true, publicSignKey: true } },
    keys: true,
    tags: { include: { tag: { select: { id: true, name: true, color: true } } } },
} satisfies Prisma.SupportTicketInclude;

export type TicketWithRelations = Prisma.SupportTicketGetPayload<{ include: typeof ticketWithRelationsInclude }>;

/** Vue client (§4 SupportTicketClientDTO) : jamais INTERNAL, jamais les tags. */
export function toClientDTO(ticket: TicketWithRelations, viewerId: string) {
    const myKey = ticket.keys.find((k) => k.kind === 'PUBLIC' && k.userId === viewerId) ?? null;
    return {
        id: ticket.id,
        number: ticket.number,
        titleCipher: ticket.titleCipher,
        titleIv: ticket.titleIv,
        organization: ticket.organization,
        status: ticket.status,
        priority: ticket.priority,
        assignee: toUserLite(ticket.assignee),
        createdAt: ticket.createdAt.toISOString(),
        updatedAt: ticket.updatedAt.toISOString(),
        lastMessageAt: ticket.lastMessageAt.toISOString(),
        closedAt: ticket.closedAt ? ticket.closedAt.toISOString() : null,
        myKey: toKeyDTO(myKey),
    };
}

/** Vue équipe (§4 SupportTicketStaffDTO) : jamais exposée au client. */
export function toStaffDTO(ticket: TicketWithRelations) {
    const publicStaffKey = ticket.keys.find((k) => k.kind === 'PUBLIC' && k.staffKeyVersion != null) ?? null;
    const internalStaffKey = ticket.keys.find((k) => k.kind === 'INTERNAL' && k.staffKeyVersion != null) ?? null;
    return {
        id: ticket.id,
        number: ticket.number,
        titleCipher: ticket.titleCipher,
        titleIv: ticket.titleIv,
        organization: ticket.organization,
        status: ticket.status,
        priority: ticket.priority,
        assignee: toUserLite(ticket.assignee),
        createdAt: ticket.createdAt.toISOString(),
        updatedAt: ticket.updatedAt.toISOString(),
        lastMessageAt: ticket.lastMessageAt.toISOString(),
        closedAt: ticket.closedAt ? ticket.closedAt.toISOString() : null,
        creator: {
            id: ticket.creator.id, name: ticket.creator.name, avatarUrl: ticket.creator.avatarUrl,
            email: ticket.creator.email, publicSignKey: ticket.creator.publicSignKey,
        },
        tags: ticket.tags.map((t) => t.tag),
        publicStaffKey: toKeyDTO(publicStaffKey),
        internalStaffKey: toKeyDTO(internalStaffKey),
    };
}

export async function loadTicket(id: string): Promise<TicketWithRelations | null> {
    return prisma.supportTicket.findUnique({ where: { id }, include: ticketWithRelationsInclude });
}

export type EventRow = { id: string; ticketId: string; type: string; actorId: string | null; data: unknown; createdAt: Date };

export async function toEventDTO(event: EventRow) {
    const actor = event.actorId ? await prisma.user.findUnique({ where: { id: event.actorId }, select: userLiteSelect }) : null;
    return {
        id: event.id,
        ticketId: event.ticketId,
        type: event.type,
        actor: toUserLite(actor),
        data: (event.data as Record<string, unknown> | null) ?? null,
        createdAt: event.createdAt.toISOString(),
    };
}

/**
 * Journalise un événement de ticket (§5/§6) — toujours en base, émission WS
 * côté appelant. `actorId` n'est pas une relation Prisma (pas de FK formelle,
 * même convention que Message.webhookCreatorId) : l'auteur est résolu à la
 * lecture (toEventDTO), pas via `include`.
 */
export async function recordEvent(ticketId: string, type: Prisma.SupportTicketEventCreateInput['type'], actorId: string | null, data?: Record<string, unknown>): Promise<EventRow> {
    return prisma.supportTicketEvent.create({ data: { ticketId, type, actorId, data: data ?? undefined } });
}

/** Diffuse le ticket mis à jour selon le destinataire (§6 "support:ticket-updated"). */
export async function broadcastTicketUpdated(ticket: TicketWithRelations) {
    io.to(`user:${ticket.creatorId}`).emit('support:ticket-updated', { scope: 'client', ticket: toClientDTO(ticket, ticket.creatorId) });
    io.to('support-staff').emit('support:ticket-updated', { scope: 'staff', ticket: toStaffDTO(ticket) });
}

export async function broadcastEvent(ticketId: string, event: EventRow): Promise<void> {
    const dto = await toEventDTO(event);
    io.to(`support:${ticketId}`).emit('support:event', dto);
    io.to(`support:${ticketId}:internal`).emit('support:event', dto);
    io.to('support-staff').emit('support:event', dto);
}


// ---------------------------------------------------------------------------
// Côté demandeur : mes tickets (routes REST, outils de l'agent)
// ---------------------------------------------------------------------------

/** Tickets listés au plus par appel : un demandeur en a au plus 10 d'ouverts, mais l'historique des clos grossit. */
export const MAX_LISTED_TICKETS = 50;

/**
 * Mes tickets (jamais ceux d'un autre, jamais les tags ni le canal interne : projection client). Même requête que
 * `GET /support/tickets` ; `status` filtre sur « ouverts » (ni RESOLVED ni CLOSED) ou « clos » (RESOLVED ou CLOSED).
 */
export async function listOwnTickets(userId: string, opts: { status?: 'open' | 'closed'; take?: number } = {}) {
    const closed: SupportTicketStatus[] = ['RESOLVED', 'CLOSED'];
    const tickets = await prisma.supportTicket.findMany({
        where: {
            creatorId: userId,
            ...(opts.status === 'open' ? { status: { notIn: closed } } : {}),
            ...(opts.status === 'closed' ? { status: { in: closed } } : {}),
        },
        include: ticketWithRelationsInclude,
        orderBy: { lastMessageAt: 'desc' },
        ...(opts.take ? { take: opts.take } : {}),
    });
    return tickets.map((t) => toClientDTO(t, userId));
}

/** Fermeture de MON ticket (`POST /support/tickets/:id/close`) : un ticket d'un autre ou déjà clos répond le même 404. */
export async function closeOwnTicket(userId: string, ticketId: string): Promise<ServiceResult<ReturnType<typeof toClientDTO> | { success: true }>> {
    const { count } = await prisma.supportTicket.updateMany({
        where: { id: ticketId, creatorId: userId, status: { not: 'CLOSED' } },
        data: { status: 'CLOSED', closedAt: new Date() },
    });
    if (count === 0) return fail(404, 'Ticket introuvable ou déjà clos');
    const event = await recordEvent(ticketId, 'CLOSED_BY_CLIENT', userId);
    const ticket = await loadTicket(ticketId);
    if (ticket) await broadcastTicketUpdated(ticket);
    void broadcastEvent(ticketId, event);
    return ok(ticket ? toClientDTO(ticket, userId) : { success: true });
}

/** Réouverture de MON ticket (`POST /support/tickets/:id/reopen`). */
export async function reopenOwnTicket(userId: string, ticketId: string): Promise<ServiceResult<ReturnType<typeof toClientDTO> | { success: true }>> {
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { creatorId: true, status: true, assigneeId: true } });
    if (!ticket || ticket.creatorId !== userId) return fail(404, 'Ticket introuvable');
    if (ticket.status !== 'RESOLVED' && ticket.status !== 'CLOSED') return fail(409, 'Ce ticket ne peut pas être réouvert.');
    const newStatus: SupportTicketStatus = ticket.assigneeId ? 'IN_PROGRESS' : 'PENDING';
    await prisma.supportTicket.update({ where: { id: ticketId }, data: { status: newStatus, closedAt: null } });
    const event = await recordEvent(ticketId, 'REOPENED_BY_CLIENT', userId);
    const updated = await loadTicket(ticketId);
    if (updated) await broadcastTicketUpdated(updated);
    void broadcastEvent(ticketId, event);
    return ok(updated ? toClientDTO(updated, userId) : { success: true });
}

/**
 * Lien objet ↔ action d'un plan (12 §4.2, `support.create`, `support.reply`) : en-tête `X-Synco-Plan` ou champ `plan`
 * du socket, même sens, aucun effet sur les droits ni sur la réponse. Un ticket n'a pas d'org : l'org est celle du
 * plan de l'utilisateur, et la sortie `{ id }` n'est enregistrée que si le ticket est LE SIEN (jamais le ticket d'un
 * autre, jamais un message du canal interne). Erreurs journalisées sans contenu.
 */
export async function recordSupportPlanOutput(
    userId: string,
    plan: unknown,
    target: { ticketId: string; id: string },
): Promise<void> {
    const ref = typeof plan === 'string' ? parsePlanHeader(plan) : null;
    if (!ref) return;
    try {
        const own = await prisma.supportTicket.findFirst({ where: { id: target.ticketId, creatorId: userId }, select: { id: true } });
        const row = await prisma.aiActionPlan.findFirst({ where: { id: ref.planId, userId }, select: { orgId: true } });
        if (!own || !row) return;
        const ctx = await makeCtx(defaultConversationDeps);
        const { recordDevicePlanOutput } = await import('@/services/aiRuntime/actionPlanExec.js');
        await recordDevicePlanOutput(ctx, userId, ref, { id: target.id }, row.orgId);
    } catch (error) {
        console.error('[aiRuntime] plan du support ignoré:', errorTag(error));
    }
}

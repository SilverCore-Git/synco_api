import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { reactionSchema } from "@/validators/index.js";
import { getSupportRole, getSupportStaffIds, isSupportStaff, recordSupportPlanOutput } from "@/services/supportService.js";
import { createAndSendNotification } from "@/services/notificationService.js";
import type { Prisma, SupportChannel } from "@prisma/client";
import { supportMessageInclude, toSupportMessageDTO, userSelectMinimal } from "@/services/supportMessageDto.js";

/**
 * SAV intégré — WebSocket (vibe/features/SUPPORT_FEATURE.md §6).
 *
 * Calqué sur websocket/routes/thread.ts (join/load-more/send/edit/delete/
 * typing) et reactions.ts (bascule de réaction) : mêmes contrôles, mêmes
 * bornes. La différence structurante avec les salons normaux : un ticket a
 * DEUX canaux, et le canal INTERNAL ne doit JAMAIS atteindre le client
 * (créateur du ticket) — ni la room, ni un message, ni une clé, ni les tags.
 * Toute vérification d'accès passe par `requireChannelAccess`, jamais par un
 * simple test côté front.
 */

const messageInclude = supportMessageInclude;
const toMessageDTO = toSupportMessageDTO;

const HISTORY_PAGE_SIZE = 20;

type ChannelAccess =
    | { ok: true; isStaff: boolean; ticket: { id: string; creatorId: string; assigneeId: string | null; status: string } }
    | { ok: false; error: string };

/**
 * Accès à un canal de ticket : PUBLIC → créateur ou équipe ; INTERNAL →
 * équipe uniquement. Jamais seulement côté front (§1 "Visibilité").
 */
async function requireChannelAccess(userId: string, ticketId: string, channel: SupportChannel): Promise<ChannelAccess> {
    const ticket = await prisma.supportTicket.findUnique({
        where: { id: ticketId },
        select: { id: true, creatorId: true, assigneeId: true, status: true },
    });
    if (!ticket) return { ok: false, error: 'Ticket introuvable.' };

    const isStaff = await isSupportStaff(userId);
    if (channel === 'INTERNAL') {
        if (!isStaff) return { ok: false, error: 'Le canal interne est réservé à l\'équipe support.' };
        return { ok: true, isStaff, ticket };
    }
    if (isStaff || ticket.creatorId === userId) return { ok: true, isStaff, ticket };
    return { ok: false, error: 'Accès refusé à ce ticket.' };
}

function roomFor(ticketId: string, channel: SupportChannel): string {
    // Room distincte pour INTERNAL : un client qui rejoindrait par erreur la
    // room PUBLIC d'un ticket dont il n'est pas le créateur est déjà refusé
    // par requireChannelAccess avant le `socket.join` — il n'existe aucun
    // chemin où le nom de room suffirait à lui seul à y entrer.
    return channel === 'INTERNAL' ? `support:${ticketId}:internal` : `support:${ticketId}`;
}

/** Notifie la personne mentionnée — jamais pour un rôle qui n'y a pas droit. */
async function notifyMention(userId: string, senderId: string, ticketId: string, number: number, channel: SupportChannel) {
    if (userId === senderId) return;
    await createAndSendNotification({
        userId, senderId, type: 'SUPPORT_TICKET_MENTION',
        title: 'Vous avez été mentionné dans un ticket de support',
        body: `Ticket #${number}`,
        data: { ticketId, number, channel, route: channel === 'INTERNAL' ? `/support-panel/${ticketId}` : `/support/${ticketId}` },
    }).catch((err) => console.error('[SUPPORT WS] notification mention', err));
}

export default (io: Server, socket: Socket) => {

    socket.on("support:join", async (
        { ticketId, channel }: { ticketId?: unknown; channel?: unknown },
        ack?: (res: unknown) => void
    ) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const userId = socket.data.userId;
        if (!userId) return reply({ error: 'Non autorisé.' });
        if (typeof ticketId !== 'string' || (channel !== 'PUBLIC' && channel !== 'INTERNAL')) {
            return reply({ error: 'Payload invalide.' });
        }

        try {
            const access = await requireChannelAccess(userId, ticketId, channel);
            if (!access.ok) return reply({ error: access.error });

            // Un seul TICKET à la fois pour ce socket (même règle que
            // join-thread) : sinon un socket accumule des rooms "support:*"
            // sans jamais les quitter, et reçoit les messages de tickets
            // qu'il a cessé de regarder. Mais ses deux CANAUX (PUBLIC et
            // INTERNAL) doivent pouvoir coexister : le panel SAV affiche les
            // deux timelines du même ticket côte à côte sur un seul socket,
            // et un join sur l'une ne doit pas faire perdre le temps réel de
            // l'autre (cf. SUPPORT_FEATURE.md §6 et le rapport synco_app).
            socket.rooms.forEach((r) => {
                if (r.startsWith('support:') && r !== 'support-staff'
                    && r !== roomFor(ticketId, 'PUBLIC') && r !== roomFor(ticketId, 'INTERNAL')) {
                    socket.leave(r);
                }
            });
            socket.join(roomFor(ticketId, channel));

            const messages = await prisma.supportMessage.findMany({
                where: { ticketId, channel },
                take: HISTORY_PAGE_SIZE,
                orderBy: { createdAt: 'desc' },
                include: messageInclude,
            });
            reply({ messages: messages.map(toMessageDTO).reverse(), hasMore: messages.length >= HISTORY_PAGE_SIZE });
        } catch (error) {
            console.error('[SUPPORT WS] support:join', error);
            reply({ error: "Impossible de charger l'historique." });
        }
    });

    socket.on("support:leave", ({ ticketId, channel }: { ticketId?: unknown; channel?: unknown }) => {
        if (typeof ticketId !== 'string' || (channel !== 'PUBLIC' && channel !== 'INTERNAL')) return;
        socket.leave(roomFor(ticketId, channel));
    });

    socket.on("support:load-more", async (
        { ticketId, channel, before }: { ticketId?: unknown; channel?: unknown; before?: unknown },
        ack?: (res: unknown) => void
    ) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const userId = socket.data.userId;
        if (!userId) return reply({ error: 'Non autorisé.' });
        // `before` facultatif : sans lui, la page la plus récente (lecture d'un ticket sans rejoindre sa salle, L15j).
        if (typeof ticketId !== 'string' || (channel !== 'PUBLIC' && channel !== 'INTERNAL') || (before !== undefined && typeof before !== 'string')) {
            return reply({ error: 'Payload invalide.' });
        }
        try {
            const access = await requireChannelAccess(userId, ticketId, channel);
            if (!access.ok) return reply({ error: access.error });

            const messages = await prisma.supportMessage.findMany({
                where: { ticketId, channel },
                take: HISTORY_PAGE_SIZE,
                ...(before !== undefined ? { skip: 1, cursor: { id: before } } : {}),
                orderBy: { createdAt: 'desc' },
                include: messageInclude,
            });
            reply({ messages: messages.map(toMessageDTO).reverse(), hasMore: messages.length >= HISTORY_PAGE_SIZE });
        } catch (error) {
            console.error('[SUPPORT WS] support:load-more', error);
            reply({ error: 'Erreur lors du chargement.' });
        }
    });

    socket.on("support:send-message", async (
        payload: { ticketId?: unknown; channel?: unknown; content?: unknown; nonce?: unknown; iv?: unknown; replyToId?: unknown; references?: unknown; plan?: unknown },
        ack?: (res: unknown) => void
    ) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const userId = socket.data.userId;
        if (!userId) return reply({ error: 'Non autorisé.' });

        const { ticketId, channel, content, nonce } = payload;
        const iv = typeof payload.iv === 'string' ? payload.iv : undefined;
        const replyToId = typeof payload.replyToId === 'string' ? payload.replyToId : undefined;

        if (typeof ticketId !== 'string' || (channel !== 'PUBLIC' && channel !== 'INTERNAL')
            || typeof content !== 'string' || content.length === 0 || content.length > 20000
            || typeof nonce !== 'string' || nonce.length === 0 || nonce.length > 200) {
            return reply({ error: 'Payload invalide.' });
        }

        try {
            const access = await requireChannelAccess(userId, ticketId, channel);
            if (!access.ok) return reply({ error: access.error });
            if (access.ticket.status === 'CLOSED') return reply({ error: 'Ce ticket est clos.' });

            if (replyToId) {
                const replied = await prisma.supportMessage.findFirst({
                    where: { id: replyToId, ticketId, channel }, select: { id: true },
                });
                if (!replied) return reply({ error: 'Message cité introuvable.' });
            }

            const references = Array.isArray(payload.references)
                ? payload.references.filter((r): r is { type: 'user'; id: string } =>
                    !!r && typeof r === 'object' && (r as any).type === 'user' && typeof (r as any).id === 'string')
                : [];

            const created = await prisma.supportMessage.create({
                data: {
                    ticketId, channel, senderId: userId, content, nonce, iv: iv ?? null,
                    replyToId: replyToId ?? null,
                    references: references.length > 0 ? references : undefined,
                },
                include: messageInclude,
            });
            const dto = toMessageDTO(created);
            reply({ message: dto });
            io.to(roomFor(ticketId, channel)).emit('support:new-message', dto);
            // Plan d'action (12 §4.2, `support.reply`) : champ facultatif, même sens que `X-Synco-Plan`, sans effet sur les droits.
            if (channel === 'PUBLIC' && payload.plan !== undefined) await recordSupportPlanOutput(userId, payload.plan, { ticketId, id: created.id });

            // Un message PUBLIC du créateur ressort le ticket de
            // WAITING_CUSTOMER/RESOLVED (§6 "Envoi d'un message PUBLIC...").
            const updateData: Prisma.SupportTicketUpdateInput = { lastMessageAt: new Date() };
            let statusChanged = false;
            if (channel === 'PUBLIC') {
                if (access.ticket.creatorId === userId
                    && (access.ticket.status === 'WAITING_CUSTOMER' || access.ticket.status === 'RESOLVED')
                    && access.ticket.assigneeId) {
                    updateData.status = 'IN_PROGRESS';
                    statusChanged = true;
                }
            }
            await prisma.supportTicket.update({ where: { id: ticketId }, data: updateData });
            const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId } });
            if (!ticket) return;

            if (statusChanged) {
                const event = await prisma.supportTicketEvent.create({
                    data: { ticketId, type: 'STATUS_CHANGED', actorId: userId, data: { from: access.ticket.status, to: 'IN_PROGRESS' } },
                });
                // Même forme (SupportTicketEventDTO, `actor` résolu) et mêmes
                // trois rooms que broadcastEvent() dans routes/support.ts —
                // cet événement-ci avait sa propre émission, raccourcie
                // (actorId brut, room INTERNAL oubliée : l'équipe suivant le
                // fil interne ne voyait jamais ce changement de statut).
                const actor = await prisma.user.findUnique({
                    where: { id: userId }, select: { id: true, name: true, avatarUrl: true },
                });
                const dto = {
                    id: event.id, ticketId: event.ticketId, type: event.type,
                    actor: actor ? { id: actor.id, name: actor.name, avatarUrl: actor.avatarUrl } : null,
                    data: event.data as Record<string, unknown> | null,
                    createdAt: event.createdAt.toISOString(),
                };
                io.to(roomFor(ticketId, 'PUBLIC')).emit('support:event', dto);
                io.to(roomFor(ticketId, 'INTERNAL')).emit('support:event', dto);
                io.to('support-staff').emit('support:event', dto);
            }

            // §6/§7 notifications — jamais le contenu du message.
            if (channel === 'PUBLIC' && userId === access.ticket.creatorId) {
                if (access.ticket.assigneeId) {
                    await createAndSendNotification({
                        userId: access.ticket.assigneeId, senderId: userId, type: 'SUPPORT_TICKET_REPLY',
                        title: 'Nouveau message sur un ticket de support', body: `Ticket #${ticket.number}`,
                        data: { ticketId, number: ticket.number, channel, route: `/support-panel/${ticketId}` },
                    }).catch((err) => console.error('[SUPPORT WS] notif reply assigné', err));
                } else {
                    const staffIds = await getSupportStaffIds();
                    await Promise.all(staffIds.map((id) => createAndSendNotification({
                        userId: id, senderId: userId, type: 'SUPPORT_TICKET_REPLY',
                        title: 'Nouveau message sur un ticket de support', body: `Ticket #${ticket.number}`,
                        data: { ticketId, number: ticket.number, channel, route: `/support-panel/${ticketId}` },
                    }).catch((err) => console.error('[SUPPORT WS] notif reply équipe', err))));
                }
            } else if (channel === 'PUBLIC' && userId !== access.ticket.creatorId) {
                // Réponse de l'équipe au client.
                await createAndSendNotification({
                    userId: access.ticket.creatorId, senderId: userId, type: 'SUPPORT_TICKET_REPLY',
                    title: 'Nouvelle réponse sur votre ticket de support', body: `Ticket #${ticket.number}`,
                    data: { ticketId, number: ticket.number, channel, route: `/support/${ticketId}` },
                }).catch((err) => console.error('[SUPPORT WS] notif reply client', err));
            }

            for (const ref of references) {
                if (channel === 'INTERNAL') {
                    // Mention dans INTERNAL : seulement un membre de l'équipe.
                    if (await isSupportStaff(ref.id)) await notifyMention(ref.id, userId, ticketId, ticket.number, channel);
                } else if (userId === access.ticket.creatorId) {
                    // Mention d'un modérateur par le client : assigné + mentionné
                    // (s'il a déjà écrit en PUBLIC dans ce ticket).
                    if (access.ticket.assigneeId) await notifyMention(access.ticket.assigneeId, userId, ticketId, ticket.number, channel);
                    if (await isSupportStaff(ref.id) && ref.id !== access.ticket.assigneeId) {
                        const hasPosted = await prisma.supportMessage.findFirst({
                            where: { ticketId, channel: 'PUBLIC', senderId: ref.id }, select: { id: true },
                        });
                        if (hasPosted) await notifyMention(ref.id, userId, ticketId, ticket.number, channel);
                    }
                }
            }
        } catch (error) {
            console.error('[SUPPORT WS] support:send-message', error);
            reply({ error: 'Erreur lors de l\'envoi.' });
        }
    });

    socket.on("support:edit-message", async ({ id, content, iv, references }: { id?: unknown; content?: unknown; iv?: unknown; references?: unknown }) => {
        const userId = socket.data.userId;
        if (!userId) return;
        if (typeof id !== 'string' || typeof content !== 'string' || content.length === 0 || content.length > 20000) return;

        try {
            const message = await prisma.supportMessage.findUnique({ where: { id } });
            if (!message) { socket.emit('error', 'Message introuvable.'); return; }
            if (message.senderId !== userId) { socket.emit('error', 'Interdit.'); return; }
            const access = await requireChannelAccess(userId, message.ticketId, message.channel);
            if (!access.ok) { socket.emit('error', 'Interdit.'); return; }

            const refs = Array.isArray(references)
                ? references.filter((r): r is { type: 'user'; id: string } =>
                    !!r && typeof r === 'object' && (r as any).type === 'user' && typeof (r as any).id === 'string')
                : undefined;

            const updated = await prisma.supportMessage.update({
                where: { id },
                data: { content, iv: typeof iv === 'string' ? iv : null, edited: true, ...(refs ? { references: refs } : {}) },
                include: messageInclude,
            });
            io.to(roomFor(message.ticketId, message.channel)).emit('support:edit-message', toMessageDTO(updated));
        } catch (error) {
            console.error('[SUPPORT WS] support:edit-message', error);
            socket.emit('error', 'Erreur lors de la modification.');
        }
    });

    socket.on("support:edit-message-files", async ({ id, files }: { id?: unknown; files?: { id?: unknown }[] }) => {
        const userId = socket.data.userId;
        if (!userId) return;
        if (typeof id !== 'string' || !Array.isArray(files)) return;

        try {
            const message = await prisma.supportMessage.findUnique({ where: { id } });
            if (!message) { socket.emit('error', 'Message introuvable.'); return; }
            if (message.senderId !== userId) { socket.emit('error', 'Interdit.'); return; }

            // Même garde que thread.ts edit-message-files : seuls les fichiers
            // réellement possédés par l'appelant peuvent être attachés.
            const requestedIds = files.map((f) => (typeof f?.id === 'string' ? f.id : null)).filter((f): f is string => !!f);
            const ownedFiles = requestedIds.length > 0
                ? await prisma.storedFile.findMany({ where: { id: { in: requestedIds }, ownerId: userId } })
                : [];
            if (ownedFiles.length !== new Set(requestedIds).size) {
                { socket.emit('error', 'Vous ne pouvez attacher que vos propres fichiers.'); return; }
            }
            const ownedIds = ownedFiles.map((f) => f.id);

            const updated = await prisma.supportMessage.update({
                where: { id },
                data: { files: { set: ownedIds.map((fid) => ({ id: fid })) } },
                include: messageInclude,
            });

            // Les fichiers nouvellement liés portent le ticket (pour le
            // plafond de 200 Mo/ticket) : déjà posé à l'upload si
            // supportMessageId était connu à l'avance, sinon complété ici.
            if (ownedIds.length > 0) {
                await prisma.storedFile.updateMany({
                    where: { id: { in: ownedIds }, ownerId: userId },
                    data: { supportMessageId: id, supportTicketId: message.ticketId },
                });
            }

            io.to(roomFor(message.ticketId, message.channel)).emit('support:edit-message', toMessageDTO(updated));
        } catch (error) {
            console.error('[SUPPORT WS] support:edit-message-files', error);
            socket.emit('error', 'Erreur lors de la modification.');
        }
    });

    socket.on('support:delete-message', async (id: unknown) => {
        const userId = socket.data.userId;
        if (!userId || typeof id !== 'string') return;

        try {
            const message = await prisma.supportMessage.findUnique({ where: { id } });
            if (!message) { socket.emit('error', 'Message introuvable.'); return; }

            const role = await getSupportRole(userId);
            const isOwner = message.senderId === userId;
            const isPrivileged = role === 'superadmin' || role === 'admin';
            if (!isOwner && !isPrivileged) { socket.emit('error', 'Interdit.'); return; }

            const access = await requireChannelAccess(userId, message.ticketId, message.channel);
            if (!access.ok) { socket.emit('error', 'Interdit.'); return; }

            await prisma.supportMessage.delete({ where: { id } });
            io.to(roomFor(message.ticketId, message.channel)).emit('support:delete-message', { id, ticketId: message.ticketId, channel: message.channel });
        } catch (error) {
            console.error('[SUPPORT WS] support:delete-message', error);
            socket.emit('error', 'Erreur lors de la suppression.');
        }
    });

    socket.on('support:react', async ({ messageId, emoji }: { messageId?: unknown; emoji?: unknown }, ack?: (res: unknown) => void) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const userId = socket.data.userId;
        if (!userId) return reply({ error: 'Non autorisé.' });
        if (typeof messageId !== 'string' || !reactionSchema.safeParse({ emoji }).success) {
            return reply({ error: 'Emoji invalide.' });
        }

        try {
            const message = await prisma.supportMessage.findUnique({ where: { id: messageId }, select: { ticketId: true, channel: true } });
            if (!message) return reply({ error: 'Message introuvable.' });
            const access = await requireChannelAccess(userId, message.ticketId, message.channel);
            if (!access.ok) return reply({ error: access.error });

            const existing = await prisma.supportMessageReaction.findUnique({
                where: { messageId_userId_emoji: { messageId, userId, emoji: emoji as string } },
            });
            if (existing) {
                await prisma.supportMessageReaction.delete({ where: { id: existing.id } });
            } else {
                await prisma.supportMessageReaction.create({ data: { messageId, userId, emoji: emoji as string } });
            }

            const reactions = await prisma.supportMessageReaction.findMany({
                where: { messageId }, include: { user: { select: userSelectMinimal } },
            });
            const flat = reactions.map((r) => ({ id: r.id, emoji: r.emoji, userId: r.userId, user: r.user }));
            io.to(roomFor(message.ticketId, message.channel)).emit('support:reaction-updated', { messageId, reactions: flat });
            reply({ action: existing ? 'removed' : 'added', reactions: flat });
        } catch (error) {
            console.error('[SUPPORT WS] support:react', error);
            reply({ error: 'Erreur interne.' });
        }
    });

    socket.on('support:pin-message', async ({ id, pinned }: { id?: unknown; pinned?: unknown }) => {
        const userId = socket.data.userId;
        if (!userId || typeof id !== 'string' || typeof pinned !== 'boolean') return;

        try {
            if (!(await isSupportStaff(userId))) { socket.emit('error', 'Interdit.'); return; }
            const message = await prisma.supportMessage.findUnique({ where: { id } });
            // Épinglage réservé au canal INTERNAL (§6).
            if (!message || message.channel !== 'INTERNAL') { socket.emit('error', 'Interdit.'); return; }

            if (pinned) {
                // Un seul message épinglé par ticket : on désépingle les autres
                // avant de poser celui-ci (pas de contrainte unique en base,
                // contrôlé ici).
                await prisma.$transaction([
                    prisma.supportMessage.updateMany({ where: { ticketId: message.ticketId, channel: 'INTERNAL', pinned: true }, data: { pinned: false } }),
                    prisma.supportMessage.update({ where: { id }, data: { pinned: true } }),
                ]);
            } else {
                await prisma.supportMessage.update({ where: { id }, data: { pinned: false } });
            }

            io.to(roomFor(message.ticketId, 'INTERNAL')).emit('support:pinned', { ticketId: message.ticketId, id, pinned });
        } catch (error) {
            console.error('[SUPPORT WS] support:pin-message', error);
            socket.emit('error', 'Erreur lors de l\'épinglage.');
        }
    });

    socket.on('support:typing', async ({ ticketId, channel, isTyping }: { ticketId?: unknown; channel?: unknown; isTyping?: unknown }) => {
        if (typeof ticketId !== 'string' || (channel !== 'PUBLIC' && channel !== 'INTERNAL') || typeof isTyping !== 'boolean') return;
        // Seulement depuis la room où support:join a fait entrer ce socket
        // (accès déjà vérifié) — même garde que thread.ts "typing".
        if (!socket.rooms.has(roomFor(ticketId, channel))) return;
        socket.to(roomFor(ticketId, channel)).emit('support:typing', { ticketId, channel, userId: socket.data.userId, isTyping });
    });

    socket.on('support:subscribe-staff', async (_payload: unknown, ack?: (res: unknown) => void) => {
        const reply = typeof ack === 'function' ? ack : () => {};
        const userId = socket.data.userId;
        if (!userId) return reply({ error: 'Non autorisé.' });
        if (!(await isSupportStaff(userId))) return reply({ error: "Accès refusé : réservé à l'équipe support." });
        socket.join('support-staff');
        reply({ success: true });
    });
};

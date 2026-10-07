import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';

/**
 * Diffusion de `notif:new-message` (pastille « non lu » et toast).
 *
 * `isPrivate` n'était pas consulté : chaque message d'un salon privé partait
 * à tout l'espace ou toute l'organisation, avec le nom du salon, l'expéditeur,
 * le ciphertext et le message cité — et, pour un webhook, le contenu en clair
 * (audit QW8).
 *
 * - salon privé : ses seuls membres, comme thread:created / thread:updated ;
 * - sinon : la room de l'espace, ou de l'org pour un salon d'accueil.
 *
 * Le client n'en lit que l'identité de l'expéditeur, le salon et les embeds
 * d'un webhook (toast natif) : ni contenu, ni iv/nonce, ni message cité.
 */
export async function emitNewMessageNotif(
    threadId: string,
    message: Record<string, any>,
    extra: { threadName?: string | null } = {},
): Promise<void> {
    const thread = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { isPrivate: true, membersId: true, workspaceId: true, organizationId: true, workspace: { select: { orgId: true } } },
    });
    if (!thread) return;
    const orgId = thread.organizationId ?? thread.workspace?.orgId;

    const payload = {
        message: {
            id: message.id,
            threadId: message.threadId,
            senderId: message.senderId ?? null,
            sender: message.sender ?? null,
            createdAt: message.createdAt,
            isWebhook: !!message.isWebhook,
            webhookId: message.webhookId ?? undefined,
            webhookName: message.webhookName ?? undefined,
            webhookAvatar: message.webhookAvatar ?? undefined,
            embeds: message.isWebhook ? message.embeds : undefined,
        },
        spaceId: thread.workspaceId ?? 'home',
        orgId,
        threadName: extra.threadName ?? undefined,
    };

    if (thread.isPrivate) {
        if (thread.membersId.length > 0) {
            io.to(thread.membersId.map(uid => `user:${uid}`)).emit('notif:new-message', payload);
        }
    } else if (thread.workspaceId) {
        io.to(`space:${thread.workspaceId}`).emit('notif:new-message', payload);
    } else if (orgId) {
        io.to(`org:${orgId}`).emit('notif:new-message', payload);
    }
}

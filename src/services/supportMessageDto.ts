import type { Prisma } from '@prisma/client';

/**
 * Forme commune d'un SupportMessage (SUPPORT_FEATURE.md §4
 * SupportMessageDTO), partagée entre le WebSocket (src/websocket/routes/
 * support.ts) et les routes REST qui ont besoin de projeter un message
 * isolé (ex. GET /tickets/:id/pinned-message) — pour ne pas dupliquer
 * l'`include` Prisma et la forme du DTO à deux endroits qui dérivent.
 */

export const userSelectMinimal = { id: true, name: true, avatarUrl: true } as const;

export const supportMessageInclude = {
    sender: { select: userSelectMinimal },
    files: true,
    reactions: { include: { user: { select: userSelectMinimal } } },
    replyMessage: { include: { sender: { select: userSelectMinimal } } },
} as const;

export type SupportMessageWithRelations = Prisma.SupportMessageGetPayload<{ include: typeof supportMessageInclude }>;

export function toSupportMessageDTO(message: SupportMessageWithRelations) {
    return {
        id: message.id,
        ticketId: message.ticketId,
        channel: message.channel,
        senderId: message.senderId,
        sender: message.sender,
        content: message.content,
        nonce: message.nonce,
        iv: message.iv,
        replyToId: message.replyToId,
        replyMessage: message.replyMessage
            ? {
                id: message.replyMessage.id,
                senderId: message.replyMessage.senderId,
                sender: message.replyMessage.sender,
                content: message.replyMessage.content,
                nonce: message.replyMessage.nonce,
                iv: message.replyMessage.iv,
            }
            : null,
        edited: message.edited,
        pinned: message.pinned,
        references: (message.references as { type: 'user'; id: string }[] | null) ?? [],
        files: message.files,
        reactions: message.reactions.map((r) => ({ id: r.id, emoji: r.emoji, userId: r.userId, user: r.user })),
        createdAt: message.createdAt.toISOString(),
        updatedAt: message.updatedAt.toISOString(),
    };
}

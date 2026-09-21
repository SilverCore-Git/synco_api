import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { requireThreadAccess } from "@/utils/access.js";
import { reactionSchema } from "@/validators/index.js";

export default (io: Server, socket: Socket) => {

    // Add reaction to a thread message
    socket.on("add-message-reaction", async ({ messageId, emoji }: { messageId: string, emoji: string }, callback: (res: any) => void) => {
        try {
            const userId = socket.data.userId;
            
            if (!userId) {
                return callback({ error: "Non autorisé. Session manquante." });
            }

            // Même borne que la voie REST (audit P24).
            if (!reactionSchema.safeParse({ emoji }).success) {
                return callback({ error: "Emoji invalide." });
            }

            const targetMessage = await prisma.message.findUnique({
                where: { id: messageId },
                select: { threadId: true }
            });
            if (!targetMessage) {
                return callback({ error: "Message introuvable." });
            }
            // Parité REST <-> WebSocket : l'appartenance à l'organisation ne
            // suffit pas pour réagir dans un salon privé (audits P6, P24).
            const access = await requireThreadAccess(userId, targetMessage.threadId);
            if (!access.ok) {
                return callback({ error: "Accès refusé à ce salon." });
            }

            // Check if user already has this reaction
            const existingReaction = await prisma.messageReaction.findUnique({
                where: {
                    messageId_userId_emoji: {
                        messageId,
                        userId,
                        emoji
                    }
                }
            });

            if (existingReaction) {
                // Remove the reaction (toggle off)
                await prisma.messageReaction.delete({
                    where: { id: existingReaction.id }
                });
                
                // Get updated reactions for this message
                const reactions = await prisma.messageReaction.findMany({
                    where: { messageId },
                    include: {
                        user: {
                            select: {
                                id: true,
                                name: true,
                                avatarUrl: true
                            }
                        }
                    }
                });
                
                const groupedReactions = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
                    if (!acc[reaction.emoji]) {
                        acc[reaction.emoji] = { count: 0, users: [] };
                    }
                    acc[reaction.emoji].count++;
                    acc[reaction.emoji].users.push(reaction.user);
                    return acc;
                }, {});

                // Broadcast the change to all users in the thread
                const message = await prisma.message.findUnique({
                    where: { id: messageId },
                    select: { threadId: true }
                });

                if (message) {
                    io.to(`thread:${message.threadId}`).emit("message-reaction-updated", {
                        messageId,
                        reactions: groupedReactions
                    });
                }

                callback({ 
                    action: 'removed',
                    emoji,
                    reactions: groupedReactions
                });
                return;
            }

            // Add new reaction
            const newReaction = await prisma.messageReaction.create({
                data: {
                    messageId,
                    userId,
                    emoji
                },
                include: {
                    user: {
                        select: {
                            id: true,
                            name: true,
                            avatarUrl: true
                        }
                    }
                }
            });

            // Get updated reactions for this message
            const reactions = await prisma.messageReaction.findMany({
                where: { messageId },
                include: {
                    user: {
                        select: {
                            id: true,
                            name: true,
                            avatarUrl: true
                        }
                    }
                }
            });
            
            const groupedReactions = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
                if (!acc[reaction.emoji]) {
                    acc[reaction.emoji] = { count: 0, users: [] };
                }
                acc[reaction.emoji].count++;
                acc[reaction.emoji].users.push(reaction.user);
                return acc;
            }, {});

            // Broadcast the change to all users in the thread
            const message = await prisma.message.findUnique({
                where: { id: messageId },
                select: { threadId: true }
            });

            if (message) {
                io.to(`thread:${message.threadId}`).emit("message-reaction-updated", {
                    messageId,
                    reactions: groupedReactions
                });
            }

            callback({ 
                action: 'added',
                reaction: newReaction,
                reactions: groupedReactions
            });

        } catch (error) {
            console.error("Erreur dans add-message-reaction:", error);
            callback({ error: "Erreur interne du serveur." });
        }
    });

    // Add reaction to a DM message
    socket.on("add-dm-reaction", async ({ messageId, emoji }: { messageId: string, emoji: string }, callback: (res: any) => void) => {
        try {
            const userId = socket.data.userId;
            
            if (!userId) {
                return callback({ error: "Non autorisé. Session manquante." });
            }

            // Validate messageId
            if (!messageId || typeof messageId !== 'string') {
                console.error(`[REACTIONS-DM] Invalid messageId:`, messageId);
                return callback({ error: "ID de message invalide." });
            }

            // Validate emoji — même borne que la voie REST (audit P24).
            if (!reactionSchema.safeParse({ emoji }).success) {
                return callback({ error: "Emoji invalide." });
            }

            console.log(`[REACTIONS-DM] User ${userId} adding reaction ${emoji} to DM message ${messageId}`);

            // Check if the DM message exists
            const dmMessageExists = await prisma.dMMessage.findUnique({
                where: { id: messageId }
            });

            if (!dmMessageExists) {
                console.error(`[REACTIONS-DM] DM message not found: ${messageId}`);
                return callback({ error: "Message introuvable." });
            }

            if (dmMessageExists.senderId !== userId && dmMessageExists.recipientId !== userId) {
                return callback({ error: "Accès refusé à cette conversation." });
            }

            // Check if user already has this reaction
            const existingReaction = await prisma.dMMessageReaction.findUnique({
                where: {
                    dmMessageId_userId_emoji: {
                        dmMessageId: messageId,
                        userId,
                        emoji
                    }
                }
            });

            if (existingReaction) {
                // Remove the reaction (toggle off)
                await prisma.dMMessageReaction.delete({
                    where: { id: existingReaction.id }
                });
                
                // Get updated reactions for this DM message
                const reactions = await prisma.dMMessageReaction.findMany({
                    where: { dmMessageId: messageId },
                    include: {
                        user: {
                            select: {
                                id: true,
                                name: true,
                                avatarUrl: true
                            }
                        }
                    }
                });
                
                const groupedReactions = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
                    if (!acc[reaction.emoji]) {
                        acc[reaction.emoji] = { count: 0, users: [] };
                    }
                    acc[reaction.emoji].count++;
                    acc[reaction.emoji].users.push(reaction.user);
                    return acc;
                }, {});

                // Broadcast the change to both users in the DM
                const dmMessage = await prisma.dMMessage.findUnique({
                    where: { id: messageId },
                    select: { recipientId: true, senderId: true }
                });

                if (dmMessage) {
                    // Create DM room ID (same format as in dm.ts)
                    const dmRoomId = `dm:${[dmMessage.senderId, dmMessage.recipientId].sort().join('_')}`;
                    // Send to DM room (both users are in this room)
                    io.to(dmRoomId).emit("dm-reaction-updated", {
                        dmMessageId: messageId,
                        reactions: groupedReactions
                    });
                }

                callback({ 
                    action: 'removed',
                    emoji,
                    reactions: groupedReactions
                });
                return;
            }

            // Add new reaction
            const newReaction = await prisma.dMMessageReaction.create({
                data: {
                    dmMessageId: messageId,
                    userId,
                    emoji
                },
                include: {
                    user: {
                        select: {
                            id: true,
                            name: true,
                            avatarUrl: true
                        }
                    }
                }
            });

            // Get updated reactions for this DM message
            const reactions = await prisma.dMMessageReaction.findMany({
                where: { dmMessageId: messageId },
                include: {
                    user: {
                        select: {
                            id: true,
                            name: true,
                            avatarUrl: true
                        }
                    }
                }
            });
            
            const groupedReactions = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
                if (!acc[reaction.emoji]) {
                    acc[reaction.emoji] = { count: 0, users: [] };
                }
                acc[reaction.emoji].count++;
                acc[reaction.emoji].users.push(reaction.user);
                return acc;
            }, {});

            // Broadcast the change to both users in the DM
            const dmMessage = await prisma.dMMessage.findUnique({
                where: { id: messageId },
                select: { recipientId: true, senderId: true }
            });

            if (dmMessage) {
                // Create DM room ID (same format as in dm.ts)
                const dmRoomId = `dm:${[dmMessage.senderId, dmMessage.recipientId].sort().join('_')}`;
                // Send to DM room (both users are in this room)
                io.to(dmRoomId).emit("dm-reaction-updated", {
                    dmMessageId: messageId,
                    reactions: groupedReactions
                });
            }

            callback({ 
                action: 'added',
                reaction: newReaction,
                reactions: groupedReactions
            });

        } catch (error) {
            console.error("[REACTIONS-DM] Erreur:", error);
            const errorMessage = error instanceof Error ? error.message : String(error);
            callback({ error: errorMessage });
        }
    });

}

import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";

export default (io: Server, socket: Socket) => {

    // Add reaction to a thread message
    socket.on("add-message-reaction", async ({ messageId, emoji }: { messageId: string, emoji: string }, callback: (res: any) => void) => {
        try {
            const userId = socket.data.userId;
            
            if (!userId) {
                return callback({ error: "Non autorisé. Session manquante." });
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
                    io.to(`thread-${message.threadId}`).emit("message-reaction-updated", {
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
                io.to(`thread-${message.threadId}`).emit("message-reaction-updated", {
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
                return callback({ error: "ID de message invalide." });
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
                    // Send to recipient
                    io.to(`user-${dmMessage.recipientId}`).emit("dm-reaction-updated", {
                        dmMessageId: messageId,
                        reactions: groupedReactions
                    });
                    // Send to sender
                    io.to(`user-${dmMessage.senderId}`).emit("dm-reaction-updated", {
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
                // Send to recipient
                io.to(`user-${dmMessage.recipientId}`).emit("dm-reaction-updated", {
                    dmMessageId: messageId,
                    reactions: groupedReactions
                });
                // Send to sender
                io.to(`user-${dmMessage.senderId}`).emit("dm-reaction-updated", {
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
            callback({ error: `Erreur lors de l'ajout de la réaction: ${error instanceof Error ? error.message : String(error)}` });
        }
    });

}

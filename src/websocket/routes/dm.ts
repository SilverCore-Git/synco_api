import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";

export default (io: Server, socket: Socket) => {

    socket.on("join-dm", async ({ recipientId }: { recipientId: string }) => {

        const userId = socket.data.userId;
        
        const dmRoomId = `dm:${[userId, recipientId].sort().join('_')}`;

        socket.rooms.forEach((room: string) => {
            if (room.startsWith("dm:")) socket.leave(room);
        });

        socket.join(dmRoomId);
        
        try {
            
            const lastMessages = await prisma.dMMessage.findMany({
                where: {
                    OR: [
                        { senderId: userId, recipientId: recipientId },
                        { senderId: recipientId, recipientId: userId }
                    ]
                },
                take: 25,
                orderBy: { createdAt: 'desc' },
                include: { 
                    sender: true, 
                    recipient: true, 
                    replyMessage: true,
                    files: true
                }
            });

            socket.emit("dm:history", lastMessages.reverse());

        } 
        catch (error) {
            console.error("Erreur History DM:", error);
            socket.emit("error", "Impossible de charger l'historique.");
        }

        return 0;

    });

    socket.on("dm:send-message", async (payload: { 
        recipientId: string,
        isE2EE: boolean,
        content: string, 
        encryptedAesKey: string,
        selfEncryptedAesKey: string,
        nonce: string,
        replyToId?: string
    }) => {

        const userId = socket.data.userId;
        const dmRoomId = `dm:${[userId, payload.recipientId].sort().join('_')}`;

        try {
            
            const newMessage = await prisma.dMMessage.create({
                data: {
                    recipientId: payload.recipientId,
                    senderId: userId,
                    content: payload.content,
                    isE2EE: payload.isE2EE,
                    nonce: payload.nonce,
                    encryptedAesKey: payload.encryptedAesKey,
                    selfEncryptedAesKey: payload.selfEncryptedAesKey,
                    replyToId: payload.replyToId || null
                },
                include: { 
                    sender: true, 
                    recipient: true, 
                    replyMessage: true,
                    files: true
                }
            });

            io.to(dmRoomId).emit("dm:new-message", newMessage);
            io.to(`user:${payload.recipientId}`).emit("notif:dm:new-message", newMessage);

        }
        catch (error) {
            console.error("Erreur Create DM:", error);
            socket.emit("error", "Erreur d'envoi du message chiffré.");
        }

        return 0;

    });

    socket.on('dm:delete-message', async (messageId: string) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.dMMessage.findUnique({ where: { id: messageId } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const dmRoomId = `dm:${[userId, message.recipientId].sort().join('_')}`;

            await prisma.dMMessage.delete({ where: { id: messageId } });

            io.to(dmRoomId).emit("dm:delete-message", messageId);

        } 
        catch (e) {
            socket.emit("error", "Erreur lors de la suppression.");
            console.error("Erreur dm:delete-message : ", e);
        }

        return 0;

    });

    socket.on("dm:edit-message", async (payload: { 
        id: string,
        newContent: string, 
        encryptedAesKey: string,
        selfEncryptedAesKey: string,
        nonce: string
    }) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.dMMessage.findUnique({ where: { id: payload.id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const dmRoomId = `dm:${[userId, message.recipientId].sort().join('_')}`;

            const updatedMessage = await prisma.dMMessage.update({
                where: { id: payload.id },
                data: { 
                    content: payload.newContent, 
                    encryptedAesKey: payload.encryptedAesKey,
                    selfEncryptedAesKey: payload.selfEncryptedAesKey,
                    nonce: payload.nonce,
                    edited: true 
                },
                include: { sender: true, recipient: true, replyMessage: true, files: true }
            });

            io.to(dmRoomId).emit("dm:edit-message", updatedMessage);

        } 
        catch (e) {
            socket.emit("error", "Erreur lors de la modification.");
            console.error("Erreur edit-message : ", e);
        }

        return 0;

    });

    socket.on("dm:typing", async ({ recipientId, isTyping }: { recipientId: string, isTyping: boolean }) => {
       
        const userId = socket.data.userId;
        const dmRoomId = `dm:${[userId, recipientId].sort().join('_')}`;
        
        socket.to(dmRoomId).emit("dm:user-typing", {
            userId: userId,
            isTyping
        });

        return 0;

    });

};
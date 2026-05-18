import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma";
import getUserProfile from "@/utils/getUserProfile";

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
            });

            const history = await Promise.all(
                lastMessages.reverse().map(async (msg: any) => ({
                    ...msg,
                    sender: await getUserProfile(msg.senderId)
                }))
            );

            socket.emit("dm:history", history);

        } 
        catch (error) {
            console.error("Erreur History DM:", error);
            socket.emit("error", "Impossible de charger l'historique.");
        }

    });

    socket.on("dm:send-message", async (payload: { 
        recipientId: string,
        isE2EE: boolean,
        content: string, 
        encryptedAesKey: string,
        selfEncryptedAesKey: string,
        nonce: string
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
                    selfEncryptedAesKey: payload.selfEncryptedAesKey
                },
                include: {
                    sender: true
                }
            });

            io.to(dmRoomId).emit("dm:new-message", newMessage);
            io.to(`user:${payload.recipientId}`).emit("notif:dm:new-message", newMessage);

        }
        catch (error) {
            console.error("Erreur Create DM:", error);
            socket.emit("error", "Erreur d'envoi du message chiffré.");
        }

    });

    socket.on("dm:typing", async ({ recipientId, isTyping }: { recipientId: string, isTyping: boolean }) => {
       
        const userId = socket.data.userId;
        const dmRoomId = `dm:${[userId, recipientId].sort().join('_')}`;
        
        socket.to(dmRoomId).emit("dm:user-typing", {
            userId: userId,
            isTyping
        });

    });

};
import { Server, Socket } from "socket.io";
import getPermission from "@/utils/getPermission";
import { prisma } from "@/lib/prisma";


export default (io: Server, socket: Socket) => {

    socket.on("join-thread", async ({ threadId, spaceId }: { threadId: string, spaceId?: string }) => {

        const userId = socket.data.userId;

        const perms = await getPermission(userId, { threadId, spaceId });
        
        if (!perms) {
            return socket.emit("error", "Accès refusé à ce salon.");
        }

        socket.rooms.forEach(room => {
            if (room.startsWith("thread:")) socket.leave(room);
        });

        socket.join(`thread:${threadId}`);
        
        console.log(`[WS] User ${userId} joined thread ${threadId}`);
        
    });


    socket.on("send-message", async (payload: { 
        threadId: string, 
        content: string, 
        nonce: string,
        context: 'home' | 'workspace' | 'dm' 
    }) => {

        const userId = socket.data.userId;

        try {
            
            const perms = await getPermission(userId, { threadId: payload.threadId });
            if (!perms) return socket.emit("error", "Tu n'as pas le droit d'écrire ici.");

            
            const newMessage = await prisma.message.create({
                data: {
                    threadId: payload.threadId,
                    senderId: userId,
                    content: payload.content,
                    nonce: payload.nonce,
                },
                include: {
                    sender: {
                        select: { id: true, name: true, data: true }
                    }
                }
            });

            io.to(`thread:${payload.threadId}`).emit("new-message", newMessage);

        } 
        catch (error) 
        {
            console.error("Failed to send message:", error);
            socket.emit("error", "Erreur lors de l'envoi du message.");
        }

    });

    socket.on("typing", ({ threadId, isTyping }: { threadId: string, isTyping: boolean }) => {

        socket.to(`thread:${threadId}`).emit("user-typing", {
            userId: socket.data.userId,
            isTyping
        });

    });

    socket.on("leave-thread", (threadId: string) => {
        socket.leave(`thread:${threadId}`);
    });

};
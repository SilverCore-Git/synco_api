import { Server, Socket } from "socket.io";
import getPermission from "@/utils/getPermission";
import { prisma } from "@/lib/prisma";
import { clerkClient } from "@clerk/express";
import { User } from "@/types/types";

const getUser = async (userId: string) => {

    const clerkId = await prisma.user.findUnique({
        where: { id: userId },
        select: { clerkId: true },
    }).then((user: User) => user?.clerkId);
    
    const user = await clerkClient.users.getUser(clerkId);

    return {
        id: user.id,
        email: user.emailAddresses[0].emailAddress,
        name: user?.username || user?.fullName,
        avatarUrl: user._raw.profile_image_url,
    };

};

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
        
        try {
            
            const lastMessages = await prisma.message.findMany({
                where: { threadId },
                take: 15,
                orderBy: { createdAt: 'desc' },
            });

            const historyPromises = lastMessages.reverse().map(async (msg) => ({
                ...msg,
                sender: await getUser(msg.senderId)
            }));

            const history = await Promise.all(historyPromises);

            socket.emit("thread-history", history);

            console.log(`[WS] User ${userId} joined thread ${threadId} (History: ${history.length} msgs)`);
        
        } 
        catch (error) 
        {
            console.error("Failed to fetch history:", error);
            socket.emit("error", "Impossible de charger l'historique.");
        }

    });

    socket.on("load-more", async ({ threadId, before }: { threadId: string, before: string }) => {
       
        const messages = await prisma.message.findMany({
            where: { threadId },
            take: 20,
            skip: 1,
            cursor: { id: before },
        });

        const msgsPromises = messages.reverse().map(async (msg) => ({
            ...msg,
            sender: await getUser(msg.senderId)
        }));

        const msgs = await Promise.all(msgsPromises);

        socket.emit("more-messages", msgs);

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

            newMessage.sender = await getUser(newMessage.senderId);

            const spaceId = await prisma.thread.findUnique({
                where: { id: payload.threadId },
                select: { workspaceId: true }
            }).then((thread: any) => thread?.workspaceId);

            io.to(`thread:${payload.threadId}`).emit("new-message", newMessage);
            if (spaceId) io.to(`space:${spaceId}`).emit("notif:new-message", { message: newMessage, spaceId });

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
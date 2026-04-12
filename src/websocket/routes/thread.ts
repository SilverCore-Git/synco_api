import { Server, Socket } from "socket.io";
import getPermission from "@/utils/getPermission";
import { prisma } from "@/lib/prisma";
import { clerkClient } from "@clerk/express";


const globalUserCache = new Map<string, any>();

const getUser = async (userId: string) => {
    
    if (globalUserCache.has(userId)) return globalUserCache.get(userId);

    try {

        const userRecord = await prisma.user.findUnique({
            where: { id: userId },
            select: { clerkId: true },
        });

        if (!userRecord?.clerkId) return null;
        
        const user = await clerkClient.users.getUser(userRecord.clerkId);
        
        const userData = {
            id: user.id,
            email: user.emailAddresses[0]?.emailAddress,
            name: user.username || user.fullName || "Anonyme",
            avatarUrl: user.imageUrl,
        };

        globalUserCache.set(userId, userData);
        return userData;

    } 
    catch (e)
    {
        return { id: userId, name: "Utilisateur inconnu", avatarUrl: "" };
    }

};

export default (io: Server, socket: Socket) => {

    socket.on("join-thread", async ({ threadId, spaceId }: { threadId: string, spaceId?: string }) => {

        const userId = socket.data.userId;

        const perms = await getPermission(userId, { threadId, spaceId });
        if (!perms) return socket.emit("error", "Accès refusé.");

        socket.rooms.forEach((room: any) => {
            if (room.startsWith("thread:") && room !== `thread:${threadId}`) 
            {
                socket.leave(room);
            }
        });

        socket.join(`thread:${threadId}`);
        
        try {

            const lastMessages = await prisma.message.findMany({
                where: { threadId },
                take: 40,
                orderBy: { createdAt: 'desc' },
            });

            const history = await Promise.all(
                lastMessages.map(async (msg: any) => ({
                    ...msg,
                    sender: await getUser(msg.senderId)
                }))
            );

            socket.emit("thread-history", history.reverse());
        
        } 
        catch (error) 
        {
            socket.emit("error", "Erreur lors du chargement de l'historique.");
        }

    });

    socket.on("load-more", async ({ threadId, before }: { threadId: string, before: string }) => {
        
        try {

            const messages = await prisma.message.findMany({
                where: { threadId },
                take: 20,
                skip: 1,
                cursor: { id: before },
                orderBy: { createdAt: 'desc' },
            });

            const msgs = await Promise.all(
                messages.map(async (msg: any) => ({
                    ...msg,
                    sender: await getUser(msg.senderId)
                }))
            );

            socket.emit("more-messages", msgs.reverse());
            
        } 
        catch (e)
        {
            socket.emit("error", "Erreur lors du chargement.");
        }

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
            if (!perms) return socket.emit("error", "Interdit.");

            const newMessage = await prisma.message.create({
                data: {
                    threadId: payload.threadId,
                    senderId: userId,
                    content: payload.content,
                    nonce: payload.nonce,
                }
            });

            const sender = await getUser(userId);
            const messageWithSender = { ...newMessage, sender };

            const threadData = await prisma.thread.findUnique({
                where: { id: payload.threadId },
                select: { workspaceId: true }
            });

            io.to(`thread:${payload.threadId}`).emit("new-message", messageWithSender);
            
            if (threadData?.workspaceId) 
            {
                io.to(`space:${threadData.workspaceId}`).emit("notif:new-message", { 
                    message: messageWithSender, 
                    spaceId: threadData.workspaceId 
                });
            }

        } 
        catch (error) 
        {
            socket.emit("error", "Erreur envoi.");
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
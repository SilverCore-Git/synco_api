import { Server, Socket } from "socket.io";
import getPermission from "@/utils/getPermission";
import { prisma } from "@/lib/prisma";
import getUserProfile from "@/utils/getUserProfile";
import { StoredFile } from "@/types/types";


const globalUserCache = new Map<string, any>();

const getUser = async (userId: string) => {
    
    if (globalUserCache.has(userId)) return globalUserCache.get(userId);

    try {

        const user = await getUserProfile(userId);
        
        const userData = {
            id: user.id,
            email: user.email,
            name: user.name,
            avatarUrl: user.avatarUrl,
        };

        globalUserCache.set(userId, userData);
        return userData;

    } 
    catch (e)
    {
        console.error("Erreur getUser : ", e);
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
                include: {
                    files: true,
                    sender: true,
                },
            });

            const historyToEmit = JSON.parse(JSON.stringify(lastMessages, (_key, value) =>
                typeof value === 'bigint' ? Number(value) : value
            ));

            socket.emit("thread-history", historyToEmit);
        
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

    socket.on('delete-message', async (messageId: string) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.message.findUnique({ where: { id: messageId } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            await prisma.message.delete({ where: { id: messageId } });

            io.to(`thread:${message.threadId}`).emit("delete-message", messageId);

        } 
        catch (e)
        {
            socket.emit("error", "Erreur lors de la suppression.");
            console.error("Erreur delete-message : ", e);
        }

    });

    socket.on("send-message", async (payload: { 
        threadId: string, 
        content: string, 
        nonce: string,
        replyToId?: string,
        context: 'home' | 'workspace' | 'dm' 
    }, callback?: (res: any) => void) => {

        const userId = socket.data.userId;

        try {

            const perms = await getPermission(userId, { threadId: payload.threadId });

            if (!perms) 
            {
                if (callback) callback({ error: "Interdit" });
                return socket.emit("error", "Interdit.");
            }

            const newMessage = await prisma.message.create({
                data: {
                    threadId: payload.threadId,
                    senderId: userId,
                    content: payload.content,
                    replyToId: payload.replyToId,
                    nonce: payload.nonce,
                }
            });

            const sender = await getUser(userId);
            const messageWithSender = { ...newMessage, sender };

            if (callback) 
            {
                callback(messageWithSender);
            }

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

            console.error("[Socket] SendMessage Error:", error);
            
            if (callback) callback({ error: "Erreur lors de la création en base." });
            socket.emit("error", "Erreur envoi.");
        }

    });

    socket.on("edit-message", async ({ id, newContent }: { id: string, newContent: string }) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.message.findUnique({ where: { id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const updatedMessage = await prisma.message.update({
                where: { id },
                data: { content: newContent, edited: true },
                include: { sender: true }
            });

            const messageToEmit = JSON.parse(JSON.stringify(updatedMessage, (_key, value) =>
                typeof value === 'bigint' ? Number(value) : value
            ));

            io.to(`thread:${message.threadId}`).emit("edit-message", messageToEmit);

        } 
        catch (e)
        {
            socket.emit("error", "Erreur lors de la modification.");
            console.error("Erreur edit-message : ", e);
        }

    });

    socket.on("edit-message-files", async ({ id, files }: { id: string, files: StoredFile[] }) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.message.findUnique({ where: { id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const updatedMessage = await prisma.message.update({
                where: { id: id },
                data: {
                    files: {
                        set: files.map((f) => ({ id: f.id }))
                    }
                },
                include: {
                    sender: true,
                    files: true
                }
            });

            const messageToEmit = JSON.parse(JSON.stringify(updatedMessage, (_key, value) =>
                typeof value === 'bigint' ? Number(value) : value
            ));

            io.to(`thread:${message.threadId}`).emit("edit-message", messageToEmit);

        } 
        catch (e)
        {
            socket.emit("error", "Erreur lors de la modification.");
            console.error("Erreur edit-message-files : ", e);
        }

    });

    socket.on('thread:delete', async ({ orgId, threadId }: { orgId: string, threadId: string }) => {

        const userId = socket.data.userId;

        try {

            const perms = await getPermission(userId, { threadId: threadId, orgId });
            if (!perms) return socket.emit("error", "Interdit.");

            await prisma.thread.delete({ where: { id: threadId, organizationId: orgId } });

            io.to(`thread:${threadId}`).emit("thread:deleted", { threadId, orgId });

        } 
        catch (error) 
        {
            socket.emit("error", "Erreur envoi.");
        }

    })

    socket.on('thread:update', async ({ orgId, threadId, name }: { orgId: string, threadId: string, name: string }) => {

        const userId = socket.data.userId;

        try {

            const perms = await getPermission(userId, { threadId: threadId, orgId });
            if (!perms) return socket.emit("error", "Interdit.");

            const thread = await prisma.thread.update({ 
                where: { id: threadId, organizationId: orgId },
                data: { name }
            });

            io.to(`thread:${threadId}`).emit("thread:updated", thread);

        } 
        catch (error) 
        {
            socket.emit("error", "Erreur envoi.");
        }

    })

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
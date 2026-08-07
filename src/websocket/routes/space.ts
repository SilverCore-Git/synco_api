import getPermission from "@/utils/getPermission.js";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { Category } from "@/types/types.js";


interface VoiceParticipant {
    identity: string;
    isSpeaking: boolean;
    isMicrophoneEnabled: boolean;
    isCameraEnabled?: boolean;
    isScreenShareEnabled?: boolean;
    metadata: string;
}

const globalVoiceState = new Map<string, VoiceParticipant[]>();


export default (io: Server, socket: Socket) => {


    socket.on('join-space', async ({ orgId, spaceId }: { orgId: string, spaceId: string }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        socket.join(`space:${spaceId}`);

        return 0;

    })


    socket.on('update-category', async (
        { orgId, spaceId, category }: 
        { orgId: string, spaceId: string, category: Category }
    ) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        if (!category.threads || !Array.isArray(category.threads)) return;

        try {

            const updatePromises = category.threads.map((thread: any) => 
                prisma.thread.update({
                    where: { 
                        id: thread.id
                    },
                    data: { 
                        index: thread.index,
                        categoryId: category.id
                    }
                })
            );

            await prisma.$transaction(updatePromises);

            if (spaceId) {
                io.to(`space:${spaceId}`).emit('category-updated', { category, spaceId, orgId });
            } else {
                io.to(`org:${orgId}`).emit('category-updated', { category, spaceId: null, orgId });
            }

        }
        catch (err) 
        {
            console.error("[WS] Erreur update-category:", err);
            socket.emit('error', 'Erreur lors de la mise à jour des threads.');
        }

        return 0;

    });

    socket.on('update-categories', async (
        { orgId, spaceId, categories }: 
        { orgId: string, spaceId: string, categories: Category[] }
    ) => {
        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        if (!categories || !Array.isArray(categories)) return;

        try {
            const updatePromises = categories.map((cat: Category) => 
                prisma.category.update({
                    where: { id: cat.id },
                    data: { index: cat.index }
                })
            );

            await prisma.$transaction(updatePromises);

            if (spaceId) {
                io.to(`space:${spaceId}`).emit('categories-updated', { categories, spaceId, orgId });
            } else {
                io.to(`org:${orgId}`).emit('categories-updated', { categories, spaceId: null, orgId });
            }
        }
        catch (err) 
        {
            console.error("[WS] Erreur update-categories:", err);
            socket.emit('error', 'Erreur lors de la mise à jour des catégories.');
        }

        return 0;
    });


    socket.on('voc:update', async ({ participants, threadId, orgId, spaceId }: { 
        participants: VoiceParticipant[], 
        threadId: string, 
        orgId: string, 
        spaceId: string 
    }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        if (!perm) return;

        if (participants.length == 0) 
        {
            globalVoiceState.delete(threadId);
        } 
        else 
        {
            globalVoiceState.set(threadId, participants);
        }
        
        io.to(`space:${spaceId}`).emit('voc:update', { participants, threadId, orgId, spaceId });

    });

    socket.on('voc:get-update', async ({ threadId, orgId, spaceId }: { 
        threadId: string, 
        orgId: string, 
        spaceId: string 
    }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        if (!perm) return;

        const cachedParticipants = globalVoiceState.get(threadId);
        
        if (cachedParticipants) 
        {
            socket.emit('voc:update', { 
                participants: cachedParticipants, 
                threadId, 
                orgId, 
                spaceId 
            });
        }

        socket.to(`space:${spaceId}`).emit('voc:get-update', { threadId, orgId, spaceId });

    });


    socket.on('space:update', async ({ orgId, spaceId, data }: { orgId: string, spaceId: string, data: { logo: string, name: string, members: string[] } }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        io.to(`space:${orgId}`).emit('space:updated', { data, orgId, spaceId });

        return 0;

    })
    
};
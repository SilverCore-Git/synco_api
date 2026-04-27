import getPermission from "@/utils/getPermission";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma";
import { Category } from "@/types/types";
import parsePrismaWorkSpace from "@/utils/parsePrismaWorkSpace";


interface VoiceParticipant {
    identity: string;
    isSpeaking: boolean;
    isMicrophoneEnabled: boolean;
    metadata: string;
}

const globalVoiceState = new Map<string, VoiceParticipant[]>();


export default (io: Server, socket: Socket) => {


    socket.on('join-space', async ({ orgId, spaceId }: { orgId: string, spaceId: string }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        socket.join(`space:${spaceId}`);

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
                        id: thread.id,
                        categoryId: category.id
                    },
                    data: { 
                        index: thread.index,
                    }
                })
            );

            await prisma.$transaction(updatePromises);

            io.to(`space:${spaceId}`).emit('category-updated', { category, spaceId, orgId });

        }
        catch (err) 
        {
            console.error("[WS] Erreur update-category:", err);
            socket.emit('error', 'Erreur lors de la mise à jour des threads.');
        }

    })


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

        try {

            const space = await prisma.workSpace.update({
                where: { id: spaceId },
                data: {
                    name: data.name,
                    logo: data.logo,
                    membersId: data.members,
                },
                include: {
                    categories: {
                        orderBy: { index: 'asc' },
                    },
                    threads: {
                        orderBy: { index: 'asc' },
                    },
                },
            });

            if (!space) return socket.emit('error', 'Espace introuvable.');

            io.to(`space:${spaceId}`).emit('space:updated', { space: parsePrismaWorkSpace(space), orgId, spaceId });

        }
        catch (err) 
        {
            console.error("[WS] Erreur space:update:", err);
            socket.emit('error', 'Erreur lors de la mise à jour de l\'espace.');
        }

    })
    
};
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

            // Le contrôle de permission ci-dessus ne porte que sur spaceId/orgId : il
            // faut vérifier séparément que la catégorie cible et chacun des threads
            // déplacés appartiennent réellement à ce même espace/organisation, sinon
            // un membre légitime de son propre space pourrait recatégoriser le thread
            // d'une autre organisation par ID (cf. audit CRIT-A).
            const scopeFilter = spaceId ? { workspaceId: spaceId } : { organizationId: orgId };

            const targetCategory = await prisma.category.findFirst({
                where: { id: category.id, ...scopeFilter }
            });
            if (!targetCategory) {
                return socket.emit('error', 'Catégorie introuvable dans cet espace.');
            }

            const threadIds = category.threads.map((thread: any) => thread.id);
            const validThreadsCount = await prisma.thread.count({
                where: { id: { in: threadIds }, ...scopeFilter }
            });
            if (validThreadsCount !== threadIds.length) {
                return socket.emit('error', 'Un ou plusieurs threads n\'appartiennent pas à cet espace.');
            }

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
            // Idem update-category : vérifier que toutes les catégories réordonnées
            // appartiennent bien à ce space/org avant de les modifier par ID.
            const scopeFilter = spaceId ? { workspaceId: spaceId } : { organizationId: orgId };
            const categoryIds = categories.map((cat: Category) => cat.id);
            const validCategoriesCount = await prisma.category.count({
                where: { id: { in: categoryIds }, ...scopeFilter }
            });
            if (validCategoriesCount !== categoryIds.length) {
                return socket.emit('error', 'Une ou plusieurs catégories n\'appartiennent pas à cet espace.');
            }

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

        // Diffusé sur la room de l'org (pas `space:${spaceId}`) : un membre
        // qu'on vient d'ajouter n'a encore jamais rejoint la room de ce space
        // (elle n'est auto-jointe qu'à la connexion, selon l'appartenance
        // d'alors — cf. ws.ts), donc un event scopé au space ne l'atteindrait
        // jamais. La room d'org, elle, est garantie pour tout membre de
        // l'organisation, nouveau membre du space inclus.
        io.to(`org:${orgId}`).emit('space:updated', { data, orgId, spaceId });

        return 0;

    })
    
};
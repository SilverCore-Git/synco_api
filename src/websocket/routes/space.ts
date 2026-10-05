import getPermission from "@/utils/getPermission.js";
import { requireSpaceAccess, requireThreadAccess } from "@/utils/access.js";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { Category } from "@/types/types.js";
import { LRUCache } from "lru-cache";


interface VoiceParticipant {
    identity: string;
    isSpeaking: boolean;
    isMicrophoneEnabled: boolean;
    isCameraEnabled?: boolean;
    isScreenShareEnabled?: boolean;
    metadata: string;
}

// Indexé par threadId (jamais par orgId/spaceId, fournis par le client et
// non vérifiés) et borné en taille/durée : sans ces deux garanties, un
// threadId arbitraire donnait lecture et écriture inter-tenant de l'état
// vocal, et des participants libres jusqu'à ~500 Ko/événement faisaient
// grossir le tas sans limite (audit QW4).
const globalVoiceState = new LRUCache<string, VoiceParticipant[]>({ max: 5000, ttl: 1000 * 60 * 60 * 6 });
const MAX_VOICE_PARTICIPANTS = 100;


export default (io: Server, socket: Socket) => {


    socket.on('join-space', async (payload: { orgId?: unknown, spaceId?: unknown }) => {

        const userId = socket.data.userId;
        const spaceId = typeof payload?.spaceId === 'string' ? payload.spaceId : null;
        if (!spaceId) return;

        // Même règle que l'auto-join de connexion (ws.ts) et que les routes
        // REST depuis P7 : membre de l'org ET de l'espace. getPermission seul
        // laissait tout membre de l'org écouter n'importe quel espace (audit QW2).
        const access = await requireSpaceAccess(userId, spaceId);
        if (!access.ok) return socket.emit('error', 'Accès refusé à cet espace.');

        socket.join(`space:${spaceId}`);

        return 0;

    })


    socket.on('update-category', async (
        { orgId, spaceId, category }: 
        { orgId: string, spaceId: string, category: Category }
    ) => {

        const userId = socket.data.userId;
        // Dans un espace : membre de l'espace, pas seulement de l'org (audit QW2).
        const allowed = spaceId
            ? (await requireSpaceAccess(userId, spaceId)).ok
            : !!(await getPermission(userId, { orgId }));

        if (!allowed) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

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
        // Dans un espace : membre de l'espace, pas seulement de l'org (audit QW2).
        const allowed = spaceId
            ? (await requireSpaceAccess(userId, spaceId)).ok
            : !!(await getPermission(userId, { orgId }));

        if (!allowed) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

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


    socket.on('voc:update', async (payload: { participants?: unknown, threadId?: unknown }) => {

        const userId = socket.data.userId;
        const threadId = typeof payload?.threadId === 'string' ? payload.threadId : null;
        const participants = Array.isArray(payload?.participants) ? payload.participants.slice(0, MAX_VOICE_PARTICIPANTS) : null;
        if (!threadId || !participants) return;

        // L'état est indexé par threadId : c'est lui qu'il faut autoriser —
        // orgId/spaceId venaient du client et n'étaient jamais recoupés avec
        // le salon réel (audit QW4).
        const access = await requireThreadAccess(userId, threadId);
        if (!access.ok) return;

        const thread = await prisma.thread.findUnique({
            where: { id: threadId },
            select: { type: true, workspaceId: true },
        });
        if (!thread || thread.type !== 'vocal' || !thread.workspaceId) return;

        const sanitized: VoiceParticipant[] = participants.map((p: any) => ({
            identity: String(p?.identity ?? '').slice(0, 64),
            isSpeaking: !!p?.isSpeaking,
            isMicrophoneEnabled: !!p?.isMicrophoneEnabled,
            isCameraEnabled: !!p?.isCameraEnabled,
            isScreenShareEnabled: !!p?.isScreenShareEnabled,
            metadata: String(p?.metadata ?? '').slice(0, 1024),
        }));

        if (sanitized.length === 0) {
            globalVoiceState.delete(threadId);
        } else {
            globalVoiceState.set(threadId, sanitized);
        }

        io.to(`space:${thread.workspaceId}`).emit('voc:update', { participants: sanitized, threadId, spaceId: thread.workspaceId });

    });

    socket.on('voc:get-update', async (payload: { threadId?: unknown }) => {

        const userId = socket.data.userId;
        const threadId = typeof payload?.threadId === 'string' ? payload.threadId : null;
        if (!threadId) return;

        const access = await requireThreadAccess(userId, threadId);
        if (!access.ok) return;

        const thread = await prisma.thread.findUnique({
            where: { id: threadId },
            select: { type: true, workspaceId: true },
        });
        if (!thread || thread.type !== 'vocal' || !thread.workspaceId) return;

        const cachedParticipants = globalVoiceState.get(threadId);

        if (cachedParticipants)
        {
            socket.emit('voc:update', {
                participants: cachedParticipants,
                threadId,
                spaceId: thread.workspaceId
            });
        }

        socket.to(`space:${thread.workspaceId}`).emit('voc:get-update', { threadId, spaceId: thread.workspaceId });

    });


    socket.on('space:update', async ({ orgId, spaceId, data }: { orgId: string, spaceId: string, data: { logo: string, name: string, members: string[] } }) => {

        const userId = socket.data.userId;
        if (typeof spaceId !== 'string') return;
        // Membre de l'espace, et l'espace appartient à l'org dont on diffuse
        // la room (audit QW2).
        const access = await requireSpaceAccess(userId, spaceId);
        const space = access.ok ? await prisma.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } }) : null;
        if (!space || space.orgId !== orgId) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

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
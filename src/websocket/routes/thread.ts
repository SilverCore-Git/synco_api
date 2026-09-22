import { Server, Socket } from "socket.io";
import getPermission from "@/utils/getPermission.js";
import { prisma } from "@/lib/prisma.js";
import getUserProfile from "@/utils/getUserProfile.js";
import { Folder, StoredFile } from "@/types/types.js";
import { createAndSendNotification } from "../../services/notificationService.js";
import parsePrismaThread from "@/utils/parsePrismaThread.js";
import { fileManager } from "@/cdn/FileManager.js";
import { validateReferences, persistReferences, replaceReferences, notifyMentionedUsers, type RawReference } from "@/services/referencesService.js";
import { referencesSidecarSchema } from "@/validators/index.js";

import { LRUCache } from 'lru-cache';

// Reusable select fragment — only fetch fields needed for display
const userSelectMinimal = {
    id: true,
    name: true,
    avatarUrl: true,
} as const;

// Shared by join-thread and load-more so both return the exact same message
// shape (isWebhook/webhookName/webhookAvatar/embeds/files included) — these
// two used to diverge, which is how webhook messages lost their bot identity
// whenever they were loaded via pagination instead of the initial join.
const messageHistoryInclude = {
    sender: { select: userSelectMinimal },
    files: true,
    reactions: {
        include: {
            user: { select: userSelectMinimal }
        }
    },
    replyMessage: {
        include: {
            sender: { select: userSelectMinimal },
            reactions: {
                include: {
                    user: { select: userSelectMinimal }
                }
            }
        }
    },
    transferMessage: {
        include: {
            sender: { select: userSelectMinimal },
            reactions: {
                include: {
                    user: { select: userSelectMinimal }
                }
            }
        }
    }
} as const;

const globalUserCache = new LRUCache<string, any>({
    max: 1000,
    ttl: 1000 * 60 * 5, // 5 minutes
});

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
    catch (e) {
        console.error("Erreur getUser : ", e);
        return { id: userId, name: "Utilisateur inconnu", avatarUrl: "" };
    }

};

export default (io: Server, socket: Socket) => {

    socket.on("get-thread-access", async ({ threadId }: { threadId: string }, callback: (res: any) => void) => {

        try {

            const userId = socket.data.userId;

            if (!userId) {
                return callback({ error: "Non autorisé. Session manquante." });
            }

            const thread = await prisma.thread.findUnique({
                where: { id: threadId },
                select: { workspaceId: true }
            });

            if (!thread) {
                return callback({ error: "Salon introuvable." });
            }

            if (thread.workspaceId) 
            {
                const perm = await getPermission(userId, { spaceId: thread.workspaceId });
                if (!perm) {
                    return callback({ error: "Accès refusé à cet espace." });
                }
            }

            const cleanUserId = userId.trim();
            const cleanThreadId = threadId.trim();

            const userThreadKey = await prisma.threadKey.findUnique({
                where: {
                    threadId_userId: {
                        threadId: cleanThreadId,
                        userId: cleanUserId
                    }
                }
            });

            if (!userThreadKey) {
                // Check if user is still a member of the thread
                const thread = await prisma.thread.findUnique({
                    where: { id: cleanThreadId },
                    select: { membersId: true }
                });

                if (thread && thread.membersId.includes(cleanUserId)) {
                    // User is member but has no thread key - this happens after E2EE reset
                    return callback({ 
                        error: "Votre accès à ce salon a été réinitialisé. Un administrateur doit vous réajouter.",
                        needsReadd: true 
                    });
                } else {
                    return callback({ error: "Clé de chiffrement introuvable pour votre profil." });
                }
            }

            callback({ encryptedKey: userThreadKey.encryptedKey });

        } catch (error) {
            console.error("Erreur dans get-thread-access:", error);
            callback({ error: "Erreur interne du serveur de sécurité." });
        }

    });

    socket.on("request-thread-keys", async ({ threadId, publicKey }: { threadId: string, publicKey: string }) => {
        try {
            const userId = socket.data.userId;
            if (!userId) return;

            const thread = await prisma.thread.findUnique({ where: { id: threadId } });
            if (!thread) return;

            const room = thread.workspaceId ? `space:${thread.workspaceId}` : `org:${thread.organizationId}`;

            socket.to(room).emit("key-requested", {
                threadId,
                requesterId: userId,
                publicKey
            });
        } catch (e) {
            console.error("Erreur request-thread-keys", e);
        }
    });

    socket.on("distribute-thread-keys", async ({ threadId, targetUserId, encryptedKey }: { threadId: string, targetUserId: string, encryptedKey: string }) => {
        try {
            const userId = socket.data.userId;
            if (!userId) return;

            // Verify the distributor is a member of the thread with an existing key
            const thread = await prisma.thread.findUnique({
                where: { id: threadId },
                select: { membersId: true, ownerId: true }
            });

            if (!thread) return;

            const isThreadMember = thread.membersId.includes(userId) || thread.ownerId === userId;
            if (!isThreadMember) {
                console.warn(`[WS] distribute-thread-keys denied: ${userId} is not a member of thread ${threadId}`);
                return;
            }

            // Verify the distributor has their own key (proves they have legitimate E2EE access)
            const distributorKey = await prisma.threadKey.findUnique({
                where: { threadId_userId: { threadId, userId } }
            });
            if (!distributorKey) {
                console.warn(`[WS] distribute-thread-keys denied: ${userId} has no key for thread ${threadId}`);
                return;
            }

            // Verify the target user is also a member of the thread
            const isTargetMember = thread.membersId.includes(targetUserId) || thread.ownerId === targetUserId;
            if (!isTargetMember) {
                console.warn(`[WS] distribute-thread-keys denied: target ${targetUserId} is not a member of thread ${threadId}`);
                return;
            }

            // Upsert the thread key for the target user
            await prisma.threadKey.upsert({
                where: {
                    threadId_userId: { threadId, userId: targetUserId }
                },
                update: { encryptedKey },
                create: { threadId, userId: targetUserId, encryptedKey }
            });

            // Notify the target user so they can retry joining
            io.to(`user:${targetUserId}`).emit("keys-distributed", { threadId });
        } catch (e) {
            console.error("Erreur distribute-thread-keys", e);
        }
    });

    socket.on("join-thread", async ({ threadId }: { threadId: string }) => {

        try {

            const userId = socket.data.userId;
            if (!userId) return;

            const perm = await getPermission(userId, { threadId });
            if (!perm) {
                console.warn(`[WS] join-thread denied: user ${userId} has no access to thread ${threadId}`);
                socket.emit("error", "Accès refusé au salon.");
                return;
            }

            const thread = await prisma.thread.findUnique({
                where: { id: threadId },
                select: { isPrivate: true, membersId: true }
            });
            if (!thread || (thread.isPrivate && !thread.membersId.includes(userId))) {
                socket.emit("error", "Accès refusé au salon privé.");
                return;
            }

            socket.join(`thread:${threadId}`);

            const messages = await prisma.message.findMany({
                where: { threadId: threadId },
                take: 20,
                orderBy: { createdAt: "desc" },
                include: messageHistoryInclude
            });

            socket.emit("thread-history", { threadId, messages });

        } catch (error) {
            console.error("Erreur dans join-thread:", error);
        }
    });

    socket.on("load-more", async ({ threadId, before }: { threadId: string, before: string }) => {

        try {
            const userId = socket.data.userId;
            if (!userId) return;

            const perm = await getPermission(userId, { threadId });
            if (!perm) {
                console.warn(`[WS] load-more denied: user ${userId} has no access to thread ${threadId}`);
                socket.emit("error", "Accès refusé au salon.");
                return;
            }

            const thread = await prisma.thread.findUnique({ where: { id: threadId } });
            if (!thread || (thread.isPrivate && !thread.membersId.includes(userId))) {
                socket.emit("error", "Accès refusé au salon privé.");
                return;
            }

            const messages = await prisma.message.findMany({
                where: { threadId },
                take: 20,
                skip: 1,
                cursor: { id: before },
                orderBy: { createdAt: 'desc' },
                include: messageHistoryInclude
            });

            socket.emit("more-messages", messages.reverse());
            
        } 
        catch (e) {
            socket.emit("error", "Erreur lors du chargement.");
        }

    });

    socket.on('delete-message', async (messageId: string) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.message.findUnique({ where: { id: messageId } });
            if (!message) return socket.emit("error", "Message non trouvé.");

            const isOwner = message.isWebhook
                ? message.webhookCreatorId === userId
                : message.senderId === userId;
            if (!isOwner) return socket.emit("error", "Interdit.");

            await prisma.message.delete({ where: { id: messageId } });

            io.to(`thread:${message.threadId}`).emit("delete-message", messageId);

        } 
        catch (e) {
            socket.emit("error", "Erreur lors de la suppression.");
            console.error("Erreur delete-message : ", e);
        }

        return 0;

    });

    socket.on("send-message", async (payload: {
        threadId: string,
        content: string,
        iv: string,
        nonce: string,
        replyToId?: string,
        context: 'home' | 'workspace' | 'dm',
        references?: RawReference[]
    }, callback?: (res: any) => void) => {

        const userId = socket.data.userId;

        try {

            const perms = await getPermission(userId, { threadId: payload.threadId });

            if (!perms) {
                if (callback) callback({ error: "Interdit" });
                return socket.emit("error", "Interdit.");
            }

            const thread = await prisma.thread.findUnique({ where: { id: payload.threadId } });
            if (!thread || (thread.isPrivate && !thread.membersId.includes(userId))) {
                if (callback) callback({ error: "Accès refusé" });
                return socket.emit("error", "Accès refusé au salon privé.");
            }

            if (thread.isReadOnly) {
                const canWrite = thread.ownerId === userId ||
                                 thread.writersId.includes(userId) ||
                                 perms.role === 'OWNER' ||
                                 perms.permissions['FOLDER_MANAGE'];
                if (!canWrite) {
                    if (callback) callback({ error: "Ce salon est en lecture seule" });
                    return socket.emit("error", "Ce salon est en lecture seule.");
                }
            }

            const newMessage = await prisma.message.create({
                data: {
                    threadId: payload.threadId,
                    senderId: userId,
                    content: payload.content,
                    iv: payload.iv,
                    replyToId: payload.replyToId,
                    nonce: payload.nonce,
                },
                include: {
                    replyMessage: {
                        include: {
                            sender: {
                                select: {
                                    id: true,
                                    name: true,
                                    avatarUrl: true
                                }
                            }
                        }
                    }
                }
            });

            const sender = await getUser(userId);
            const messageWithSender = {
                id: newMessage.id,
                threadId: newMessage.threadId,
                senderId: newMessage.senderId,
                content: newMessage.content,
                iv: newMessage.iv,
                nonce: newMessage.nonce,
                replyToId: newMessage.replyToId,
                replyMessage: newMessage.replyMessage,
                createdAt: newMessage.createdAt,
                sender
            };

            if (callback) {
                callback(messageWithSender);
            }

            const threadData = await prisma.thread.findUnique({
                where: { id: payload.threadId },
                select: { workspaceId: true, organizationId: true, membersId: true, name: true }
            });

            io.to(`thread:${payload.threadId}`).emit("new-message", messageWithSender);
            
            let orgId = threadData?.organizationId;
            if (threadData?.workspaceId && !orgId) {
                const space = await prisma.workSpace.findUnique({ where: { id: threadData.workspaceId }, select: { orgId: true } });
                orgId = space?.orgId || null;
            }

            let validatedReferences: RawReference[] = [];
            if (orgId && payload.references?.length) {
                const parsedRefs = referencesSidecarSchema.safeParse(payload.references);
                if (parsedRefs.success) {
                    validatedReferences = await validateReferences(userId, { orgId, spaceId: threadData?.workspaceId || undefined }, parsedRefs.data);
                    await persistReferences({ messageId: newMessage.id }, validatedReferences);
                }
            }

            // threadName voyage à part du message : le client l'affiche dans le
            // toast de notification (nom de l'expéditeur + salon), qui ne doit
            // jamais montrer le contenu du message, chiffré E2EE ou non.
            if (threadData?.workspaceId)
            {
                io.to(`space:${threadData.workspaceId}`).emit("notif:new-message", {
                    message: messageWithSender,
                    spaceId: threadData.workspaceId,
                    orgId,
                    threadName: threadData.name
                });
            }
            else if (orgId)
            {
                io.to(`org:${orgId}`).emit("notif:new-message", {
                    message: messageWithSender,
                    spaceId: 'home',
                    orgId,
                    threadName: threadData?.name
                });
            }

            // Un membre mentionné reçoit MENTION (via notifyMentionedUsers, qui
            // revérifie son accès au salon) au lieu de MESSAGE, jamais les deux —
            // sinon double notification pour le même envoi.
            const mentionedMemberIds = new Set(validatedReferences.filter(r => r.type === 'user').map(r => r.id));
            if (mentionedMemberIds.size > 0) {
                notifyMentionedUsers({
                    senderId: userId,
                    scope: { orgId: orgId || '', spaceId: threadData?.workspaceId || undefined, threadId: payload.threadId },
                    references: validatedReferences,
                    notify: {
                        title: `Vous avez été mentionné dans ${threadData?.name}`,
                        body: `${sender.name} vous a mentionné`,
                        route: orgId
                            ? `/${orgId}/${threadData?.workspaceId || 'home'}/${payload.threadId}?type=text&select=${messageWithSender.id}`
                            : undefined,
                        metadata: { senderName: sender.name, senderAvatar: sender.avatarUrl, spaceName: threadData?.name },
                    },
                }).catch(err => console.error("[WS] Error notifying mentions", err));
            }

            // Create notification for other members (async, no await to not block WS)
            if (threadData && threadData.membersId.length > 0) {
                const otherMembers = threadData.membersId.filter(id => id !== userId && !mentionedMemberIds.has(id));

                Promise.all(otherMembers.map(async (memberId) => {
                    try {
                        // `/chat/thread/:threadId` n'a jamais été une route valide
                        // (les salons vivent sous `/:orgId/:spaceId/:threadId`, ou
                        // `/:orgId/home/:threadId` hors espace) et `orgId` ci-dessous
                        // reprenait threadData.organizationId, null pour un thread
                        // d'espace — jamais le fallback résolu via le workspace
                        // calculé plus haut. Les deux faisaient qu'un clic
                        // n'ouvrait jamais le bon salon (ni même un salon existant).
                        const notification = await createAndSendNotification({
                            userId: memberId,
                            senderId: userId,
                            type: 'MESSAGE',
                            title: `Nouveau message dans ${threadData.name}`,
                            body: `${sender.name} vous a écrit`, // We don't send content to avoid leak
                            data: {
                                threadId: payload.threadId,
                                spaceId: threadData.workspaceId || undefined,
                                orgId: orgId || undefined,
                                route: orgId
                                    ? `/${orgId}/${threadData.workspaceId || 'home'}/${payload.threadId}?type=text&select=${messageWithSender.id}`
                                    : undefined
                            },
                            metadata: {
                                senderName: sender.name,
                                senderAvatar: sender.avatarUrl,
                                spaceName: threadData.name
                            }
                        });
                        
                        if (notification) {
                            io.to(`user:${memberId}`).emit('notification:push', notification);
                        }
                    } catch (err) {
                        console.error("[WS] Error sending notification to member", memberId, err);
                    }
                }));
            }

        } 
        catch (error) {
            console.error("[Socket] SendMessage Error:", error);
            if (callback) callback({ error: "Erreur lors de la création en base." });
            socket.emit("error", "Erreur envoi.");
        }

        return 0;

    });

    socket.on("edit-message", async ({ id, content, iv, references }: { id: string, content: string, iv: string, references?: RawReference[] }) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.message.findUnique({ where: { id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const updatedMessage = await prisma.message.update({
                where: { id },
                data: { content, iv, edited: true },
                include: {
                    sender: { select: userSelectMinimal },
                    reactions: {
                        include: {
                            user: { select: userSelectMinimal }
                        }
                    }
                }
            });

            io.to(`thread:${message.threadId}`).emit("edit-message", updatedMessage);

            const perms = await getPermission(userId, { threadId: message.threadId });
            if (perms && references?.length) {
                const parsedRefs = referencesSidecarSchema.safeParse(references);
                if (parsedRefs.success) {
                    const threadData = await prisma.thread.findUnique({
                        where: { id: message.threadId },
                        select: { workspaceId: true, organizationId: true, name: true },
                    });
                    const orgId = threadData?.organizationId
                        ?? (threadData?.workspaceId ? (await prisma.workSpace.findUnique({ where: { id: threadData.workspaceId }, select: { orgId: true } }))?.orgId : undefined);
                    if (orgId) {
                        const validated = await validateReferences(userId, { orgId, spaceId: threadData?.workspaceId || undefined }, parsedRefs.data);
                        const { added } = await replaceReferences({ messageId: id }, validated);
                        if (added.some(r => r.type === 'user')) {
                            notifyMentionedUsers({
                                senderId: userId,
                                scope: { orgId, spaceId: threadData?.workspaceId || undefined, threadId: message.threadId },
                                references: added,
                                notify: {
                                    title: `Vous avez été mentionné dans ${threadData?.name}`,
                                    body: `${updatedMessage.sender?.name} vous a mentionné`,
                                    route: `/${orgId}/${threadData?.workspaceId || 'home'}/${message.threadId}?type=text&select=${id}`,
                                    metadata: { senderName: updatedMessage.sender?.name, senderAvatar: updatedMessage.sender?.avatarUrl, spaceName: threadData?.name },
                                },
                            }).catch(err => console.error("[WS] Error notifying mentions on edit", err));
                        }
                    }
                }
            }

        }
        catch (e) {
            socket.emit("error", "Erreur lors de la modification.");
            console.error("Erreur edit-message : ", e);
        }

        return 0;

    });

    socket.on("edit-message-files", async ({ id, files }: { id: string, files: StoredFile[] }) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.message.findUnique({ where: { id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            // N4 : seuls les fichiers dont l'appelant est réellement propriétaire
            // peuvent être attachés / déplacés — sinon un fileId arbitraire fourni
            // par le client permettait de détourner l'appartenance de n'importe
            // quel fichier de la plateforme.
            const requestedFileIds = files.map((f) => f.id);
            const ownedFiles = requestedFileIds.length > 0
                ? await prisma.storedFile.findMany({ where: { id: { in: requestedFileIds }, ownerId: userId } })
                : [];
            if (ownedFiles.length !== new Set(requestedFileIds).size) {
                return socket.emit("error", "Vous ne pouvez attacher que vos propres fichiers.");
            }
            const ownedFileIds = ownedFiles.map((f) => f.id);

            const updatedMessage = await prisma.message.update({
                where: { id: id },
                data: {
                    files: {
                        set: ownedFileIds.map((fid) => ({ id: fid }))
                    }
                },
                include: {
                    files: true
                }
            });

            const thread = await prisma.thread.findUnique({ where: { id: message.threadId } });

            if (!thread) return socket.emit("error", "Thread non trouvé.");

            // orgId dérivé côté serveur depuis le thread — jamais depuis une
            // valeur fournie par le client (cf. audit N4).
            const threadOrgId = thread.organizationId
                ?? (thread.workspaceId
                    ? (await prisma.workSpace.findUnique({ where: { id: thread.workspaceId }, select: { orgId: true } }))?.orgId
                    : null);
            if (!threadOrgId) return socket.emit("error", "Organisation introuvable pour ce thread.");

            const folders = await prisma.folder.findMany({
                where: {
                    workspaceId: thread.workspaceId || undefined,
                }
            });

            if (ownedFileIds.length > 0) {
                if (folders.find((f: Folder) => f.name == thread?.name))
                {

                    const folderId = folders.find((f: Folder) => f.name == thread?.name)?.id;

                    await prisma.storedFile.updateMany({
                        where: {
                            id: { in: ownedFileIds },
                            ownerId: userId
                        },
                        data: {
                            folderId: folderId
                        }
                    });

                }
                else
                {

                    const newFolder = await prisma.folder.create({
                        data: {
                            name: '#' + thread.name,
                            orgId: threadOrgId,
                            workspaceId: thread.workspaceId || null,
                            ownerId: userId
                        }
                    });

                    await prisma.storedFile.updateMany({
                        where: {
                            id: { in: ownedFileIds },
                            ownerId: userId
                        },
                        data: {
                            folderId: newFolder.id
                        }
                    });

                }
            }

            const sender = await getUser(userId);
            const messageToEmit = { ...updatedMessage, sender };

            io.to(`thread:${message.threadId}`).emit("edit-message", messageToEmit);

        } 
        catch (e) {
            socket.emit("error", "Erreur lors de la modification.");
            console.error("Erreur edit-message-files : ", e);
        }

        return 0;

    });

    socket.on('thread:delete', async ({ orgId, threadId }: { orgId: string, threadId: string }) => {

        const userId = socket.data.userId;

        try {

            const perms = await getPermission(userId, { threadId: threadId, orgId });
            if (!perms || (perms.role !== 'OWNER' && !perms.permissions['FOLDER_DELETE'])) {
                return socket.emit("error", "Interdit.");
            }

            // Deleting the thread cascades Message and StoredFile *rows* away
            // (Thread -> Message -> StoredFile are onDelete: Cascade), but never
            // touches the encrypted blobs on disk — fileManager.deleteFile() is
            // what removes those, so it must run first while the file ids
            // still exist (see the identical fix in tasksService.deleteTask).
            const attachments = await prisma.storedFile.findMany({
                where: { message: { threadId } },
                select: { id: true }
            });
            for (const file of attachments) {
                await fileManager.deleteFile(file.id).catch(err => console.error('[thread:delete] Failed to delete attachment file', file.id, err));
            }

            await prisma.thread.delete({ where: { id: threadId } });
            console.log(`[WS] Emitting thread:deleted for threadId=${threadId} in orgId=${orgId}`);
            io.to(`org:${orgId}`).emit("thread:deleted", { threadId, orgId });

        } 
        catch (error) {
            socket.emit("error", "Erreur envoi.");
        }

        return 0;

    });

    socket.on('thread:update', async ({ orgId, threadId, name, isReadOnly, writersId }: { orgId: string, threadId: string, name: string, isReadOnly?: boolean, writersId?: string[] }) => {

        const userId = socket.data.userId;

        try {

            const perms = await getPermission(userId, { threadId: threadId, orgId });
            if (!perms || (perms.role !== 'OWNER' && !perms.permissions['FOLDER_MANAGE'])) {
                return socket.emit("error", "Interdit.");
            }

            const thread = await prisma.thread.update({ 
                where: { id: threadId },
                data: { 
                    name,
                    ...(isReadOnly !== undefined && { isReadOnly }),
                    ...(writersId && { writersId })
                }
            });

            const parsedThread = parsePrismaThread(thread);

            const payload = { orgId, thread: parsedThread };

            if (parsedThread.isPrivate) {
                parsedThread.membersId.forEach(uid => {
                    io.to(`user:${uid}`).emit("thread:updated", payload);
                });
            } else {
                io.to(`org:${orgId}`).emit("thread:updated", payload);
            }

        } 
        catch (error) {
            socket.emit("error", "Erreur envoi.");
        }

        return 0;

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
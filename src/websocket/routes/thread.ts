import { copiesNeedEnvelope } from '@/services/keyEnvelopeService.js';
import { inGuardedWrite } from "@/services/keyRotation/keyRotationService.js";
import { threadAccessReply } from "@/services/keyRotation/threadAccess.js";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import getUserProfile from "@/utils/getUserProfile.js";
import { StoredFile } from "@/types/types.js";
import { ensureThreadAttachmentsFolder } from "@/cdn/threadAttachmentFolder.js";
import type { RawReference } from "@/services/referencesService.js";
import type { TransferOriginInput } from "@/services/messageTransferService.js";
import { requireThreadAccess } from "@/utils/access.js";
import { listPendingForHolder, recordKeyRequest, resolveKeyRequest } from "@/services/threadKeyRequestService.js";
import { updateThread, deleteThread } from "@/services/threadsService.js";
import { sendThreadMessage, editThreadMessage } from "@/services/messagesService.js";
import { threadNonceAllowed, userIvAllowed } from "@/services/aiRuntime/textDeclaration.js";

import { LRUCache } from 'lru-cache';
import { deleteMessageAndIndex } from '@/services/searchIndexCleanup.js';
import { SIGNATURE_B64_MAX } from '../../validators/index.js';
import { excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqSealed } from '@/utils/sealFormat.js';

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
    }
    // Pas de transferMessage ici : voir le commentaire de
    // messageHistoryIncludeLite ci-dessous, même raisonnement pour les deux.
} as const;

// Historique "allégé" pour les clients qui passent par l'accusé de réception
// de join-thread (et `lite: true` sur load-more). Par rapport à
// messageHistoryInclude :
// - pas de transferMessage : le transfert de message (voir
//   messageTransferService.ts) ne rejoue plus le contenu de l'original — le
//   client déchiffre puis rechiffre pour la destination avant l'envoi, le
//   pointeur transferId/transferOriginDmMessageId (scalaires, déjà renvoyés
//   sans `include`) ne sert qu'à "Voir l'original", résolu à la demande via
//   GET /api/messages/transfer-origin. Joindre transferMessage ici rechargerait
//   (et déchiffrerait) l'original pour rien.
// - pas de réactions sur le message cité : jamais affichées ;
// - fichiers limités aux champs affichés : hash / encryptedFileKey / iv ne
//   servent qu'au téléchargement, qui passe par /api/cdn/meta.
// Chaque relation retirée est une requête et des déchiffrements
// prisma-field-encryption de moins. Les anciens clients (thread-history)
// gardent messageHistoryInclude.
export const messageHistoryIncludeLite = {
    sender: { select: userSelectMinimal },
    files: { select: { id: true, originalName: true, mimeType: true, size: true, workspaceId: true } },
    reactions: {
        select: {
            emoji: true,
            user: { select: userSelectMinimal }
        }
    },
    replyMessage: {
        include: {
            sender: { select: userSelectMinimal },
        }
    },
} as const;

const HISTORY_PAGE_SIZE = 20;

const globalUserCache = new LRUCache<string, any>({
    max: 1000,
    ttl: 1000 * 60 * 5, // 5 minutes
});

const getUser = async (userId: string) => {

    if (globalUserCache.has(userId)) return globalUserCache.get(userId);

    try {
        const user = await getUserProfile(userId);
        if (!user) return { id: userId, name: "Utilisateur inconnu", avatarUrl: "" };
        // Pas d'e-mail : cet objet est diffusé à tout le salon avec chaque
        // nouveau message (new-message), et aucun client ne s'en sert.
        const userData = {
            id: user.id,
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

    socket.on("get-thread-access", async ({ threadId, v }: { threadId: string, v?: number }, callback: (res: any) => void) => {

        try {

            const userId = socket.data.userId;

            if (!userId) {
                return callback({ error: "Non autorisé. Session manquante." });
            }

            // Contrôle complet (org, espace, salon privé) : seul l'accès à
            // l'org de l'espace était vérifié, et rien pour un salon d'accueil
            // — un membre retiré ou expulsé relisait sa clé (audit QW3).
            const access = await requireThreadAccess(userId, threadId);
            if (!access.ok) {
                return callback({ error: "Accès refusé au salon." });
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

            // Rotation des clés (docs/plan/14 §5.2) : `updateRequired` pour un ancien client sur un salon renouvelé, `version` sinon.
            const reply = threadAccessReply(userThreadKey, v);
            // `unsigned` : des copies de cette clé attendent une enveloppe vérifiable, qu'un détenteur peut poser (indice).
            const unsigned = v === 2 && 'encryptedKey' in reply && await copiesNeedEnvelope('thread', cleanThreadId, userThreadKey.version);
            callback(unsigned ? { ...reply, unsigned: true } : reply);

        } catch (error) {
            console.error("Erreur dans get-thread-access:", error);
            callback({ error: "Erreur interne du serveur de sécurité." });
        }

    });

    socket.on("request-thread-keys", async (payload: { threadId?: unknown }) => {
        try {
            const userId = socket.data.userId;
            if (!userId) return;
            const threadId = typeof payload?.threadId === 'string' ? payload.threadId : null;
            if (!threadId) return;

            // Sans contrôle d'accès, ceci diffusait dans la room d'une
            // organisation/d'un espace tiers (`socket.to()` n'exige pas que
            // l'émetteur y soit), et amplifiait : chaque destinataire
            // exécute en retour get-thread-access + une ouverture de clé
            // (audit QW9). Seul un membre ayant déjà une raison de redemander
            // sa clé (needsReadd) a besoin de cet événement.
            const access = await requireThreadAccess(userId, threadId);
            if (!access.ok) return;

            const already = await prisma.threadKey.findUnique({
                where: { threadId_userId: { threadId, userId } },
                select: { id: true },
            });
            if (already) return;

            // Gardée jusqu'à ce qu'une copie soit écrite : un détenteur qui se connecte plus tard la sert
            // (pending-key-requests), au lieu de la perdre si personne n'est en ligne maintenant.
            await recordKeyRequest(threadId, userId);

            // La clé publique diffusée est celle enregistrée côté serveur,
            // jamais celle fournie par le client dans le payload.
            const me = await prisma.user.findUnique({ where: { id: userId }, select: { publicKey: true } });
            if (!me?.publicKey) return;

            const holders = await prisma.threadKey.findMany({ where: { threadId }, select: { userId: true } });

            for (const holder of holders) {
                io.to(`user:${holder.userId}`).emit("key-requested", {
                    threadId,
                    requesterId: userId,
                    publicKey: me.publicKey,
                });
            }
        } catch (e) {
            console.error("Erreur request-thread-keys", e);
        }
    });

    // Demandes de clé en attente que ce membre peut servir (salons dont il détient une copie). Le client ne
    // scelle que pour une clé publique qu'il a déjà vérifiée : jamais de confiance au premier contact ici.
    socket.on("pending-key-requests", async (payload: { after?: unknown } | undefined, ack?: (res: unknown) => void) => {
        if (typeof ack !== 'function') return;
        try {
            const userId = socket.data.userId;
            if (!userId) return ack({ requests: [], next: null });
            const after = typeof payload?.after === 'string' && payload.after.length <= 200 ? payload.after : undefined;
            ack(await listPendingForHolder(userId, after));
        } catch (e) {
            console.error("Erreur pending-key-requests", e);
            ack({ requests: [], next: null, error: true });
        }
    });

    socket.on("distribute-thread-keys", async ({ threadId, targetUserId, encryptedKey, commitment, signature, keyVersion }: { threadId: string, targetUserId: string, encryptedKey: string, commitment?: string, signature?: string, keyVersion?: unknown }) => {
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

            // Redistribution = combler un manque (needsReadd), jamais
            // remplacer : l'upsert laissait tout membre écraser la clé d'un
            // autre, propriétaire compris — DoS ou substitution de clé que le
            // client adoptait sans question (audit QW5, classe C7). Même règle
            // que POST /spaces/:id/key/share.
            if (typeof encryptedKey !== 'string' || encryptedKey.length === 0 || encryptedKey.length > 4096) return;
            // FC4 §2 : enveloppe optionnelle (absente si le distributeur n'est
            // pas encore migré), bornée si présente.
            if ((commitment !== undefined && (typeof commitment !== 'string' || commitment.length > 200))
                || (signature !== undefined && (typeof signature !== 'string' || signature.length > SIGNATURE_B64_MAX))) return;
            // Rotation des clés (14 §4.1, §4.4, I1) : la copie partagée est celle de la version COURANTE, annoncée par le
            // distributeur (`keyVersion`, absent = ancien client : accepté seulement sur un salon jamais renouvelé) ; pendant
            // une rotation exigée, partager l'ancienne clé est une écriture refusée. Garde et écriture dans une transaction.
            // Échéance v5 (D11) : plus de copie pour un compte qui n'a pas migré.
            if ((await excludedFromNewKeys(prisma, [targetUserId])).size > 0) return;
            const written = await inGuardedWrite('thread', threadId, keyVersion, (tx, version) => tx.threadKey.createMany({
                data: [{
                    threadId, userId: targetUserId, version, encryptedKey, pq: isPqSealed(encryptedKey),
                    creatorId: userId, commitment: commitment ?? null, signature: signature ?? null,
                }],
                skipDuplicates: true,
            }));
            if (!written.ok) return;
            const created = written.value;
            if (created.count === 0) return;
            const fromRequest = await resolveKeyRequest(threadId, targetUserId);

            // Notify the target user so they can retry joining
            io.to(`user:${targetUserId}`).emit("keys-distributed", { threadId, fromRequest });
        } catch (e) {
            console.error("Erreur distribute-thread-keys", e);
        }
    });

    // Deux modes :
    // - avec accusé de réception (clients à jour) : l'historique allégé
    //   (messageHistoryIncludeLite) revient dans l'ack, qui le lie sans
    //   ambiguïté à SA requête ; le client y ajoute joinId pour écarter une
    //   réponse périmée.
    // - sans (anciens clients) : émission thread-history avec
    //   messageHistoryInclude, comme avant.
    socket.on("join-thread", async (
        { threadId, joinId }: { threadId: string; joinId?: number },
        ack?: (res: any) => void
    ) => {

        const userId = socket.data.userId;
        if (!userId) return;

        const reply = typeof ack === 'function';
        const fail = (message: string) => reply ? ack!({ error: message, joinId }) : socket.emit("error", message);

        // Un nouveau join-thread de ce socket annule le précédent : deux join
        // lancés coup sur coup peuvent se terminer dans le désordre, et
        // l'ancien rejoignait alors son salon (et renvoyait son historique)
        // APRÈS le nouveau.
        const seq = socket.data.threadJoinSeq = (socket.data.threadJoinSeq ?? 0) + 1;

        try {

            // Contrôle d'accès et lecture de l'historique en parallèle : rien
            // n'est envoyé ni rejoint tant que le contrôle n'a pas abouti.
            const [access, messages] = await Promise.all([
                requireThreadAccess(userId, threadId),
                reply
                    ? prisma.message.findMany({
                        where: { threadId },
                        take: HISTORY_PAGE_SIZE,
                        orderBy: { createdAt: "desc" },
                        include: messageHistoryIncludeLite
                    })
                    : prisma.message.findMany({
                        where: { threadId },
                        take: HISTORY_PAGE_SIZE,
                        orderBy: { createdAt: "desc" },
                        include: messageHistoryInclude
                    }),
            ]);

            if (seq !== socket.data.threadJoinSeq) {
                if (reply) ack!({ stale: true, joinId });
                return;
            }

            if (!access.ok) {
                console.warn(`[WS] join-thread denied: user ${userId} on thread ${threadId} (${access.error})`);
                fail("Accès refusé au salon.");
                return;
            }

            // Parité avec GET /api/messages/message/:id (audit QW10) :
            // l'accès au salon ne suffit pas, encore faut-il READ.
            if (!access.perm.permissions['READ']) {
                fail("Vous n'avez pas la permission de lire ce salon.");
                return;
            }

            // Un seul salon à la fois : sans ça, le socket restait dans tous
            // les salons visités et recevait leurs messages, éditions,
            // suppressions et réactions jusqu'à la fermeture de la vue.
            const room = `thread:${threadId}`;
            socket.rooms.forEach((r: string) => {
                if (r.startsWith("thread:") && r !== room) socket.leave(r);
            });
            socket.join(room);

            const payload = { threadId, messages, hasMore: messages.length >= HISTORY_PAGE_SIZE, joinId };
            if (reply) ack!(payload);
            else socket.emit("thread-history", payload);

        } catch (error) {
            console.error("Erreur dans join-thread:", error);
            fail("Impossible de charger l'historique.");
        }
    });

    socket.on("load-more", async ({ threadId, before, lite = false }: { threadId: string, before: string, lite?: boolean }) => {

        try {
            const userId = socket.data.userId;
            if (!userId) return;

            const access = await requireThreadAccess(userId, threadId);
            if (!access.ok) {
                console.warn(`[WS] load-more denied: user ${userId} on thread ${threadId} (${access.error})`);
                socket.emit("error", "Accès refusé au salon.");
                return;
            }
            if (!access.perm.permissions['READ']) {
                socket.emit("error", "Vous n'avez pas la permission de lire ce salon.");
                return;
            }

            const page = {
                where: { threadId },
                take: HISTORY_PAGE_SIZE,
                skip: 1,
                cursor: { id: before },
                orderBy: { createdAt: 'desc' as const },
            };

            const messages = lite
                ? await prisma.message.findMany({ ...page, include: messageHistoryIncludeLite })
                : await prisma.message.findMany({ ...page, include: messageHistoryInclude });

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

            await prisma.$transaction((tx) => deleteMessageAndIndex(tx, message.threadId, messageId));

            io.to(`thread:${message.threadId}`).emit("delete-message", messageId);

        } 
        catch (e) {
            socket.emit("error", "Erreur lors de la suppression.");
            console.error("Erreur delete-message : ", e);
        }

        return 0;

    });

    // Logique partagée avec le canal du runtime (messagesService.ts) : un seul chemin d'envoi, de modification et de
    // contrôle des droits. Un `iv` m3 d'auteur `rt1:` est refusé : seul le runtime écrit au nom de sa délégation.
    socket.on("send-message", async (payload: {
        threadId: string,
        content: string,
        iv: string,
        nonce: string,
        replyToId?: string,
        context: 'home' | 'workspace' | 'dm',
        references?: RawReference[],
        transferOrigin?: TransferOriginInput,
        plan?: unknown,
        poll?: unknown
    }, callback?: (res: any) => void) => {

        const userId = socket.data.userId;

        try {

            if (!userIvAllowed(payload?.iv) || !threadNonceAllowed(payload?.nonce)) {
                if (callback) callback({ error: "Format de message refusé." });
                return socket.emit("error", "Format de message refusé.");
            }

            const result = await sendThreadMessage(userId, payload, (message) => {
                if (callback) callback(message);
            });
            if (!result.ok) {
                if (callback) callback({ error: result.error });
                return socket.emit("error", result.socketError);
            }

        }
        catch (error) {
            console.error("[Socket] SendMessage Error:", error);
            if (callback) callback({ error: "Erreur lors de la création en base." });
            socket.emit("error", "Erreur envoi.");
        }

        return 0;

    });

    socket.on("edit-message", async (payload: { id: string, content: string, iv: string, references?: RawReference[], plan?: unknown }) => {

        const userId = socket.data.userId;

        try {

            if (!userIvAllowed(payload?.iv)) return socket.emit("error", "Format de message refusé.");

            const result = await editThreadMessage(userId, payload);
            if (!result.ok) return socket.emit("error", result.socketError);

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

            if (ownedFileIds.length > 0) {
                // "#<salon>/<AAAA-MM-JJ>" — un seul dossier par salon, un
                // sous-dossier par jour (cf. cdn/threadAttachmentFolder.ts).
                // Rangement secondaire : s'il échoue, les fichiers sont déjà
                // liés au message, qui doit quand même être diffusé plus bas
                // — sinon ses pièces jointes n'apparaissent qu'au rechargement.
                try {
                    const folderId = await ensureThreadAttachmentsFolder(thread, threadOrgId, userId, message.createdAt);
                    await prisma.storedFile.updateMany({
                        where: {
                            id: { in: ownedFileIds },
                            ownerId: userId
                        },
                        data: { folderId }
                    });
                } catch (e) {
                    console.error("Rangement des pièces jointes impossible : ", e);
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

            // Logique partagée avec DELETE /threads/:threadId et l'outil IA delete_thread (threadsService.ts).
            const result = await deleteThread(userId, threadId, { expectedOrgId: orgId });
            if (!result.ok && (result.status === 403 || result.status === 404)) return socket.emit("error", "Interdit.");
            if (!result.ok) return socket.emit("error", "Erreur envoi.");

        } 
        catch (error) {
            socket.emit("error", "Erreur envoi.");
        }

        return 0;

    });

    socket.on('thread:update', async ({ orgId, threadId, name, isReadOnly, writersId }: { orgId: string, threadId: string, name: string, isReadOnly?: boolean, writersId?: string[] }) => {

        const userId = socket.data.userId;

        try {

            // Logique partagée avec PATCH /threads/:threadId et l'outil IA update_thread (threadsService.ts).
            const result = await updateThread(userId, threadId, { name, isReadOnly, writersId }, { expectedOrgId: orgId });
            if (!result.ok && (result.status === 403 || result.status === 404)) return socket.emit("error", "Interdit.");
            if (!result.ok) return socket.emit("error", "Erreur envoi.");

        } 
        catch (error) {
            socket.emit("error", "Erreur envoi.");
        }

        return 0;

    });

    socket.on("typing", ({ threadId, isTyping }: { threadId: string, isTyping: boolean }) => {
        // Seulement depuis le salon où join-thread a fait entrer ce socket
        // (accès vérifié) — sinon n'importe qui pouvait signaler une frappe
        // dans n'importe quel salon.
        if (!socket.rooms.has(`thread:${threadId}`)) return;
        socket.to(`thread:${threadId}`).emit("user-typing", {
            userId: socket.data.userId,
            isTyping
        });
    });

    socket.on("leave-thread", (threadId: string) => {
        socket.leave(`thread:${threadId}`);
    });
    
};
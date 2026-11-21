import { Server, Socket } from "socket.io";
import getPermission from "@/utils/getPermission.js";
import { prisma } from "@/lib/prisma.js";
import getUserProfile from "@/utils/getUserProfile.js";
import { StoredFile } from "@/types/types.js";
import { ensureThreadAttachmentsFolder } from "@/cdn/threadAttachmentFolder.js";
import { createAndSendNotification, filterUnmutedRecipients } from "../../services/notificationService.js";
import parsePrismaThread from "@/utils/parsePrismaThread.js";
import { fileManager } from "@/cdn/FileManager.js";
import { validateReferences, persistReferences, replaceReferences, notifyMentionedUsers, type RawReference } from "@/services/referencesService.js";
import { validateTransferOrigin, type TransferOriginInput } from "@/services/messageTransferService.js";
import { referencesSidecarSchema } from "@/validators/index.js";
import { requireThreadAccess } from "@/utils/access.js";
import { emitNewMessageNotif } from "@/websocket/newMessageNotif.js";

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
const messageHistoryIncludeLite = {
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

// Permissions de gestion d'un salon (thread:update / thread:delete). L'orgId
// vient du client : sans vérifier que le salon lui appartient réellement,
// n'importe quel propriétaire de SA propre organisation (tout compte peut en
// créer une) obtenait toutes les permissions et pouvait supprimer, renommer
// ou verrouiller un salon de n'importe quelle autre organisation dont il
// connaissait l'id. Les permissions sont résolues sur l'espace du salon
// (surcharges de rôles comprises).
async function getThreadManagePermission(userId: string, threadId: string, orgId: string) {
    const target = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { organizationId: true, workspaceId: true, ownerId: true, workspace: { select: { orgId: true } } },
    });
    const realOrgId = target?.organizationId ?? target?.workspace?.orgId;
    if (!target || !realOrgId || realOrgId !== orgId) return null;

    // Accès réel au salon (privé, espace) en plus des droits : un porteur de
    // THREAD_MANAGE / THREAD_DELETE gérait un salon privé sans en être membre
    // (audit QA13). requireThreadAccess résout déjà les surcharges d'espace.
    const access = await requireThreadAccess(userId, threadId);
    // Le créateur d'un thread le gère et le supprime toujours ; THREAD_MANAGE
    // et THREAD_DELETE portent sur les threads des autres.
    return access.ok ? { ...access.perm, isThreadOwner: target.ownerId === userId } : null;
}

export default (io: Server, socket: Socket) => {

    socket.on("get-thread-access", async ({ threadId }: { threadId: string }, callback: (res: any) => void) => {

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

            callback({
                encryptedKey: userThreadKey.encryptedKey,
                // FC4 §2
                creatorId: userThreadKey.creatorId,
                commitment: userThreadKey.commitment,
                signature: userThreadKey.signature,
                // Synco AI (Q21, L03d) : enveloppe rt1 réinitialisée par un humain — une enveloppe
                // épinglée qui disparaît ou change n'est jamais acceptée en silence.
                envelopeResetAt: userThreadKey.envelopeResetAt?.toISOString() ?? null,
                // Délégation dont le mandat couvre l'enveloppe courante (null : celle de creatorId).
                envelopeDelegationId: userThreadKey.envelopeDelegationId ?? null,
            });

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
            // exécute en retour get-thread-access + un déchiffrement RSA
            // (audit QW9). Seul un membre ayant déjà une raison de redemander
            // sa clé (needsReadd) a besoin de cet événement.
            const access = await requireThreadAccess(userId, threadId);
            if (!access.ok) return;

            const already = await prisma.threadKey.findUnique({
                where: { threadId_userId: { threadId, userId } },
                select: { id: true },
            });
            if (already) return;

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

    socket.on("distribute-thread-keys", async ({ threadId, targetUserId, encryptedKey, commitment, signature }: { threadId: string, targetUserId: string, encryptedKey: string, commitment?: string, signature?: string }) => {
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
                || (signature !== undefined && (typeof signature !== 'string' || signature.length > 200))) return;
            const created = await prisma.threadKey.createMany({
                data: [{
                    threadId, userId: targetUserId, encryptedKey,
                    creatorId: userId, commitment: commitment ?? null, signature: signature ?? null,
                }],
                skipDuplicates: true,
            });
            if (created.count === 0) return;

            // Notify the target user so they can retry joining
            io.to(`user:${targetUserId}`).emit("keys-distributed", { threadId });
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
        references?: RawReference[],
        transferOrigin?: TransferOriginInput
    }, callback?: (res: any) => void) => {

        const userId = socket.data.userId;

        try {

            // Même règle que la lecture (join-thread) : getPermission({ threadId })
            // n'évaluait que l'organisation, si bien que tout membre de l'org
            // pouvait écrire dans les salons d'espaces auxquels il n'a aucun lien.
            const access = await requireThreadAccess(userId, payload.threadId);
            if (!access.ok) {
                if (callback) callback({ error: "Accès refusé" });
                return socket.emit("error", "Accès refusé au salon.");
            }
            const perms = access.perm;

            const thread = await prisma.thread.findUnique({
                where: { id: payload.threadId },
                select: { isReadOnly: true, ownerId: true, writersId: true }
            });
            if (!thread) {
                if (callback) callback({ error: "Accès refusé" });
                return socket.emit("error", "Accès refusé au salon.");
            }

            if (thread.isReadOnly) {
                const canWrite = thread.ownerId === userId ||
                                 thread.writersId.includes(userId) ||
                                 perms.isOwner ||
                                 perms.permissions['THREAD_MANAGE'];
                if (!canWrite) {
                    if (callback) callback({ error: "Ce salon est en lecture seule" });
                    return socket.emit("error", "Ce salon est en lecture seule.");
                }
            }

            // POST /api/messages refuse l'envoi sans WRITE ; ce chemin (le
            // seul réellement utilisé par synco_app) ne regardait que
            // isReadOnly — un rôle/une surcharge d'espace qui retire WRITE
            // n'avait donc aucun effet (audit QW10).
            if (!perms.permissions['WRITE']) {
                if (callback) callback({ error: "Vous n'avez pas la permission d'écrire ici." });
                return socket.emit("error", "Vous n'avez pas la permission d'écrire ici.");
            }

            if (payload.replyToId) {
                // Le message cité doit appartenir à CE salon : sans ce
                // contrôle, connaître l'id (cuid) d'un message d'un salon
                // privé tiers suffisait à en obtenir le contenu complet via
                // l'accusé de réception puis l'historique (audit QW10).
                const replied = await prisma.message.findFirst({
                    where: { id: payload.replyToId, threadId: payload.threadId },
                    select: { id: true },
                });
                if (!replied) {
                    if (callback) callback({ error: "Message cité introuvable." });
                    return socket.emit("error", "Message cité introuvable.");
                }
            }

            const transferOrigin = await validateTransferOrigin(userId, payload.transferOrigin);

            const newMessage = await prisma.message.create({
                data: {
                    threadId: payload.threadId,
                    senderId: userId,
                    content: payload.content,
                    iv: payload.iv,
                    replyToId: payload.replyToId,
                    nonce: payload.nonce,
                    transferId: transferOrigin?.kind === 'thread' ? transferOrigin.id : undefined,
                    transferOriginDmMessageId: transferOrigin?.kind === 'dm' ? transferOrigin.id : undefined,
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
            await emitNewMessageNotif(payload.threadId, messageWithSender, { threadName: threadData?.name });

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

                filterUnmutedRecipients(otherMembers, { threadId: payload.threadId, spaceId: threadData.workspaceId })
                .then(recipients => Promise.all(recipients.map(async (memberId) => {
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
                })))
                .catch(err => console.error("[WS] Error filtering muted members", err));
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
            // Un ex-membre réécrivait encore ses anciens messages (audit QA2).
            const editAccess = await requireThreadAccess(userId, message.threadId);
            if (!editAccess.ok) return socket.emit("error", "Interdit.");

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

            const perms = await getThreadManagePermission(userId, threadId, orgId);
            if (!perms || (!perms.isOwner && !perms.isThreadOwner && !perms.permissions['THREAD_DELETE'])) {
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

            const perms = await getThreadManagePermission(userId, threadId, orgId);
            if (!perms || (!perms.isOwner && !perms.isThreadOwner && !perms.permissions['THREAD_MANAGE'])) {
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
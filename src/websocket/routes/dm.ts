import { Server, Socket } from "socket.io";
import crypto from 'crypto';
import { prisma } from "@/lib/prisma.js";
import { z } from "zod";
import { LRUCache } from 'lru-cache';
import { createAndSendNotification } from "../../services/notificationService.js";
import { validateReferences, persistReferences, replaceReferences, notifyMentionedUsers, type RawReference } from "@/services/referencesService.js";
import { validateTransferOrigin } from "@/services/messageTransferService.js";
import { referencesSidecarSchema } from "@/validators/index.js";
import { requireThreadAccess } from "@/utils/access.js";
import { isConversationKeyDmNonce, userDmNonceAllowed } from "@/services/aiRuntime/textDeclaration.js";
import { recordDmPlanOutput } from "@/services/messagesService.js";
import { parsePollCreate, pollCreateData } from "@/services/polls/pollLogic.js";

// Reusable select fragments — only fetch fields needed for display
// Avoids prisma-field-encryption decrypting heavy fields (encryptedPrivateKey, keyIv, pinSalt, etc.)
const userSelectLight = {
    id: true,
    name: true,
    avatarUrl: true,
    publicKey: true,
} as const;

const userSelectMinimal = {
    id: true,
    name: true,
    avatarUrl: true,
} as const;

const dmMessageInclude = {
    sender: { select: userSelectLight },
    // publicKey is needed client-side to re-wrap the AES key for the peer
    // when a message gets edited (see ChatMessage.vue's saveEdit) — must
    // stay userSelectLight, not userSelectMinimal, or edits silently corrupt
    // the recipient's copy of the message.
    recipient: { select: userSelectLight },
    replyMessage: {
        include: {
            sender: { select: userSelectMinimal },
        }
    },
    files: true,
    reactions: {
        include: {
            user: { select: userSelectMinimal }
        }
    }
} as const;

// Historique "allégé", envoyé aux clients qui passent par l'accusé de
// réception de join-dm (et `lite: true` sur load-more-dm). Un DM n'implique
// que deux utilisateurs, que le client a déjà dans openedOrg.members : ni
// sender/recipient (avec leur publicKey JWK, répétés à chaque message), ni les
// utilisateurs des réactions ne sont utiles — il les retrouve par id. Chaque
// champ omis est aussi un déchiffrement prisma-field-encryption de moins.
// Les anciens clients (qui écoutent dm:history) gardent dmMessageInclude.
export const dmHistorySelect = {
    id: true,
    senderId: true,
    recipientId: true,
    replyToId: true,
    isE2EE: true,
    content: true,
    nonce: true,
    encryptedAesKey: true,
    selfEncryptedAesKey: true,
    type: true,
    voiceInviteThreadId: true,
    voiceInviteOrgId: true,
    voiceInviteSpaceId: true,
    voiceInviteThreadName: true,
    edited: true,
    createdAt: true,
    pinnedAt: true,
    pinnedById: true,
    replyMessage: {
        select: {
            id: true,
            senderId: true,
            isE2EE: true,
            content: true,
            nonce: true,
            encryptedAesKey: true,
            selfEncryptedAesKey: true,
            type: true,
        }
    },
    // hash / encryptedFileKey / iv ne servent qu'au téléchargement, qui passe
    // par /api/cdn/meta — inutile de les déchiffrer pour chaque message.
    files: { select: { id: true, originalName: true, mimeType: true, size: true, workspaceId: true } },
    reactions: { select: { emoji: true, userId: true } },
} as const;

export function dmConversationWhere(userId: string, otherUserId: string) {
    return {
        OR: [
            { senderId: userId, recipientId: otherUserId },
            { senderId: otherUserId, recipientId: userId }
        ]
    };
}

// Short-TTL cache to avoid re-running the membership check on every
// join-dm / dm:send-message — org membership changes are rare, and the
// underlying query was showing up as the main cause of slow DM loads.
const sharesOrgCache = new LRUCache<string, boolean>({
    max: 2000,
    ttl: 1000 * 30, // 30 seconds
});

function sharesOrgCacheKey(userId: string, otherUserId: string): string {
    // Order-independent: sharing an org is a symmetric relationship.
    return userId < otherUserId ? `${userId}:${otherUserId}` : `${otherUserId}:${userId}`;
}

// A DM (or an incoming call) may only be initiated between users who share
// at least one organization — without this, any account can message or
// ring any other user on the platform with no prior relationship (see M11).
// Exported so REST routes (e.g. dmKeys.ts) can reuse the same check instead
// of duplicating it.
export async function sharesOrgWith(userId: string, otherUserId: string): Promise<boolean> {
    const cacheKey = sharesOrgCacheKey(userId, otherUserId);
    const cached = sharesOrgCache.get(cacheKey);
    if (cached !== undefined) return cached;

    // Two indexed lookups (both hit org_members' userId index) instead of
    // a relational `some` traversal, which only benefited from the
    // (organizationId, userId) unique index when filtering by organizationId
    // first — here we only have userId, so it degraded to a full scan.
    const myOrgs = await prisma.orgMember.findMany({
        where: { userId },
        select: { organizationId: true },
    });

    let shared = false;
    if (myOrgs.length > 0) {
        const match = await prisma.orgMember.findFirst({
            where: {
                userId: otherUserId,
                organizationId: { in: myOrgs.map(m => m.organizationId) },
            },
            select: { id: true },
        });
        shared = !!match;
    }

    sharesOrgCache.set(cacheKey, shared);
    return shared;
}

// Variante quand le client indique l'organisation où il regarde la
// conversation : une seule requête sur l'index unique (organizationId,
// userId) au lieu des deux requêtes enchaînées de sharesOrgWith. Un résultat
// négatif n'est pas mis en cache : les deux utilisateurs peuvent encore
// partager une AUTRE organisation.
async function sharesGivenOrg(orgId: string, userId: string, otherUserId: string): Promise<boolean> {
    const cacheKey = sharesOrgCacheKey(userId, otherUserId);
    if (sharesOrgCache.get(cacheKey) === true) return true;

    const participants = [...new Set([userId, otherUserId])];
    const count = await prisma.orgMember.count({
        where: { organizationId: orgId, userId: { in: participants } },
    });

    if (count === participants.length) {
        sharesOrgCache.set(cacheKey, true);
        return true;
    }
    return false;
}

export default (io: Server, socket: Socket) => {

    // Deux modes :
    // - avec accusé de réception (clients à jour) : l'historique allégé
    //   (dmHistorySelect) revient dans l'ack, qui le lie sans ambiguïté à SA
    //   requête ; le client y ajoute joinId pour écarter une réponse périmée.
    // - sans (anciens clients) : émission dm:history avec dmMessageInclude,
    //   comme avant.
    socket.on("join-dm", async (
        { recipientId, orgId, joinId, limit = 40 }: { recipientId: string; orgId?: string; joinId?: number; limit?: number },
        ack?: (res: any) => void
    ) => {

        const userId = socket.data.userId;
        const safeLimit = Math.min(limit, 100);
        const reply = typeof ack === 'function';
        const fail = (message: string) => reply ? ack!({ error: message, joinId }) : socket.emit("error", message);

        // Un nouveau join-dm de ce socket annule le précédent : deux join
        // lancés coup sur coup peuvent se terminer dans le désordre, et
        // l'ancien rejoignait alors son salon (et renvoyait son historique)
        // APRÈS le nouveau.
        const seq = socket.data.dmJoinSeq = (socket.data.dmJoinSeq ?? 0) + 1;

        try {

            // Contrôle d'accès et lecture de l'historique en parallèle : rien
            // n'est envoyé ni rejoint tant que le contrôle n'a pas abouti.
            const [allowed, lastMessages] = await Promise.all([
                (orgId ? sharesGivenOrg(orgId, userId, recipientId) : Promise.resolve(false))
                    .then(ok => ok || sharesOrgWith(userId, recipientId)),
                reply
                    ? prisma.dMMessage.findMany({
                        where: dmConversationWhere(userId, recipientId),
                        take: safeLimit + 1,
                        orderBy: { createdAt: 'desc' },
                        select: dmHistorySelect
                    })
                    : prisma.dMMessage.findMany({
                        where: dmConversationWhere(userId, recipientId),
                        take: safeLimit + 1,
                        orderBy: { createdAt: 'desc' },
                        include: dmMessageInclude
                    }),
            ]);

            if (seq !== socket.data.dmJoinSeq) {
                if (reply) ack!({ stale: true, joinId });
                return 0;
            }

            if (!allowed) {
                fail("Impossible d'accéder à cette conversation.");
                return 0;
            }

            const dmRoomId = `dm:${[userId, recipientId].sort().join('_')}`;
            socket.rooms.forEach((room: string) => {
                if (room.startsWith("dm:") && room !== dmRoomId) socket.leave(room);
            });
            socket.join(dmRoomId);

            const hasMore = lastMessages.length > safeLimit;
            const messagesToSend = hasMore ? lastMessages.slice(0, -1) : lastMessages;

            const payload = {
                recipientId: recipientId,
                messages: messagesToSend.reverse(),
                hasMore,
                joinId,
            };

            if (reply) ack!(payload);
            else socket.emit("dm:history", payload);

        }
        catch (error) {
            console.error("Erreur History DM:", error);
            fail("Impossible de charger l'historique.");
        }

        return 0;

    });

    // Load more DM messages with pagination
    socket.on("load-more-dm", async ({ recipientId, before, limit = 20, lite = false }: { recipientId: string; before: string; limit?: number; lite?: boolean }) => {
        const userId = socket.data.userId;
        const safeLimit = Math.min(limit, 100);

        try {
            // Simple contrôle d'existence du curseur : select id seul, sinon
            // tous les champs chiffrés du message étaient déchiffrés pour rien.
            const refMessage = await prisma.dMMessage.findUnique({
                where: { id: before },
                select: { id: true }
            });

            if (!refMessage) {
                socket.emit("error", "Message de référence introuvable.");
                return;
            }

            const page = {
                where: dmConversationWhere(userId, recipientId),
                take: safeLimit + 1, // Take one extra to check if there are more
                skip: 1, // Skip the cursor itself — without this the reference message duplicates
                cursor: { id: before },
                orderBy: { createdAt: 'desc' as const },
            };

            // `lite` : même historique allégé que join-dm (cf. dmHistorySelect).
            const moreMessages = lite
                ? await prisma.dMMessage.findMany({ ...page, select: dmHistorySelect })
                : await prisma.dMMessage.findMany({ ...page, include: dmMessageInclude });

            // hasMore is true if we got more messages than the limit (meaning there are more to load)
            const hasMore = moreMessages.length > safeLimit;
            
            // Remove the extra message if we have one
            const messagesToSend = hasMore ? moreMessages.slice(0, -1) : moreMessages;

            socket.emit("dm-more-messages", {
                messages: messagesToSend.reverse(),
                hasMore
            });

        } catch (error) {
            console.error("Erreur Load More DM:", error);
            socket.emit("error", "Impossible de charger plus de messages.");
        }
    });

    // Lecture d'une conversation privée SANS changer de salle (outils `read_dm` et `edit_dm` de l'agent, appareil
    // seulement, EX-13) : mêmes droits que join-dm (org partagée), mêmes champs que son accusé de réception, du plus
    // ancien au plus récent ; `before` borne la page.
    socket.on("dm:read-page", async (
        { recipientId, before, limit = 50 }: { recipientId: string; before?: string; limit?: number },
        ack?: (res: any) => void
    ) => {
        if (typeof ack !== 'function') return;
        const userId = socket.data.userId;
        try {
            if (typeof recipientId !== 'string' || !(await sharesOrgWith(userId, recipientId))) return ack({ error: "Impossible d'accéder à cette conversation." });
            const take = Math.min(Math.max(Number.isInteger(limit) ? limit : 50, 1), 100);
            let createdBefore: Date | undefined;
            if (before !== undefined) {
                const ref = await prisma.dMMessage.findFirst({ where: { id: String(before), ...dmConversationWhere(userId, recipientId) }, select: { createdAt: true } });
                if (!ref) return ack({ error: "Message de référence introuvable." });
                createdBefore = ref.createdAt;
            }
            const rows = await prisma.dMMessage.findMany({
                where: { ...dmConversationWhere(userId, recipientId), ...(createdBefore ? { createdAt: { lt: createdBefore } } : {}) },
                take: take + 1,
                orderBy: { createdAt: 'desc' },
                select: dmHistorySelect,
            });
            const hasMore = rows.length > take;
            ack({ messages: (hasMore ? rows.slice(0, -1) : rows).reverse(), hasMore });
        } catch (error) {
            console.error("Erreur dm:read-page:", error);
            ack({ error: "Impossible de charger l'historique." });
        }
    });

    // Un message privé par son identifiant, pour un participant (outil `edit_dm`, appareil seulement).
    socket.on("dm:get-message", async ({ id }: { id: string }, ack?: (res: any) => void) => {
        if (typeof ack !== 'function') return;
        const userId = socket.data.userId;
        try {
            const message = await prisma.dMMessage.findFirst({
                where: { id: String(id), OR: [{ senderId: userId }, { recipientId: userId }] },
                select: dmHistorySelect,
            });
            if (!message) return ack({ error: "Message non trouvé." });
            ack({ message });
        } catch (error) {
            console.error("Erreur dm:get-message:", error);
            ack({ error: "Message non trouvé." });
        }
    });

    // Schéma de validation pour les messages DM
    // content peut être vide : un message "fichiers seuls" (sans légende)
    // envoie le texte vide, les fichiers étant liés ensuite via
    // edit-dm-message-files une fois le message créé (cf. thread.ts).
    const dmMessageSchema = z.object({
      recipientId: z.string(),
      isE2EE: z.boolean(),
      content: z.string().max(10000),
      nonce: z.string().min(1),
      encryptedAesKey: z.string().optional(),
      selfEncryptedAesKey: z.string().optional(),
      replyToId: z.string().optional(),
      references: z.array(z.object({ type: z.enum(['user', 'thread', 'task', 'file', 'folder', 'role']), id: z.string().min(1) })).max(50).optional(),
      transferOrigin: z.object({ kind: z.enum(['thread', 'dm']), id: z.string().min(1) }).optional(),
      // Plan d'action (12 §4.2) : `"<planId>/<n>"`, même sens que l'en-tête X-Synco-Plan, aucun effet sur les droits.
      plan: z.string().max(100).optional(),
      // Sondage : `content` en est la question, les libellés sont chiffrés avec la clé du message (validé par parsePollCreate).
      poll: z.unknown().optional()
    });

    socket.on("dm:send-message", async (payload, callback?: (res: any) => void) => {
        try {
            const validated = dmMessageSchema.parse(payload);
            const userId = socket.data.userId;

            // 12 §4.3 : un MP `d3` n'a qu'un auteur, `ai` (aucune MP en mode autonome, EX-13).
            if (!userDmNonceAllowed(validated.nonce)) {
                if (callback) callback({ error: "Format de message refusé." });
                return socket.emit("error", "Format de message refusé.");
            }

            if (!(await sharesOrgWith(userId, validated.recipientId))) {
                if (callback) callback({ error: "Impossible d'envoyer un message à cet utilisateur." });
                return socket.emit("error", "Impossible d'envoyer un message à cet utilisateur.");
            }

            if (validated.replyToId) {
                // Le message cité doit appartenir à CETTE conversation : sans
                // ce contrôle, un replyToId visant le DM de deux tiers
                // revenait avec son contenu complet (content/encryptedAesKey/
                // selfEncryptedAesKey) dans l'accusé de réception puis
                // l'historique de l'attaquant (audit QW10).
                const replied = await prisma.dMMessage.findFirst({
                    where: { id: validated.replyToId, ...dmConversationWhere(userId, validated.recipientId) },
                    select: { id: true },
                });
                if (!replied) {
                    if (callback) callback({ error: "Message cité introuvable." });
                    return socket.emit("error", "Message cité introuvable.");
                }
            }

            const dmRoomId = `dm:${[userId, validated.recipientId].sort().join('_')}`;

            const transferOrigin = await validateTransferOrigin(userId, validated.transferOrigin);

            const parsedPoll = validated.poll === undefined || validated.poll === null ? null : parsePollCreate(validated.poll);
            if (parsedPoll && !parsedPoll.ok) {
                if (callback) callback({ error: parsedPoll.error });
                return socket.emit("error", parsedPoll.error);
            }
            // Un sondage de MP est forcément chiffré : ses options le sont avec la clé du message, sa clé AES, ou la clé de
            // conversation que cite un MP v5 (`d4`, `d5`), qui n'a pas de clé propre.
            const ownKey = !!validated.encryptedAesKey && !!validated.selfEncryptedAesKey;
            if (parsedPoll && (!validated.isE2EE || !(ownKey || isConversationKeyDmNonce(validated.nonce)))) {
                if (callback) callback({ error: "Sondage invalide." });
                return socket.emit("error", "Sondage invalide.");
            }

            const newMessage = await prisma.dMMessage.create({
                data: {
                    recipientId: validated.recipientId,
                    senderId: userId,
                    content: validated.content,
                    isE2EE: validated.isE2EE,
                    nonce: validated.nonce,
                    encryptedAesKey: validated.encryptedAesKey,
                    selfEncryptedAesKey: validated.selfEncryptedAesKey,
                    replyToId: validated.replyToId || null,
                    transferId: transferOrigin?.kind === 'dm' ? transferOrigin.id : undefined,
                    transferOriginMessageId: transferOrigin?.kind === 'thread' ? transferOrigin.id : undefined,
                    ...(parsedPoll?.ok ? { type: 'poll', poll: { create: pollCreateData(parsedPoll.data, userId, null) } } : {}),
                },
                include: dmMessageInclude
            });

            if (callback) callback(newMessage);

            io.to(dmRoomId).emit("dm:new-message", newMessage);
            io.to(`user:${validated.recipientId}`).emit("notif:dm:new-message", newMessage);

            await recordDmPlanOutput(userId, validated.plan, validated.recipientId, { id: newMessage.id, peerId: validated.recipientId });

            // Une DM n'a pas d'orgId propre (contrairement à un salon) — on le
            // résout via l'org partagée entre les deux participants, seule
            // portée valable pour vérifier l'accès aux entités référencées.
            let dmMentionedRecipient = false;
            if (validated.references?.length) {
                const parsedRefs = referencesSidecarSchema.safeParse(validated.references);
                if (parsedRefs.success) {
                    const membership = await prisma.orgMember.findFirst({
                        where: { userId, organization: { members: { some: { userId: validated.recipientId } } } },
                        select: { id: true, organizationId: true }
                    });
                    if (membership) {
                        const validatedRefs = await validateReferences(userId, { orgId: membership.organizationId }, parsedRefs.data);
                        await persistReferences({ dmMessageId: newMessage.id }, validatedRefs);
                        dmMentionedRecipient = validatedRefs.some(r => r.type === 'user' && r.id === validated.recipientId);
                        if (validatedRefs.some(r => r.type === 'user')) {
                            notifyMentionedUsers({
                                senderId: userId,
                                scope: { orgId: membership.organizationId, dmParticipantIds: [userId, validated.recipientId] },
                                references: validatedRefs,
                                notify: {
                                    title: `Vous avez été mentionné`,
                                    body: `${newMessage.sender.name} vous a mentionné`,
                                    route: `/${membership.organizationId}/chat/${membership.id}?select=${newMessage.id}`,
                                    metadata: { senderName: newMessage.sender.name, senderAvatar: newMessage.sender.avatarUrl },
                                },
                            }).catch(err => console.error("[WS] Error notifying DM mentions", err));
                        }
                    }
                }
            }

            // Create notification for recipient (async)
            // La route `/chat/dm/:userId` n'a jamais existé dans le router (les
            // conversations privées vivent sous `/:orgId/chat/:userId`, où
            // userId est en réalité l'OrgMember.id de l'AUTRE participant, cf.
            // ChatView.vue) — un clic sur cette notification n'ouvrait donc
            // jamais la conversation. On résout ici l'org partagée et l'id de
            // membre de l'expéditeur pour construire un lien qui fonctionne
            // réellement, avec le message mis en surbrillance à l'arrivée.
            if (!dmMentionedRecipient) {
                prisma.orgMember.findFirst({
                    where: {
                        userId,
                        organization: { members: { some: { userId: validated.recipientId } } }
                    },
                    select: { id: true, organizationId: true }
                }).then((senderMembership) => createAndSendNotification({
                    userId: validated.recipientId,
                    senderId: userId,
                    type: 'MESSAGE',
                    watchRoom: dmRoomId,
                    title: `Nouveau message privé`,
                    body: `${newMessage.sender.name} vous a écrit`,
                    data: {
                        dmUserId: userId,
                        orgId: senderMembership?.organizationId,
                        route: senderMembership
                            ? `/${senderMembership.organizationId}/chat/${senderMembership.id}?select=${newMessage.id}`
                            : undefined
                    },
                    metadata: {
                        senderName: newMessage.sender.name,
                        senderAvatar: newMessage.sender.avatarUrl
                    }
                })).then((notification) => {
                    if (notification) {
                        io.to(`user:${validated.recipientId}`).emit('notification:push', notification);
                    }
                }).catch(err => console.error("[WS] Error sending DM notification", err));
            }

        }
        catch (error) {
            console.error("Erreur Create DM:", error);
            if (callback) callback({ error: "Erreur d'envoi du message chiffré." });
            socket.emit("error", "Erreur d'envoi du message chiffré.");
        }

        return 0;
    });

    // Lie des fichiers déjà uploadés (cf. /api/cdn/transfers/uploads, dmMessageId)
    // à un DMMessage existant — équivalent de edit-message-files pour les
    // threads (thread.ts), sans la logique de rangement par dossier qui ne
    // s'applique pas à une conversation privée.
    socket.on("edit-dm-message-files", async ({ id, files }: { id: string, files: { id: string }[] }) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.dMMessage.findUnique({ where: { id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            // N4 : n'attacher que les fichiers dont l'appelant est réellement
            // propriétaire — sinon un fileId arbitraire permettait de faire
            // fuiter les métadonnées d'un fichier appartenant à un tiers.
            const requestedFileIds = files.map((f) => f.id);
            const ownedFiles = requestedFileIds.length > 0
                ? await prisma.storedFile.findMany({ where: { id: { in: requestedFileIds }, ownerId: userId } })
                : [];
            if (ownedFiles.length !== new Set(requestedFileIds).size) {
                return socket.emit("error", "Vous ne pouvez attacher que vos propres fichiers.");
            }

            const updatedMessage = await prisma.dMMessage.update({
                where: { id },
                data: {
                    files: {
                        set: ownedFiles.map((f) => ({ id: f.id }))
                    }
                },
                include: dmMessageInclude
            });

            const dmRoomId = `dm:${[userId, message.recipientId].sort().join('_')}`;
            io.to(dmRoomId).emit("dm:edit-message", updatedMessage);

        }
        catch (e) {
            socket.emit("error", "Erreur lors de la modification.");
            console.error("Erreur edit-dm-message-files : ", e);
        }

        return 0;

    });

    // Schéma de validation pour les invitations à un salon vocal
    const voiceInviteSchema = z.object({
      recipientId: z.string(),
      threadId: z.string()
    });

    socket.on("dm:send-voice-invite", async (payload) => {
        try {
            const validated = voiceInviteSchema.parse(payload);
            const userId = socket.data.userId;

            const thread = await prisma.thread.findUnique({
                where: { id: validated.threadId },
                select: { type: true, name: true, organizationId: true, workspaceId: true }
            });

            if (!thread || thread.type !== 'vocal') {
                return socket.emit("error", "Ce salon vocal est introuvable.");
            }

            // L'appartenance à l'organisation (vérifiée plus bas) ne suffit
            // pas : un membre quelconque pouvait envoyer une invitation vers
            // n'importe quel salon vocal privé de l'org dont il connaît
            // l'id, révélant son nom via voiceInviteThreadName (audit QW12).
            const access = await requireThreadAccess(userId, validated.threadId);
            if (!access.ok) {
                return socket.emit("error", "Ce salon vocal est introuvable.");
            }

            const realOrgId = thread.organizationId
                ?? (thread.workspaceId
                    ? (await prisma.workSpace.findUnique({ where: { id: thread.workspaceId }, select: { orgId: true } }))?.orgId
                    : undefined);

            if (!realOrgId) {
                return socket.emit("error", "Ce salon vocal est introuvable.");
            }

            const [senderMember, recipientMember] = await Promise.all([
                prisma.orgMember.findFirst({ where: { userId, organizationId: realOrgId } }),
                prisma.orgMember.findFirst({ where: { userId: validated.recipientId, organizationId: realOrgId } })
            ]);

            if (!senderMember || !recipientMember) {
                return socket.emit("error", "Ce membre n'a pas accès à cette organisation.");
            }

            const dmRoomId = `dm:${[userId, validated.recipientId].sort().join('_')}`;

            const newMessage = await prisma.dMMessage.create({
                data: {
                    recipientId: validated.recipientId,
                    senderId: userId,
                    isE2EE: false,
                    content: `🔊 Invitation à rejoindre le salon vocal « ${thread.name} »`,
                    nonce: crypto.randomUUID(),
                    type: 'voice_invite',
                    voiceInviteThreadId: validated.threadId,
                    voiceInviteOrgId: realOrgId,
                    voiceInviteSpaceId: thread.workspaceId,
                    voiceInviteThreadName: thread.name
                },
                include: dmMessageInclude
            });

            io.to(dmRoomId).emit("dm:new-message", newMessage);
            io.to(`user:${validated.recipientId}`).emit("notif:dm:new-message", newMessage);

            createAndSendNotification({
                userId: validated.recipientId,
                senderId: userId,
                type: 'MESSAGE',
                watchRoom: dmRoomId,
                title: `Invitation à un salon vocal`,
                body: `T'invite à rejoindre le salon vocal « ${thread.name} »`,
                data: {
                    dmUserId: userId,
                    orgId: realOrgId,
                    route: `/${realOrgId}/chat/${senderMember.id}?select=${newMessage.id}`
                },
                metadata: {
                    senderName: newMessage.sender.name,
                    senderAvatar: newMessage.sender.avatarUrl
                }
            }).then((notification) => {
                if (notification) {
                    io.to(`user:${validated.recipientId}`).emit('notification:push', notification);
                }
            }).catch(err => console.error("[WS] Error sending voice invite notification", err));

        }
        catch (error) {
            console.error("Erreur Create Voice Invite:", error);
            socket.emit("error", "Erreur d'envoi de l'invitation.");
        }

        return 0;
    });

    socket.on('dm:delete-message', async (messageId: string) => {

        const userId = socket.data.userId;

        try {

            const message = await prisma.dMMessage.findUnique({ where: { id: messageId } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const dmRoomId = `dm:${[userId, message.recipientId].sort().join('_')}`;

            await prisma.dMMessage.delete({ where: { id: messageId } });

            io.to(dmRoomId).emit("dm:delete-message", messageId);

        }
        catch (e) {
            socket.emit("error", "Erreur lors de la suppression.");
            console.error("Erreur dm:delete-message : ", e);
        }

        return 0;

    });

    socket.on("dm:edit-message", async (payload: {
        id: string,
        newContent: string,
        encryptedAesKey: string,
        selfEncryptedAesKey: string,
        nonce: string,
        references?: RawReference[],
        plan?: string
    }) => {

        const userId = socket.data.userId;

        try {

            if (!userDmNonceAllowed(payload?.nonce)) return socket.emit("error", "Format de message refusé.");

            const message = await prisma.dMMessage.findUnique({ where: { id: payload.id } });
            if (!message) return socket.emit("error", "Message non trouvé.");
            if (message.senderId !== userId) return socket.emit("error", "Interdit.");

            const dmRoomId = `dm:${[userId, message.recipientId].sort().join('_')}`;

            const updatedMessage = await prisma.dMMessage.update({
                where: { id: payload.id },
                data: {
                    content: payload.newContent,
                    encryptedAesKey: payload.encryptedAesKey,
                    selfEncryptedAesKey: payload.selfEncryptedAesKey,
                    nonce: payload.nonce,
                    edited: true
                },
                include: dmMessageInclude
            });

            io.to(dmRoomId).emit("dm:edit-message", updatedMessage);

            await recordDmPlanOutput(userId, payload.plan, message.recipientId, { id: payload.id });

            if (payload.references?.length) {
                const parsedRefs = referencesSidecarSchema.safeParse(payload.references);
                if (parsedRefs.success) {
                    const membership = await prisma.orgMember.findFirst({
                        where: { userId, organization: { members: { some: { userId: message.recipientId } } } },
                        select: { id: true, organizationId: true }
                    });
                    if (membership) {
                        const validatedRefs = await validateReferences(userId, { orgId: membership.organizationId }, parsedRefs.data);
                        const { added } = await replaceReferences({ dmMessageId: payload.id }, validatedRefs);
                        if (added.some(r => r.type === 'user')) {
                            notifyMentionedUsers({
                                senderId: userId,
                                scope: { orgId: membership.organizationId, dmParticipantIds: [userId, message.recipientId] },
                                references: added,
                                notify: {
                                    title: `Vous avez été mentionné`,
                                    body: `${updatedMessage.sender.name} vous a mentionné`,
                                    route: `/${membership.organizationId}/chat/${membership.id}?select=${payload.id}`,
                                    metadata: { senderName: updatedMessage.sender.name, senderAvatar: updatedMessage.sender.avatarUrl },
                                },
                            }).catch(err => console.error("[WS] Error notifying DM mentions on edit", err));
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

    socket.on("dm:typing", async ({ recipientId, isTyping }: { recipientId: string, isTyping: boolean }) => {

        const userId = socket.data.userId;
        const dmRoomId = `dm:${[userId, recipientId].sort().join('_')}`;

        socket.to(dmRoomId).emit("dm:user-typing", {
            userId: userId,
            isTyping
        });

        return 0;

    });

};
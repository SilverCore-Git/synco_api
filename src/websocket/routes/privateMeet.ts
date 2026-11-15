import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { createAndSendNotification } from "@/services/notificationService.js";
import { sharesOrgWith } from "./dm.js";
import { LRUCache } from "lru-cache";
import { sendCallEndedPush, sendIncomingCallPush } from "@/services/callPushService.js";

// Alimenté par privateMeet:call, consommé par accept/decline/cancel : sans
// cette trace, n'importe qui pouvait émettre accept/decline/cancel vers
// n'importe quel utilisateur sans qu'un appel ait jamais été passé
// (audit QW7).
const pendingCalls = new LRUCache<string, true>({ max: 10_000, ttl: 120_000 });
const pendingKey = (callerId: string, recipientId: string) => `${callerId}:${recipientId}`;
// Invitations renvoyées à la demande du destinataire (privateMeet:ready) : pas de nouveau push.
const redialing = new LRUCache<string, true>({ max: 10_000, ttl: 30_000 });

export default (io: Server, socket: Socket) => {

    socket.on('privateMeet:call', async ({ recipientId, meetSecret }: { recipientId: string, meetSecret?: unknown }) => {

        const userId = socket.data.userId;
        // Secret de session choisi par l'appelant, relayé tel quel au seul
        // destinataire : il authentifie le handshake P2P (synco_app audit
        // FC6). Base64 de 32 octets, rien d'autre.
        const secret = typeof meetSecret === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(meetSecret) ? meetSecret : undefined;

        // Only ring a user with whom the caller shares at least one
        // organization — otherwise anyone can make any other user's client
        // ring with no prior relationship (see audit M11).
        const sharedOrg = await prisma.orgMember.findFirst({
            where: { userId, organization: { members: { some: { userId: recipientId } } } },
            select: { id: true },
        });
        if (!sharedOrg) {
            socket.emit('error', "Impossible d'appeler cet utilisateur.");
            return 0;
        }

        pendingCalls.set(pendingKey(userId, recipientId), true);

        console.log(`[WS] privateMeet:call from ${userId} to ${recipientId}`);
        socket.to(`user:${recipientId}`).emit('privateMeet:incomingCall', {
            callerId: userId,
            meetSecret: secret,
        });

        // Une nouvelle composition (privateMeet:redial ci-dessous) ne refait pas sonner : le destinataire
        // vient justement de répondre à la notification.
        if (!redialing.has(pendingKey(userId, recipientId))) {
            void sendIncomingCallPush(recipientId, userId, 'meet');
        }
        redialing.delete(pendingKey(userId, recipientId));

        return 0;

    })

    // Destinataire qui vient d'ouvrir l'app depuis la notification d'invitation : l'invitation socket
    // est partie pendant que l'app était fermée. On demande à l'appelant de la renvoyer, avec son
    // secret de session, qui ne transite jamais par le push (usePrivatMeet.ts).
    socket.on('privateMeet:ready', async (payload: { callerId?: unknown }) => {
        const recipientId = socket.data.userId;
        const callerId = typeof payload?.callerId === 'string' ? payload.callerId : null;
        if (!callerId || !pendingCalls.has(pendingKey(callerId, recipientId))) return 0;
        redialing.set(pendingKey(callerId, recipientId), true);
        io.to(`user:${callerId}`).emit('privateMeet:redial', { recipientId });
        return 0;
    })

    socket.on('privateMeet:accept', async (payload: { callerId?: unknown }) => {

        const recipientId = socket.data.userId;
        const callerId = typeof payload?.callerId === 'string' ? payload.callerId : null;
        if (!callerId) return 0;
        // L'appel doit avoir réellement été initié vers ce répondant (audit QW7).
        if (!pendingCalls.has(pendingKey(callerId, recipientId))) return 0;

        socket.to(`user:${callerId}`).emit('privateMeet:accepted', {
            recipientId
        });

        return 0;

    })

    socket.on('privateMeet:decline', async (payload: { callerId?: unknown }) => {

        const recipientId = socket.data.userId;
        const callerId = typeof payload?.callerId === 'string' ? payload.callerId : null;
        if (!callerId) return 0;
        if (!pendingCalls.has(pendingKey(callerId, recipientId))) return 0;
        pendingCalls.delete(pendingKey(callerId, recipientId));

        socket.to(`user:${callerId}`).emit('privateMeet:declined', {
            recipientId
        });

        return 0;

    })

    // Émis par l'un ou l'autre côté quand une session éphémère se termine
    // AVANT d'avoir été établie (appelant qui raccroche/annule pendant que
    // ça sonne, ou celui qui a accepté qui abandonne pendant l'établissement
    // du canal) — sans ce signal, l'autre partie n'avait aucun moyen de
    // savoir que ça ne servait plus à rien d'attendre : la carte de
    // notification d'appel entrant restait affichée indéfiniment côté
    // destinataire, et l'appelant continuait de sonner dans le vide.
    socket.on('privateMeet:cancel', async (payload: { targetUserId?: unknown }) => {

        const fromUserId = socket.data.userId;
        const targetUserId = typeof payload?.targetUserId === 'string' ? payload.targetUserId : null;
        if (!targetUserId || targetUserId === fromUserId) return 0;

        // Émis par l'un ou l'autre côté (cf. commentaire ci-dessus) : la clé
        // pendingCalls ne porte que `callerId:recipientId`, donc on teste les
        // deux sens, et on exige dans tous les cas une organisation commune
        // (audit QW7 — ni l'appelant ni le répondant n'étaient vérifiés ici).
        const pending = pendingCalls.has(pendingKey(fromUserId, targetUserId)) || pendingCalls.has(pendingKey(targetUserId, fromUserId));
        if (!pending && !(await sharesOrgWith(fromUserId, targetUserId))) return 0;
        pendingCalls.delete(pendingKey(fromUserId, targetUserId));
        pendingCalls.delete(pendingKey(targetUserId, fromUserId));

        socket.to(`user:${targetUserId}`).emit('privateMeet:cancelled', {
            fromUserId
        });

        // Arrête la sonnerie d'un téléphone qui sonne app fermée (push « invitation »).
        if (pending) void sendCallEndedPush(targetUserId, fromUserId, 'meet');

        // Persiste une trace consultable sur l'accueil, au-delà du signal
        // temps réel ci-dessus qui ne fait que débloquer l'UI de l'instant —
        // même principe que MISSED_CALL (call.ts). Rien du contenu de la
        // session (aucun message/fichier n'a jamais transité par le
        // serveur) : uniquement le fait qu'une invitation a eu lieu.
        try {

            const [fromUser, membership] = await Promise.all([
                prisma.user.findUnique({ where: { id: fromUserId }, select: { name: true, avatarUrl: true } }),
                prisma.orgMember.findFirst({
                    where: { userId: fromUserId, organization: { members: { some: { userId: targetUserId } } } },
                    select: { id: true, organizationId: true }
                })
            ]);

            const notification = await createAndSendNotification({
                userId: targetUserId,
                senderId: fromUserId,
                type: 'MISSED_MEET',
                title: 'Session éphémère manquée',
                body: `${fromUser?.name || 'Quelqu\'un'} a proposé une session éphémère`,
                data: {
                    orgId: membership?.organizationId,
                    route: membership ? `/${membership.organizationId}/chat/${membership.id}` : undefined
                },
                metadata: {
                    senderName: fromUser?.name,
                    senderAvatar: fromUser?.avatarUrl
                }
            });

            io.to(`user:${targetUserId}`).emit('notification:push', notification);

        } catch (e) {
            console.error('[WS] Échec de la persistance de la notification de session manquée:', e);
        }

        return 0;

    })

};
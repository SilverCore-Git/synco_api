import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { createAndSendNotification } from "@/services/notificationService.js";

export default (io: Server, socket: Socket) => {

    // Les appels DM (useSecurePeer.ts, front) sont négociés en direct via
    // PeerJS — ce socket applicatif n'y participe pas et ne voit jamais le
    // contenu. Mais PeerJS ne relaie RIEN au correspondant quand on annule
    // AVANT qu'il ait décroché : MediaConnection.close() est purement local
    // (aucun message envoyé au pair), et son propre canal de données interne
    // n'existe même pas encore côté receveur tant qu'il n'a pas répondu — il
    // n'y a donc aucun mécanisme, ni du côté PeerJS ni du côté de notre
    // "secure-control" channel (lui aussi établi seulement après réponse),
    // pour prévenir l'autre côté. D'où ce seul et unique événement, purement
    // pour la signalisation "quelqu'un annule avant que ça décroche" — comme
    // pour privateMeet:cancel.
    socket.on('call:cancel', async (payload: { targetUserId?: unknown }) => {

        const callerUserId = socket.data.userId;
        const targetUserId = typeof payload?.targetUserId === 'string' ? payload.targetUserId : null;
        if (!targetUserId || targetUserId === callerUserId) return 0;

        // Même règle que privateMeet:call (M11) : pas de signal ni de
        // notification push/e-mail vers un utilisateur sans organisation
        // commune. `membership` servait déjà à construire le lien de la
        // notification mais n'était jamais utilisé pour en refuser l'envoi —
        // n'importe qui pouvait faire sonner « Appel manqué » avec un nom et
        // un avatar de profil arbitraires chez n'importe quel autre compte
        // (audit QW7).
        const membership = await prisma.orgMember.findFirst({
            where: { userId: callerUserId, organization: { members: { some: { userId: targetUserId } } } },
            select: { id: true, organizationId: true }
        });
        if (!membership) return 0;

        socket.to(`user:${targetUserId}`).emit('call:cancelled', {
            fromUserId: callerUserId
        });

        // Un appel jamais décroché n'a droit qu'à un signal temps réel côté
        // front (cf. dismissMissedIncomingCall dans useSecurePeer.ts) qui
        // disparaît dès qu'on n'est plus sur l'appli — sans rien de persisté,
        // impossible de le retrouver plus tard sur l'accueil. Même principe
        // que TASK_ASSIGNED (tasks.ts) : une vraie Notification en base, avec
        // push FCM/APNS.
        try {

            const caller = await prisma.user.findUnique({ where: { id: callerUserId }, select: { name: true, avatarUrl: true } });

            const notification = await createAndSendNotification({
                userId: targetUserId,
                senderId: callerUserId,
                type: 'MISSED_CALL',
                title: 'Appel manqué',
                body: `${caller?.name || 'Quelqu\'un'} a essayé de vous appeler`,
                data: {
                    orgId: membership.organizationId,
                    route: `/${membership.organizationId}/chat/${membership.id}`
                },
                metadata: {
                    senderName: caller?.name,
                    senderAvatar: caller?.avatarUrl
                }
            });

            io.to(`user:${targetUserId}`).emit('notification:push', notification);

        } catch (e) {
            console.error('[WS] Échec de la persistance de la notification d\'appel manqué:', e);
        }

        return 0;

    })

};

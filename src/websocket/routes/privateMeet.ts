import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";
import { createAndSendNotification } from "@/services/notificationService.js";

export default (io: Server, socket: Socket) => {

    socket.on('privateMeet:call', async ({ recipientId }: { recipientId: string }) => {

        const userId = socket.data.userId;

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

        console.log(`[WS] privateMeet:call from ${userId} to ${recipientId}`);
        socket.to(`user:${recipientId}`).emit('privateMeet:incomingCall', {
            callerId: userId,
        });

        return 0;

    })

    socket.on('privateMeet:accept', async ({ callerId }: { callerId: string }) => {

        socket.to(`user:${callerId}`).emit('privateMeet:accepted', {
            recipientId: socket.data.userId
        });

        return 0;

    })

    socket.on('privateMeet:decline', async ({ callerId }: { callerId: string }) => {

        socket.to(`user:${callerId}`).emit('privateMeet:declined', {
            recipientId: socket.data.userId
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
    socket.on('privateMeet:cancel', async ({ targetUserId }: { targetUserId: string }) => {

        socket.to(`user:${targetUserId}`).emit('privateMeet:cancelled', {
            fromUserId: socket.data.userId
        });

        // Persiste une trace consultable sur l'accueil, au-delà du signal
        // temps réel ci-dessus qui ne fait que débloquer l'UI de l'instant —
        // même principe que MISSED_CALL (call.ts). Rien du contenu de la
        // session (aucun message/fichier n'a jamais transité par le
        // serveur) : uniquement le fait qu'une invitation a eu lieu.
        try {

            const fromUserId = socket.data.userId;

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
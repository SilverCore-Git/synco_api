import { Server, Socket } from "socket.io";

export default (_io: Server, socket: Socket) => {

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
    socket.on('call:cancel', async ({ targetUserId }: { targetUserId: string }) => {

        socket.to(`user:${targetUserId}`).emit('call:cancelled', {
            fromUserId: socket.data.userId
        });

        return 0;

    })

};

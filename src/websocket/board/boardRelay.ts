import type { Server } from 'socket.io';
import type { BoardHub, Peer, Renewal } from './boardHub.js';

export const boardRoom = (fileId: string) => `board:${fileId}`;

/**
 * Annonce le résultat d'une revérification ou d'une rotation : les évincés sortent du salon et sont prévenus,
 * les restants reçoivent la session courante (nouvel identifiant = nouvelle clé à tirer) et la liste des pairs.
 * Jamais de diffusion au space ou à l'org : seulement aux sockets du tableau.
 */
export function applyBoardRenewals(io: Server, hub: BoardHub, renewals: Renewal[]): void {
    for (const r of renewals) {
        const room = boardRoom(r.fileId);
        for (const peer of r.evicted) {
            io.in(peer.socketId).socketsLeave(room);
            io.to(peer.socketId).emit('board:evicted', { fileId: r.fileId });
        }
        const session = hub.sessionOf(r.fileId);
        if (session) io.to(room).emit('board:session', { fileId: r.fileId, sessionId: session.sessionId, peers: session.peers });
    }
}

/** Fermeture (fichier supprimé) : tout le monde sort. */
export function applyBoardClose(io: Server, fileId: string, peers: Peer[]): void {
    const room = boardRoom(fileId);
    for (const peer of peers) {
        io.in(peer.socketId).socketsLeave(room);
        io.to(peer.socketId).emit('board:evicted', { fileId, reason: 'deleted' });
    }
}

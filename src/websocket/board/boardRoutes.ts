import type { Server, Socket } from 'socket.io';
import type { BoardHub } from './boardHub.js';
import { applyBoardRenewals, boardRoom } from './boardRelay.js';

/**
 * Tableau blanc collaboratif : relais chiffré de bout en bout (cf. board/boardHub.ts). Le serveur ne parse
 * jamais le contenu chiffré ; il ajoute à chaque message l'expéditeur authentifié du socket (`from`).
 *
 *   board:join {fileId}                          → { sessionId, canWrite, wrappedKey, peers }
 *   board:leave {fileId}
 *   board:key {fileId, sessionId, wrappedKey}    → clé gagnante (premier dépôt) ; diffusée si nouvelle
 *   board:op {…enveloppe}                        → relayé au salon (écrivains seulement)
 *   board:pointer {…enveloppe}                   → relayé au salon, volatile
 *   board:snapshot-request {fileId, sessionId}   → adressé à un écrivain présent
 *   board:snapshot {…enveloppe, to}              → relayé au seul demandeur
 *
 * Émis par le serveur : board:peer-joined, board:peer-left, board:session (renouvellement), board:evicted.
 */

// Revérification périodique de l'accès de tous les participants (rattrape un changement de droits sans
// événement : accès d'un dossier modifié, fichier déplacé…). Une par hub, démarrée au premier enregistrement.
const SWEEP_MS = 60_000;
const swept = new WeakSet<BoardHub>();

type Ack = ((response: unknown) => void) | undefined;
const reply = (ack: Ack, response: unknown) => { if (typeof ack === 'function') ack(response); };

export function registerBoardRoutes(io: Server, socket: Socket, boardHub: BoardHub): void {

    if (!swept.has(boardHub)) {
        swept.add(boardHub);
        const sweep = setInterval(() => {
            boardHub.revalidate().then((r) => applyBoardRenewals(io, boardHub, r))
                .catch((e) => console.error('[Board] revérification périodique :', e instanceof Error ? e.message : 'erreur'));
        }, SWEEP_MS);
        sweep.unref?.();
    }

    const userId: string = socket.data.userId;

    socket.on('board:join', async (payload: { fileId?: unknown }, ack: Ack) => {
        const r = await boardHub.join(socket.id, userId, payload?.fileId);
        if (!r.ok) return reply(ack, r);
        await socket.join(boardRoom(r.fileId));
        if (!r.rejoined) {
            socket.to(boardRoom(r.fileId)).emit('board:peer-joined', {
                fileId: r.fileId, sessionId: r.sessionId, peer: { userId, socketId: socket.id, canWrite: r.canWrite },
            });
        }
        reply(ack, r);
    });

    socket.on('board:leave', (payload: { fileId?: unknown }, ack: Ack) => {
        const r = boardHub.leave(socket.id, payload?.fileId);
        if (r.left && typeof payload.fileId === 'string') {
            socket.leave(boardRoom(payload.fileId));
            if (!r.closed) socket.to(boardRoom(payload.fileId)).emit('board:peer-left', { fileId: payload.fileId, peer: r.peer });
        }
        reply(ack, { ok: true });
    });

    socket.on('board:key', (payload: unknown, ack: Ack) => {
        const r = boardHub.setKey(socket.id, payload);
        if (r.ok && r.created) {
            socket.to(boardRoom(r.fileId)).emit('board:key', { fileId: r.fileId, sessionId: r.sessionId, wrappedKey: r.wrappedKey });
        }
        reply(ack, r);
    });

    socket.on('board:op', async (payload: unknown, ack: Ack) => {
        const r = await boardHub.checkOp(socket.id, payload);
        if (!r.ok) return reply(ack, r);
        socket.to(boardRoom(r.envelope.fileId)).emit('board:op', { ...r.envelope, from: r.from });
        reply(ack, { ok: true });
    });

    socket.on('board:pointer', (payload: unknown) => {
        const r = boardHub.checkPointer(socket.id, payload);
        // Un curseur perdu n'a pas d'importance : le suivant le remplace.
        if (r.ok) socket.to(boardRoom(r.envelope.fileId)).volatile.emit('board:pointer', { ...r.envelope, from: r.from });
    });

    socket.on('board:snapshot-request', (payload: unknown, ack: Ack) => {
        const r = boardHub.snapshotRequest(socket.id, payload);
        if (!r.ok) return reply(ack, r);
        io.to(r.target).emit('board:snapshot-request', { fileId: r.fileId, sessionId: r.sessionId, from: r.from });
        reply(ack, { ok: true, target: r.target });
    });

    socket.on('board:snapshot', async (payload: unknown, ack: Ack) => {
        const r = await boardHub.checkSnapshot(socket.id, payload);
        if (!r.ok) return reply(ack, r);
        io.to(r.envelope.to!).emit('board:snapshot', { ...r.envelope, from: r.from });
        reply(ack, { ok: true });
    });

    socket.on('disconnecting', () => {
        for (const { fileId, closed, peer } of boardHub.leaveAll(socket.id)) {
            if (!closed) socket.to(boardRoom(fileId)).emit('board:peer-left', { fileId, peer });
        }
    });

}

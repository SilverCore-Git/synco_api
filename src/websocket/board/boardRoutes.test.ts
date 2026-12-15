import { beforeEach, describe, expect, test } from 'bun:test';
import { BoardHub, type BoardAccess } from './boardHub.js';
import { registerBoardRoutes } from './boardRoutes.js';
import { applyBoardRenewals } from './boardRelay.js';

// Droits par utilisateur sur FILE ; le reste de l'accès (Prisma, règles de fichiers) est testé ailleurs.
const FILE = 'file-1';
const rights = new Map<string, BoardAccess>();
let n = 0;
const hub = new BoardHub({
    resolveAccess: async (userId, fileId) => (fileId === FILE ? rights.get(userId) ?? null : null),
    newSessionId: () => `session-${++n}`,
    now: () => Date.now(),
});

/** Faux serveur Socket.IO : salons, `to` (hors expéditeur), `volatile`, sockets adressables par leur id. */
class FakeIo {
    sockets = new Map<string, FakeSocket>();
    deliver(target: string, event: string, data: unknown, except?: string) {
        for (const s of this.sockets.values()) {
            if (s.id !== except && (s.id === target || s.rooms.has(target))) s.received.push({ event, data });
        }
    }
    to(target: string) { return { emit: (event: string, data: unknown) => this.deliver(target, event, data) }; }
    in(target: string) { return { socketsLeave: (room: string) => this.sockets.get(target)?.rooms.delete(room) }; }
}

class FakeSocket {
    rooms = new Set<string>();
    received: { event: string; data: any }[] = [];
    handlers = new Map<string, (...args: any[]) => unknown>();
    data: { userId: string };
    constructor(public io: FakeIo, public id: string, userId: string) {
        this.data = { userId };
        io.sockets.set(id, this);
    }
    on(event: string, handler: (...args: any[]) => unknown) { this.handlers.set(event, handler); }
    async join(room: string) { this.rooms.add(room); }
    leave(room: string) { this.rooms.delete(room); }
    to(room: string) {
        const send = (event: string, data: unknown) => this.io.deliver(room, event, data, this.id);
        return { emit: send, volatile: { emit: send } };
    }
    /** Émet un événement client et rend l'accusé de réception. */
    async send(event: string, payload: unknown): Promise<any> {
        let ack: unknown;
        await this.handlers.get(event)!(payload, (r: unknown) => { ack = r; });
        return ack;
    }
    events(name: string) { return this.received.filter((r) => r.event === name).map((r) => r.data); }
}

function connect(io: FakeIo, id: string, userId: string) {
    const s = new FakeSocket(io, id, userId);
    registerBoardRoutes(io as any, s as any, hub);
    return s;
}

const envelope = (sessionId: string, extra: Record<string, unknown> = {}) =>
    ({ fileId: FILE, sessionId, v: 1, type: 'op', cid: 'tab-0001', seq: 1, body: 'QUJD', sig: '', ...extra });

describe('relais du tableau blanc', () => {
    // Un seul hub pour le module (comme en production) : chaque test repart d'un tableau vide.
    beforeEach(() => { hub.close(FILE); rights.clear(); });

    test("opérations relayées aux autres participants avec l'expéditeur authentifié ; lecteur refusé", async () => {
        rights.set('alice', { read: true, write: true, spaceId: 's1', threadId: null });
        rights.set('bob', { read: true, write: false, spaceId: 's1', threadId: null });
        const io = new FakeIo();
        const alice = connect(io, 'sa', 'alice');
        const bob = connect(io, 'sb', 'bob');
        const outsider = connect(io, 'sx', 'mallory');

        const ja = await alice.send('board:join', { fileId: FILE });
        const jb = await bob.send('board:join', { fileId: FILE });
        expect(ja.ok && jb.ok).toBe(true);
        expect(alice.events('board:peer-joined').map((e) => e.peer.userId)).toEqual(['bob']);
        expect(await outsider.send('board:join', { fileId: FILE })).toEqual({ ok: false, error: 'not_found' });

        // L'expéditeur annoncé est celui du socket, même si le client prétend autre chose.
        expect(await alice.send('board:op', { ...envelope(ja.sessionId), from: { userId: 'bob' } })).toEqual({ ok: true });
        const relayed = bob.events('board:op');
        expect(relayed).toHaveLength(1);
        expect(relayed[0].from).toEqual({ userId: 'alice', socketId: 'sa', canWrite: true });
        expect(relayed[0].body).toBe('QUJD');
        expect(alice.events('board:op')).toHaveLength(0);
        expect(outsider.received).toHaveLength(0);

        expect(await bob.send('board:op', envelope(ja.sessionId))).toEqual({ ok: false, error: 'read_only' });
        expect(alice.events('board:op')).toHaveLength(0);
    });

    test('clé diffusée une seule fois ; état complet remis au seul demandeur', async () => {
        rights.set('alice', { read: true, write: true, spaceId: 's1', threadId: null });
        rights.set('carol', { read: true, write: false, spaceId: 's1', threadId: null });
        rights.set('dave', { read: true, write: false, spaceId: 's1', threadId: null });
        const io = new FakeIo();
        const alice = connect(io, 'ta', 'alice');
        const carol = connect(io, 'tc', 'carol');
        const dave = connect(io, 'td', 'dave');
        const ja = await alice.send('board:join', { fileId: FILE });
        await carol.send('board:join', { fileId: FILE });
        await dave.send('board:join', { fileId: FILE });

        const wrappedKey = { keyVersion: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'Q'.repeat(64) };
        expect((await alice.send('board:key', { fileId: FILE, sessionId: ja.sessionId, wrappedKey })).created).toBe(true);
        expect((await carol.send('board:key', { fileId: FILE, sessionId: ja.sessionId, wrappedKey: { ...wrappedKey, ct: 'R'.repeat(64) } })).created).toBe(false);
        expect(carol.events('board:key')).toHaveLength(1);
        expect(alice.events('board:key')).toHaveLength(0);

        expect(await carol.send('board:snapshot-request', { fileId: FILE, sessionId: ja.sessionId })).toEqual({ ok: true, target: 'ta' });
        expect(alice.events('board:snapshot-request')[0].from.userId).toBe('carol');
        await alice.send('board:snapshot', envelope(ja.sessionId, { type: 'snapshot', to: 'tc' }));
        expect(carol.events('board:snapshot')).toHaveLength(1);
        expect(dave.events('board:snapshot')).toHaveLength(0);
    });

    test('déconnexion annoncée ; retrait évince et renouvelle la session des restants', async () => {
        rights.set('alice', { read: true, write: true, spaceId: 's1', threadId: null });
        rights.set('bob', { read: true, write: true, spaceId: 's1', threadId: null });
        rights.set('erin', { read: true, write: true, spaceId: 's1', threadId: null });
        const io = new FakeIo();
        const alice = connect(io, 'ua', 'alice');
        const bob = connect(io, 'ub', 'bob');
        const erin = connect(io, 'ue', 'erin');
        const ja = await alice.send('board:join', { fileId: FILE });
        await bob.send('board:join', { fileId: FILE });
        await erin.send('board:join', { fileId: FILE });

        await erin.handlers.get('disconnecting')!();
        expect(alice.events('board:peer-left').map((e) => e.peer.userId)).toEqual(['erin']);

        rights.set('bob', { read: false, write: false, spaceId: 's1', threadId: null });
        applyBoardRenewals(io as any, hub, await hub.revalidate(['bob']));
        expect(bob.events('board:evicted')).toEqual([{ fileId: FILE }]);
        expect(bob.rooms.has(`board:${FILE}`)).toBe(false);
        const [session] = alice.events('board:session');
        expect(session.sessionId).not.toBe(ja.sessionId);
        expect(session.peers.map((p: { userId: string }) => p.userId)).toEqual(['alice']);
    });
});

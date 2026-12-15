import { describe, expect, test } from 'bun:test';
import { BOARD_LIMITS, BoardHub, parseEnvelope, type BoardAccess } from './boardHub.js';

const FILE = 'file-1';
const KEY = { keyVersion: 3, iv: 'AAAAAAAAAAAAAAAA', ct: 'Q'.repeat(64) };

/** Droits réglables par test : utilisateur → accès au fichier. */
function setup(rights: Record<string, Partial<BoardAccess> | null> = {}) {
    const access = new Map<string, BoardAccess | null>(Object.entries(rights).map(([u, a]) =>
        [u, a === null ? null : { read: true, write: false, spaceId: 'space-1', threadId: null, ...a }]));
    let clock = 1_000_000;
    let n = 0;
    const calls: string[] = [];
    const hub = new BoardHub({
        resolveAccess: async (userId, fileId) => { calls.push(`${userId}:${fileId}`); return fileId === FILE ? access.get(userId) ?? null : null; },
        newSessionId: () => `session-${++n}`,
        now: () => clock,
    });
    return { hub, access, calls, tick: (ms: number) => { clock += ms; } };
}

const op = (sessionId: string, seq: number, extra: Record<string, unknown> = {}) =>
    ({ fileId: FILE, sessionId, v: 1, type: 'op', cid: 'tab-0001', seq, body: 'AAAA', sig: '', ...extra });

describe('entrée dans un tableau', () => {
    test('lecteur et écrivain entrent, même session, pairs annoncés', async () => {
        const { hub } = setup({ alice: { write: true }, bob: {} });
        const a = await hub.join('sa', 'alice', FILE);
        const b = await hub.join('sb', 'bob', FILE);
        expect(a.ok && b.ok).toBe(true);
        if (!a.ok || !b.ok) return;
        expect(a.canWrite).toBe(true);
        expect(b.canWrite).toBe(false);
        expect(b.sessionId).toBe(a.sessionId);
        expect(b.peers).toEqual([{ userId: 'alice', socketId: 'sa', canWrite: true }]);
    });

    test('refus sans droit de lecture, fichier hors périmètre ou identifiant invalide', async () => {
        const { hub } = setup({ eve: { read: false }, dm: null });
        expect(await hub.join('se', 'eve', FILE)).toEqual({ ok: false, error: 'forbidden' });
        expect(await hub.join('sd', 'dm', FILE)).toEqual({ ok: false, error: 'not_found' });
        expect(await hub.join('sx', 'eve', '../etc')).toEqual({ ok: false, error: 'invalid' });
        expect(hub.sessionCount).toBe(0);
    });

    test('nombre de tableaux par socket borné', async () => {
        const { hub } = setup();
        const many = new BoardHub({
            resolveAccess: async () => ({ read: true, write: true, spaceId: 's', threadId: null }),
            newSessionId: () => Math.random().toString(36).slice(2), now: () => 0,
        });
        for (let i = 0; i < BOARD_LIMITS.maxBoardsPerSocket; i++) expect((await many.join('s1', 'u', `f${i}`)).ok).toBe(true);
        expect(await many.join('s1', 'u', 'fmax')).toEqual({ ok: false, error: 'full' });
        expect(hub.sessionCount).toBe(0);
    });
});

describe('clé de session emballée', () => {
    test('le premier dépôt gagne, les suivants reçoivent la clé gagnante', async () => {
        const { hub } = setup({ alice: { write: true }, bob: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        await hub.join('sb', 'bob', FILE);
        if (!a.ok) throw new Error();
        const first = hub.setKey('sa', { fileId: FILE, sessionId: a.sessionId, wrappedKey: KEY });
        const second = hub.setKey('sb', { fileId: FILE, sessionId: a.sessionId, wrappedKey: { ...KEY, ct: 'R'.repeat(64) } });
        expect(first.ok && first.created).toBe(true);
        expect(second.ok && !second.created && second.wrappedKey.ct === KEY.ct).toBe(true);
        const c = await hub.join('sc', 'alice', FILE);
        expect(c.ok && c.wrappedKey?.ct).toBe(KEY.ct);
    });

    test('clé mal formée ou session périmée refusée', async () => {
        const { hub } = setup({ alice: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        if (!a.ok) throw new Error();
        expect(hub.setKey('sa', { fileId: FILE, sessionId: a.sessionId, wrappedKey: { ...KEY, iv: 'pas du base64 !' } })).toEqual({ ok: false, error: 'invalid' });
        expect(hub.setKey('sa', { fileId: FILE, sessionId: 'autre', wrappedKey: KEY })).toEqual({ ok: false, error: 'stale_session' });
        expect(hub.setKey('inconnu', { fileId: FILE, sessionId: a.sessionId, wrappedKey: KEY })).toEqual({ ok: false, error: 'not_joined' });
    });

    test('effacée quand le salon se vide : une nouvelle session repart sans clé', async () => {
        const { hub } = setup({ alice: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        if (!a.ok) throw new Error();
        hub.setKey('sa', { fileId: FILE, sessionId: a.sessionId, wrappedKey: KEY });
        expect(hub.leave('sa', FILE)).toMatchObject({ left: true, closed: true });
        expect(hub.sessionOf(FILE)).toBeNull();
        const again = await hub.join('sa', 'alice', FILE);
        expect(again.ok && again.wrappedKey === null && again.sessionId !== a.sessionId).toBe(true);
    });
});

describe('opérations', () => {
    test("un lecteur reçoit mais ses opérations sont refusées", async () => {
        const { hub } = setup({ alice: { write: true }, bob: {} });
        const a = await hub.join('sa', 'alice', FILE);
        await hub.join('sb', 'bob', FILE);
        if (!a.ok) throw new Error();
        expect(await hub.checkOp('sb', op(a.sessionId, 1))).toEqual({ ok: false, error: 'read_only' });
        const ok = await hub.checkOp('sa', op(a.sessionId, 1));
        expect(ok.ok && ok.from).toEqual({ userId: 'alice', socketId: 'sa', canWrite: true });
    });

    test("droit d'écrire revérifié après le délai : un écrivain rétrogradé est refusé", async () => {
        const { hub, access, tick } = setup({ alice: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        if (!a.ok) throw new Error();
        expect((await hub.checkOp('sa', op(a.sessionId, 1))).ok).toBe(true);
        access.set('alice', { read: true, write: false, spaceId: 'space-1', threadId: null });
        tick(BOARD_LIMITS.writeCheckTtlMs + 1);
        expect(await hub.checkOp('sa', op(a.sessionId, 2))).toEqual({ ok: false, error: 'read_only' });
    });

    test('enveloppe invalide, trop grosse, ou type non admis', async () => {
        const { hub } = setup({ alice: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        if (!a.ok) throw new Error();
        expect(await hub.checkOp('sa', op(a.sessionId, 1, { body: 'x'.repeat(BOARD_LIMITS.maxBodyChars + 4) }))).toEqual({ ok: false, error: 'too_large' });
        expect(await hub.checkOp('sa', op(a.sessionId, -1))).toEqual({ ok: false, error: 'invalid' });
        expect(await hub.checkOp('sa', op(a.sessionId, 1, { type: 'snapshot' }))).toEqual({ ok: false, error: 'invalid' });
        expect(await hub.checkOp('sa', op(a.sessionId, 1, { body: '<script>' }))).toEqual({ ok: false, error: 'invalid' });
        expect(await hub.checkOp('sa', { ...op(a.sessionId, 1), sessionId: 'vieille' })).toEqual({ ok: false, error: 'stale_session' });
    });

    test('débit limité par socket, puis rétabli avec le temps', async () => {
        const { hub, tick } = setup({ alice: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        if (!a.ok) throw new Error();
        let accepted = 0;
        for (let i = 0; i < BOARD_LIMITS.ops.burst + 10; i++) if ((await hub.checkOp('sa', op(a.sessionId, i))).ok) accepted++;
        expect(accepted).toBe(BOARD_LIMITS.ops.burst);
        expect(await hub.checkOp('sa', op(a.sessionId, 999))).toEqual({ ok: false, error: 'rate_limited' });
        tick(1000);
        expect((await hub.checkOp('sa', op(a.sessionId, 1000))).ok).toBe(true);
    });

    test('curseurs : lecteurs admis, débit borné', async () => {
        const { hub } = setup({ bob: {} });
        const b = await hub.join('sb', 'bob', FILE);
        if (!b.ok) throw new Error();
        const pointer = { fileId: FILE, sessionId: b.sessionId, v: 1, type: 'pointer', cid: 'tab-0002', seq: 1, body: 'AAAA' };
        let accepted = 0;
        for (let i = 0; i < BOARD_LIMITS.pointers.burst + 5; i++) if (hub.checkPointer('sb', pointer).ok) accepted++;
        expect(accepted).toBe(BOARD_LIMITS.pointers.burst);
    });

    test("instance cliente obligatoire ; seq d'un curseur facultatif mais relayé s'il est fourni", () => {
        expect(parseEnvelope({ ...op('s', 1), cid: undefined }, 'op')).toBeNull();
        expect(parseEnvelope({ ...op('s', 1), cid: 'x' }, 'op')).toBeNull();
        const base = { fileId: FILE, sessionId: 's', v: 1, type: 'pointer', cid: 'tab-0003', body: 'AAAA' };
        expect(parseEnvelope(base, 'pointer')?.seq).toBeUndefined();
        expect(parseEnvelope({ ...base, seq: 7 }, 'pointer')?.seq).toBe(7);
        expect(parseEnvelope({ ...base, seq: -1 }, 'pointer')).toBeNull();
    });

    test('une future v2 signée passe le relais sans être lue', () => {
        const env = parseEnvelope({ ...op('s', 1), v: 2, sig: 'A'.repeat(4412) }, 'op');
        expect(env?.v).toBe(2);
        expect(parseEnvelope({ ...op('s', 1), sig: 'A'.repeat(BOARD_LIMITS.maxSigChars + 4) }, 'op')).toBeNull();
    });
});

describe('état complet (snapshot)', () => {
    test("adressé à un écrivain, renvoyé au seul demandeur", async () => {
        const { hub } = setup({ alice: { write: true }, bob: {}, carol: {} });
        const a = await hub.join('sa', 'alice', FILE);
        await hub.join('sb', 'bob', FILE);
        await hub.join('sc', 'carol', FILE);
        if (!a.ok) throw new Error();
        const req = hub.snapshotRequest('sc', { fileId: FILE, sessionId: a.sessionId });
        expect(req.ok && req.target).toBe('sa');
        // Un lecteur ne peut pas fabriquer d'état complet, ni l'adresser hors du tableau.
        expect(await hub.checkSnapshot('sb', { ...op(a.sessionId, 1, { type: 'snapshot', to: 'sc' }) })).toEqual({ ok: false, error: 'read_only' });
        expect(await hub.checkSnapshot('sa', { ...op(a.sessionId, 1, { type: 'snapshot', to: 'ailleurs' }) })).toEqual({ ok: false, error: 'not_joined' });
        const snap = await hub.checkSnapshot('sa', { ...op(a.sessionId, 1, { type: 'snapshot', to: 'sc' }) });
        expect(snap.ok && snap.envelope.to).toBe('sc');
    });

    test('pas d’écrivain présent : no_peer (le client garde le fichier enregistré)', async () => {
        const { hub } = setup({ bob: {}, carol: {} });
        const b = await hub.join('sb', 'bob', FILE);
        await hub.join('sc', 'carol', FILE);
        if (!b.ok) throw new Error();
        expect(hub.snapshotRequest('sc', { fileId: FILE, sessionId: b.sessionId })).toEqual({ ok: false, error: 'no_peer' });
    });
});

describe('perte d’accès et rotation', () => {
    test("un membre retiré est évincé et la session renouvelée, sans clé", async () => {
        const { hub, access } = setup({ alice: { write: true }, bob: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        await hub.join('sb', 'bob', FILE);
        if (!a.ok) throw new Error();
        hub.setKey('sa', { fileId: FILE, sessionId: a.sessionId, wrappedKey: KEY });
        access.set('bob', { read: false, write: false, spaceId: 'space-1', threadId: null });
        const [renewal] = await hub.revalidate(['bob']);
        expect(renewal?.evicted.map((p) => p.userId)).toEqual(['bob']);
        expect(renewal?.sessionId).not.toBe(a.sessionId);
        const s = hub.sessionOf(FILE)!;
        expect(s.wrappedKey).toBeNull();
        expect(s.peers.map((p) => p.userId)).toEqual(['alice']);
        // Les messages de l'ancienne session sont refusés.
        expect(await hub.checkOp('sa', op(a.sessionId, 5))).toEqual({ ok: false, error: 'stale_session' });
        expect(await hub.checkOp('sb', op(renewal!.sessionId, 1))).toEqual({ ok: false, error: 'not_joined' });
    });

    test('rétrogradé en lecteur : reste, sans renouvellement', async () => {
        const { hub, access } = setup({ alice: { write: true }, bob: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        await hub.join('sb', 'bob', FILE);
        if (!a.ok) throw new Error();
        access.set('bob', { read: true, write: false, spaceId: 'space-1', threadId: null });
        const [renewal] = await hub.revalidate(['bob']);
        expect(renewal?.sessionId).toBe(a.sessionId);
        expect(renewal?.changedWriters).toEqual([{ userId: 'bob', socketId: 'sb', canWrite: false }]);
    });

    test("rotation de la clé du space : nouvelle session pour ses tableaux seulement", async () => {
        const { hub } = setup({ alice: { write: true } });
        const a = await hub.join('sa', 'alice', FILE);
        if (!a.ok) throw new Error();
        hub.setKey('sa', { fileId: FILE, sessionId: a.sessionId, wrappedKey: KEY });
        expect(hub.renewForContainer('space', 'autre-space')).toEqual([]);
        expect(hub.renewForContainer('thread', 'space-1')).toEqual([]);
        const [renewal] = hub.renewForContainer('space', 'space-1');
        expect(renewal?.sessionId).not.toBe(a.sessionId);
        expect(hub.sessionOf(FILE)?.wrappedKey).toBeNull();
    });

    test('déconnexion et suppression du fichier ferment tout', async () => {
        const { hub } = setup({ alice: { write: true }, bob: {} });
        await hub.join('sa', 'alice', FILE);
        await hub.join('sb', 'bob', FILE);
        expect(hub.leaveAll('sa').map((r) => r.closed)).toEqual([false]);
        expect(hub.close(FILE).map((p) => p.userId)).toEqual(['bob']);
        expect(hub.sessionCount).toBe(0);
    });
});

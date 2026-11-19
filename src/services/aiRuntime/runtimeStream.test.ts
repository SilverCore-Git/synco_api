import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, randomBytes, type KeyObject } from 'crypto';
import { createServer, type Server } from 'http';
import { connect } from 'net';
import { createRuntimeChannelAuth } from './runtimeAuth.js';
import { signRuntimeRequest } from './runtimeRequestSigning.js';
import { MemoryRuntimeStore } from './runtimeStore.memory.js';
import { createRuntimeStreamHub, RUNTIME_STREAM_PATH, type RuntimeStreamHub } from './runtimeStream.js';
import type { RuntimeChangedPayload } from './runtimeEvents.js';

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const seedKey = (b: number): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, b)]), format: 'der', type: 'pkcs8' });
const KEY = seedKey(0x11);
const RT = '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
const ORG = 'org-1';

const store = new MemoryRuntimeStore();
store.addRuntime({ id: RT, orgId: ORG, sigPublicKey: createPublicKey(KEY).export({ format: 'jwk' }).x as string });
store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: {} });
const changes: RuntimeChangedPayload[] = [];
let hub: RuntimeStreamHub;
let server: Server;
let wsBase: string;
let port = 0;

beforeAll(async () => {
    const auth = createRuntimeChannelAuth({ store, isEnabled: () => true });
    hub = createRuntimeStreamHub({
        auth, store, isEnabled: () => true, events: { runtimeChanged: (p) => changes.push(p) },
        pingIntervalMs: 100, pongTimeoutMs: 350, presenceMinIntervalMs: 30_000, upgradeFailuresPerMinute: 1000,
    });
    server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
    hub.attach(server);
    await new Promise<void>((resolve) => server.listen(0, () => resolve()));
    const a = server.address();
    port = typeof a === 'object' && a ? a.port : 0;
    wsBase = `ws://127.0.0.1:${port}`;
});

afterAll(async () => {
    hub.close();
    server.closeAllConnections();
    server.close();
});

function signedHeaders(path = RUNTIME_STREAM_PATH, key = KEY): Record<string, string> {
    const fields = { method: 'GET', path, timestamp: String(Math.floor(Date.now() / 1000)), nonce: randomBytes(16).toString('base64url'), runtimeId: RT, authId: undefined, body: Buffer.alloc(0) };
    return { 'x-synco-runtime': RT, 'x-synco-timestamp': fields.timestamp, 'x-synco-nonce': fields.nonce, 'x-synco-signature': signRuntimeRequest(fields, key) };
}

interface Opened { ws: WebSocket; frames: Array<Record<string, unknown>>; closed: Promise<{ code: number; reason: string }> }

/** Client WebSocket natif (Bun remplace le paquet `ws` côté client) ; en-têtes signés à l'ouverture. */
function open(headers: Record<string, string>, path = RUNTIME_STREAM_PATH): Promise<Opened> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsBase}${path}`, { headers } as unknown as string[]);
        const frames: Array<Record<string, unknown>> = [];
        let opened = false;
        const closed = new Promise<{ code: number; reason: string }>((r) => {
            ws.addEventListener('close', (e) => {
                if (!opened) reject(new Error('refusé'));
                r({ code: e.code, reason: e.reason });
            });
        });
        ws.addEventListener('message', (e) => frames.push(JSON.parse(String(e.data)) as Record<string, unknown>));
        ws.addEventListener('open', () => { opened = true; resolve({ ws, frames, closed }); });
    });
}

/** Mise à niveau brute (net) : renvoie la réponse HTTP de refus (statut + corps). */
function rawUpgrade(headers: Record<string, string>, path = RUNTIME_STREAM_PATH): Promise<string> {
    return new Promise((resolve) => {
        const sock = connect(port, '127.0.0.1', () => {
            const lines = [`GET ${path} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
                'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
            sock.write(`${lines.join('\r\n')}\r\n\r\n`);
        });
        let out = '';
        sock.on('data', (d) => { out += d.toString(); });
        sock.on('close', () => resolve(out));
        sock.on('error', () => resolve(out));
    });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('flux de notifications (04 §6)', () => {
    test('sans signature → fermé 4401 rt_sig_missing, aucune trame', async () => {
        const c = await open({});
        expect(await c.closed).toEqual({ code: 4401, reason: 'rt_sig_missing' });
        expect(c.frames).toEqual([]);
    });

    test('signé par une autre clé → 4401 rt_sig_invalid ; rejeu → 4401 rt_replay (la connexion légitime reste)', async () => {
        expect(await (await open(signedHeaders(RUNTIME_STREAM_PATH, seedKey(0x12)))).closed).toEqual({ code: 4401, reason: 'rt_sig_invalid' });
        const h = signedHeaders();
        const first = await open(h);
        expect(await (await open(h)).closed).toEqual({ code: 4401, reason: 'rt_replay' });
        expect(hub.isOnline(RT)).toBe(true);
        first.ws.close();
        await first.closed;
    });

    test('connexion signée : hello, présence, notifyRuntime, presence, pong', async () => {
        const c = await open(signedHeaders());
        await wait(30);
        expect(c.frames[0]).toMatchObject({ v: 1, type: 'hello', orgId: ORG });
        expect(hub.isOnline(RT)).toBe(true);
        expect(changes[changes.length - 1]).toEqual({ orgId: ORG, runtimeId: RT, change: 'presence', online: true });
        expect(hub.notify(RT, { type: 'conversation.wake', sessionId: 's1', authId: 'a1', reason: 'inbox' })).toBe(true);
        c.ws.send(JSON.stringify({ v: 1, type: 'presence', workers: 3 }));
        await wait(30);
        expect(c.frames.some(f => f.type === 'conversation.wake' && f.v === 1)).toBe(true);
        expect(hub.presence(RT)).toMatchObject({ online: true, workers: 3 });
        c.ws.close();
        await c.closed;
        await wait(20);
        expect(hub.isOnline(RT)).toBe(false);
        expect(changes[changes.length - 1]).toEqual({ orgId: ORG, runtimeId: RT, change: 'presence', online: false });
        expect(hub.notify(RT, { type: 'ping' })).toBe(false);
    });

    test('une nouvelle connexion ferme la précédente (4409) sans passer hors ligne', async () => {
        const a = await open(signedHeaders());
        const before = changes.length;
        const b = await open(signedHeaders());
        expect((await a.closed).code).toBe(4409);
        await wait(20);
        expect(hub.isOnline(RT)).toBe(true);
        expect(changes.slice(before).some(c => !c.online)).toBe(false);
        b.ws.close();
        await b.closed;
    });

    test('ping périodique ; sans pong la connexion est fermée (4408)', async () => {
        const c = await open(signedHeaders());
        expect((await c.closed).code).toBe(4408);
        expect(c.frames.filter(f => f.type === 'ping').length).toBeGreaterThan(0);
    });

    test('répondre aux ping garde la connexion ouverte', async () => {
        const c = await open(signedHeaders());
        c.ws.addEventListener('message', (e) => { if (JSON.parse(String(e.data)).type === 'ping') c.ws.send('{"v":1,"type":"pong"}'); });
        await wait(600);
        expect(hub.isOnline(RT)).toBe(true);
        c.ws.close();
        await c.closed;
    });

    test('trame inconnue → fermeture 1008', async () => {
        const c = await open(signedHeaders());
        c.ws.send(JSON.stringify({ v: 1, type: 'conversation.wake' }));
        expect((await c.closed).code).toBe(1008);
    });

    test('runtime désappairé pendant la connexion → fermeture 4401 au ping suivant', async () => {
        const c = await open(signedHeaders());
        c.ws.addEventListener('message', (e) => { if (JSON.parse(String(e.data)).type === 'ping') c.ws.send('{"v":1,"type":"pong"}'); });
        store.runtimes.get(RT)!.status = 'revoked';
        expect((await c.closed).code).toBe(4401);
        store.runtimes.get(RT)!.status = 'active';
    });

    test('module IA coupé ou org bannie pendant la connexion → fermeture 4403 (relecture M4)', async () => {
        for (const state of [{ aiEnabled: false, banned: false, aiConfig: {} }, { aiEnabled: true, banned: true, aiConfig: {} }]) {
            const c = await open(signedHeaders());
            c.ws.addEventListener('message', (e) => { if (JSON.parse(String(e.data)).type === 'ping') c.ws.send('{"v":1,"type":"pong"}'); });
            store.orgs.set(ORG, state);
            expect(await c.closed).toEqual({ code: 4403, reason: 'ai_disabled' });
            store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: {} });
        }
    });

    test('autre chemin de mise à niveau → fermé sans mise à niveau', async () => {
        const raw = await rawUpgrade(signedHeaders('/api/autre'), '/api/autre');
        expect(raw.includes('101 Switching')).toBe(false); // fermé sans mise à niveau
        expect(hub.isOnline(RT)).toBe(false);
    });
});

describe('limiteur d\'échecs derrière le proxy (relecture I2)', () => {
    test('des mises à niveau mal signées d\'un client ne bloquent pas un autre runtime derrière le même proxy', async () => {
        const auth = createRuntimeChannelAuth({ store, isEnabled: () => true });
        const proxied = createRuntimeStreamHub({
            auth, store, isEnabled: () => true, events: { runtimeChanged: () => undefined },
            pingIntervalMs: 10_000, pongTimeoutMs: 60_000, presenceMinIntervalMs: 30_000, upgradeFailuresPerMinute: 2, trustProxyHops: 1,
        });
        const srv = createServer();
        proxied.attach(srv);
        await new Promise<void>((resolve) => srv.listen(0, () => resolve()));
        const a = srv.address();
        const url = `ws://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}${RUNTIME_STREAM_PATH}`;
        const connect = (headers: Record<string, string>) => new Promise<{ code: number; reason: string; opened: boolean }>((resolve) => {
            const ws = new WebSocket(url, { headers } as unknown as string[]);
            let opened = false;
            const frames: string[] = [];
            ws.addEventListener('message', (e) => {
                frames.push(String(e.data));
                if (frames.length === 1) ws.close(1000, 'fin');
            });
            ws.addEventListener('open', () => { opened = true; });
            ws.addEventListener('close', (e) => resolve({ code: e.code, reason: e.reason, opened: opened && frames.length > 0 }));
        });
        const attacker = { 'x-forwarded-for': '203.0.113.9' };
        const codes: string[] = [];
        for (let i = 0; i < 3; i++) codes.push((await connect(attacker)).reason);
        expect(codes).toEqual(['rt_sig_missing', 'rt_sig_missing', 'rt_rate_limited']);
        const legit = await connect({ ...signedHeaders(), 'x-forwarded-for': '198.51.100.7' });
        expect(legit.opened).toBe(true);
        proxied.close();
        srv.closeAllConnections();
        srv.close();
    });
});

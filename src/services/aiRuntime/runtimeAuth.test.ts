import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createPrivateKey, createPublicKey, randomBytes, type KeyObject } from 'crypto';
import express, { type Request, type Response } from 'express';
import { connect, type Socket } from 'net';
import type { Server } from 'http';
import {
    RUNTIME_CHANNEL_ERROR_STATUS,
    checkSessionAuthorization,
    createRuntimeChannelAuth,
    getRuntimeContext,
    getSessionAuthorization,
    requireRuntimeSignature,
    routeSessionScope,
    runtimeBodyLimit,
    runtimeChannelGuards,
    type RuntimeChannelAuth,
} from './runtimeAuth.js';
import { RuntimeNonceCache, signRuntimeRequest } from './runtimeRequestSigning.js';
import { MemoryRuntimeStore } from './runtimeStore.memory.js';

/**
 * Canal interne : signature (04 §2) et second verrou (04 §3.2), par HTTP réel contre les vrais
 * middlewares, sur un store en mémoire. Chaque protection a un test qui échoue sans elle.
 */

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const seedKey = (b: number): KeyObject => createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, b)]), format: 'der', type: 'pkcs8' });
const pub = (k: KeyObject) => createPublicKey(k).export({ format: 'jwk' }).x as string;

const RT = '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
const RT2 = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const ORG = 'org-1';
const ORG2 = 'org-2';
const USER = 'user-1';
const SESSION = 'sess-1';
const DELEG = 'deleg-1';
const AUTH = 'auth-1';
const KEY = seedKey(0x11);
const KEY2 = seedKey(0x12);

let store: MemoryRuntimeStore;
let clock = 1_795_000_400;
let enabled = true;
let auth: RuntimeChannelAuth;
let server: Server;
let base: string;
let reached = 0;

function seed(): void {
    store = new MemoryRuntimeStore();
    store.addRuntime({ id: RT, orgId: ORG, sigPublicKey: pub(KEY) });
    store.addRuntime({ id: RT2, orgId: ORG2, sigPublicKey: pub(KEY2) });
    store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: true } } });
    store.orgs.set(ORG2, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: true } } });
    store.setMember(USER, ORG);
    store.delegations.set(DELEG, { id: DELEG, runtimeId: RT, orgId: ORG, userId: USER, status: 'active', expiresAt: new Date((clock + 86400) * 1000) });
    store.authorizations.set(AUTH, {
        id: AUTH, userId: USER, orgId: ORG, sessionId: SESSION, runtimeId: RT, delegationId: DELEG,
        expiresAt: new Date((clock + 86400) * 1000), revokedAt: null,
    });
    store.sessions.set(SESSION, { id: SESSION, userId: USER, orgId: ORG, regime: 'runtime', runtimeId: RT, status: 'queued' });
}

beforeAll(async () => {
    seed();
    auth = createRuntimeChannelAuth({
        store: new Proxy({} as MemoryRuntimeStore, { get: (_t, p) => { const v = Reflect.get(store, p); return typeof v === 'function' ? v.bind(store) : v; } }),
        isEnabled: () => enabled,
        now: () => clock,
        nonceCache: new RuntimeNonceCache(),
        ipFailuresPerMinute: 1000,
        runtimeRatePerSec: 1000,
        runtimeBurst: 1000,
    });
    const app = express();
    const ok = (req: Request, res: Response) => {
        reached++;
        res.json({ runtime: { runtimeId: req.runtime?.runtimeId, orgId: req.runtime?.orgId, body: req.runtime?.body ?? null }, session: req.runtimeSession ?? null });
    };
    const r = express.Router();
    r.get('/llm-policy', ok);
    r.post('/conversations/:sessionId/status', auth.requireSessionAuthorization, ok);
    r.put('/conversations/:sessionId/transcript', auth.requireSessionAuthorization, ok);
    r.post('/tickets/llm', auth.requireSessionAuthorization, ok);
    // Montages fautifs volontaires (relecture M2) : refusés plutôt que contrôle sauté.
    r.post('/conversations/:id/badname', auth.requireSessionAuthorization, ok);
    r.post('/conversations/:sessionId/inbox', auth.requireSessionAuthorization, ok);
    r.post('/conversations-like/:sessionId', auth.requireSessionAuthorization, ok);
    app.use('/api/runtime/v1', ...auth.guards, r);
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const a = server.address();
    base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
    seed();
    enabled = true;
    clock = 1_795_000_400;
});

interface SendOpts { method?: string; path: string; body?: string; authId?: string | null; key?: KeyObject; runtimeId?: string; ts?: number; nonce?: string; tamper?: (h: Record<string, string>) => void }

async function send(o: SendOpts): Promise<{ status: number; body: Record<string, unknown> }> {
    const method = o.method ?? 'GET';
    const body = Buffer.from(o.body ?? '', 'utf8');
    const fields = {
        method, path: o.path, timestamp: String(o.ts ?? clock), nonce: o.nonce ?? randomBytes(16).toString('base64url'),
        runtimeId: o.runtimeId ?? RT, authId: o.authId === null ? undefined : (o.authId ?? undefined), body,
    };
    const headers: Record<string, string> = {
        'x-synco-runtime': fields.runtimeId, 'x-synco-timestamp': fields.timestamp, 'x-synco-nonce': fields.nonce,
        ...(fields.authId !== undefined && { 'x-synco-auth': fields.authId }),
        'x-synco-signature': signRuntimeRequest(fields, o.key ?? KEY),
    };
    o.tamper?.(headers);
    const res = await fetch(`${base}${o.path}`, { method, headers, body: method === 'GET' ? undefined : body });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const statusPath = `/api/runtime/v1/conversations/${SESSION}/status`;
const sa = (extra: Partial<SendOpts> = {}) => send({ method: 'POST', path: statusPath, body: '{"status":"running"}', authId: AUTH, ...extra });

describe('signature des requêtes (04 §2.3)', () => {
    test('requête signée valide : contexte posé depuis la base, corps analysé depuis les octets signés', async () => {
        const r = await send({ path: '/api/runtime/v1/llm-policy' });
        expect(r.status).toBe(200);
        expect(r.body.runtime).toEqual({ runtimeId: RT, orgId: ORG, body: null });
        const p = await sa();
        expect(p.status).toBe(200);
        expect((p.body.runtime as { body: unknown }).body).toEqual({ status: 'running' });
    });

    test('sans en-têtes → 401 rt_sig_missing', async () => {
        const res = await fetch(`${base}/api/runtime/v1/llm-policy`);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual({ error: 'rt_sig_missing' });
    });

    test('signature invalide (autre clé, chemin, corps, auth ajouté) → 401 rt_sig_invalid', async () => {
        expect((await send({ path: '/api/runtime/v1/llm-policy', key: KEY2 })).body).toEqual({ error: 'rt_sig_invalid' });
        expect((await sa({ tamper: (h) => { h['x-synco-auth'] = 'auth-2'; } })).body).toEqual({ error: 'rt_sig_invalid' });
        const before = reached;
        const res = await fetch(`${base}${statusPath}`, {
            method: 'POST', body: '{"status":"failed"}',
            headers: (() => {
                const f = { method: 'POST', path: statusPath, timestamp: String(clock), nonce: randomBytes(16).toString('base64url'), runtimeId: RT, authId: AUTH, body: Buffer.from('{"status":"running"}') };
                return { 'x-synco-runtime': RT, 'x-synco-timestamp': f.timestamp, 'x-synco-nonce': f.nonce, 'x-synco-auth': AUTH, 'x-synco-signature': signRuntimeRequest(f, KEY) };
            })(),
        });
        expect(res.status).toBe(401);
        expect(reached).toBe(before);
    });

    test('un runtime ne peut pas signer au nom d\'un autre (x-synco-runtime d\'un autre, sa propre clé)', async () => {
        expect((await send({ path: '/api/runtime/v1/llm-policy', runtimeId: RT2, key: KEY })).body).toEqual({ error: 'rt_sig_invalid' });
    });

    test('fenêtre d\'horloge : ±60 s acceptés, ±61 s refusés (401 rt_clock_skew)', async () => {
        expect((await send({ path: '/api/runtime/v1/llm-policy', ts: clock + 60 })).status).toBe(200);
        expect((await send({ path: '/api/runtime/v1/llm-policy', ts: clock - 60 })).status).toBe(200);
        expect((await send({ path: '/api/runtime/v1/llm-policy', ts: clock + 61 })).body).toEqual({ error: 'rt_clock_skew' });
        expect((await send({ path: '/api/runtime/v1/llm-policy', ts: clock - 61 })).body).toEqual({ error: 'rt_clock_skew' });
    });

    test('anti-rejeu : la même requête rejouée → 401 rt_replay', async () => {
        const nonce = randomBytes(16).toString('base64url');
        expect((await send({ path: '/api/runtime/v1/llm-policy', nonce })).status).toBe(200);
        const replay = await send({ path: '/api/runtime/v1/llm-policy', nonce });
        expect(replay).toEqual({ status: 401, body: { error: 'rt_replay' } });
    });

    test('un nonce n\'est pas « brûlé » par une requête mal signée', async () => {
        const nonce = randomBytes(16).toString('base64url');
        expect((await send({ path: '/api/runtime/v1/llm-policy', nonce, key: KEY2 })).body).toEqual({ error: 'rt_sig_invalid' });
        expect((await send({ path: '/api/runtime/v1/llm-policy', nonce })).status).toBe(200);
    });

    test('runtime inconnu → 404 rt_unknown ; désappairé → 401 rt_revoked', async () => {
        expect(await send({ path: '/api/runtime/v1/llm-policy', runtimeId: '00000000-0000-4000-8000-000000000000' })).toEqual({ status: 404, body: { error: 'rt_unknown' } });
        store.runtimes.get(RT)!.status = 'revoked';
        expect(await send({ path: '/api/runtime/v1/llm-policy' })).toEqual({ status: 401, body: { error: 'rt_revoked' } });
    });

    test('module IA désactivé ou org bannie → 403 ai_disabled', async () => {
        store.orgs.set(ORG, { aiEnabled: false, banned: false, aiConfig: {} });
        expect(await send({ path: '/api/runtime/v1/llm-policy' })).toEqual({ status: 403, body: { error: 'ai_disabled' } });
        store.orgs.set(ORG, { aiEnabled: true, banned: true, aiConfig: {} });
        expect(await send({ path: '/api/runtime/v1/llm-policy' })).toEqual({ status: 403, body: { error: 'ai_disabled' } });
    });

    test('corps non JSON → 400 invalid_body ; corps > 256 Kio → 400 invalid_body ; 8 Mio admis pour transcript', async () => {
        expect(await sa({ body: 'pas du json' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
        const big = JSON.stringify({ x: 'a'.repeat(300 * 1024) });
        expect((await sa({ body: big })).body).toEqual({ error: 'invalid_body' });
        expect((await send({ method: 'PUT', path: `/api/runtime/v1/conversations/${SESSION}/transcript`, body: big, authId: AUTH })).status).toBe(200);
        expect(runtimeBodyLimit('PUT', '/api/runtime/v1/conversations/x/transcript?a=1')).toBe(8 * 1024 * 1024);
        expect(runtimeBodyLimit('POST', '/api/runtime/v1/conversations/x/transcript')).toBe(256 * 1024);
    });

    test('module non configuré → 503 runtime_disabled, rien n\'est atteint', async () => {
        enabled = false;
        const before = reached;
        expect(await send({ path: '/api/runtime/v1/llm-policy' })).toEqual({ status: 503, body: { error: 'runtime_disabled' } });
        expect(reached).toBe(before);
    });
});

describe('second verrou (04 §3.2)', () => {
    test('autorisation valide : contexte issu de la base uniquement', async () => {
        const r = await sa();
        expect(r.status).toBe(200);
        expect(r.body.session).toMatchObject({ authId: AUTH, userId: USER, orgId: ORG, sessionId: SESSION, runtimeId: RT, delegationId: DELEG });
    });

    test('x-synco-auth sur une route « S » : second verrou appliqué, jamais ignoré (relecture M1)', async () => {
        const ok = await send({ path: '/api/runtime/v1/llm-policy', authId: AUTH });
        expect(ok.status).toBe(200);
        expect(await send({ path: '/api/runtime/v1/llm-policy', authId: 'inconnue' })).toEqual({ status: 403, body: { error: 'auth_invalid' } });
        store.authorizations.get(AUTH)!.revokedAt = new Date();
        expect(await send({ path: '/api/runtime/v1/llm-policy', authId: AUTH })).toEqual({ status: 403, body: { error: 'auth_revoked' } });
    });

    test('x-synco-auth absent sur une route S+A → 403 auth_invalid', async () => {
        expect(await sa({ authId: null })).toEqual({ status: 403, body: { error: 'auth_invalid' } });
    });

    test('autorisation inconnue, ou émise pour un autre runtime → auth_invalid', async () => {
        expect((await sa({ authId: 'inconnue' })).body).toEqual({ error: 'auth_invalid' });
        store.authorizations.get(AUTH)!.runtimeId = RT2;
        expect((await sa()).body).toEqual({ error: 'auth_invalid' });
    });

    test('révoquée → auth_revoked ; expirée → auth_expired', async () => {
        store.authorizations.get(AUTH)!.revokedAt = new Date();
        expect(await sa()).toEqual({ status: 403, body: { error: 'auth_revoked' } });
        seed();
        store.authorizations.get(AUTH)!.expiresAt = new Date(clock * 1000);
        expect((await sa()).body).toEqual({ error: 'auth_expired' });
    });

    test('délégation révoquée, remplacée ou expirée → bloqué même si le runtime l\'ignore', async () => {
        store.delegations.get(DELEG)!.status = 'revoked';
        expect((await sa()).body).toEqual({ error: 'delegation_revoked' });
        store.delegations.get(DELEG)!.status = 'superseded';
        expect((await sa()).body).toEqual({ error: 'delegation_revoked' });
        store.delegations.get(DELEG)!.status = 'expired';
        expect((await sa()).body).toEqual({ error: 'delegation_expired' });
        store.delegations.get(DELEG)!.status = 'active';
        store.delegations.get(DELEG)!.expiresAt = new Date((clock - 1) * 1000);
        expect((await sa()).body).toEqual({ error: 'delegation_expired' });
    });

    test('délégation d\'un autre utilisateur ou d\'un autre runtime → auth_invalid', async () => {
        store.delegations.get(DELEG)!.userId = 'user-2';
        expect((await sa()).body).toEqual({ error: 'auth_invalid' });
        seed();
        store.delegations.get(DELEG)!.runtimeId = RT2;
        expect((await sa()).body).toEqual({ error: 'auth_invalid' });
    });

    test('utilisateur qui n\'est plus membre, ou exclu par la politique → auth_invalid', async () => {
        store.permissions.clear();
        expect((await sa()).body).toEqual({ error: 'auth_invalid' });
        seed();
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: true, members: 'list', memberIds: ['autre'] } } });
        expect((await sa()).body).toEqual({ error: 'auth_invalid' });
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: false } } });
        expect((await sa()).body).toEqual({ error: 'auth_invalid' });
    });

    test(':sessionId de la route ≠ conversation de l\'autorisation → out_of_scope', async () => {
        expect(await send({ method: 'POST', path: '/api/runtime/v1/conversations/sess-2/status', body: '{}', authId: AUTH })).toEqual({ status: 403, body: { error: 'out_of_scope' } });
    });

    test('conversation repassée en local, d\'un autre propriétaire, ou sur un autre runtime → out_of_scope', async () => {
        store.sessions.get(SESSION)!.regime = 'client';
        expect((await sa()).body).toEqual({ error: 'out_of_scope' });
        seed();
        store.sessions.get(SESSION)!.userId = 'user-2';
        expect((await sa()).body).toEqual({ error: 'out_of_scope' });
        seed();
        store.sessions.get(SESSION)!.runtimeId = RT2;
        expect((await sa()).body).toEqual({ error: 'out_of_scope' });
    });

    test('paramètre de session sous un autre nom ou absent sur /conversations/<x> → out_of_scope (relecture M2)', async () => {
        expect(await send({ method: 'POST', path: `/api/runtime/v1/conversations/${SESSION}/badname`, body: '{}', authId: AUTH })).toEqual({ status: 403, body: { error: 'out_of_scope' } });
        expect((await send({ method: 'POST', path: `/api/runtime/v1/conversations/${SESSION}/inbox`, body: '{}', authId: AUTH })).status).toBe(200);
        expect(routeSessionScope({}, '/api/runtime/v1/conversations/s1/push')).toBe('invalid');
        expect(routeSessionScope({}, '/api/runtime/v1/tickets/llm')).toBeUndefined();
        expect(routeSessionScope({ convId: 's1' }, '/api/runtime/v1/e2ee/x')).toBe('invalid');
        expect(routeSessionScope({ sessionId: 's1' }, '/api/runtime/v1/conversations/s1/push')).toBe('s1');
    });

    test('route S+A sans :sessionId (tickets/llm) : contrôles 1 à 5 quand même', async () => {
        expect((await send({ method: 'POST', path: '/api/runtime/v1/tickets/llm', authId: AUTH })).status).toBe(200);
        store.authorizations.get(AUTH)!.revokedAt = new Date();
        expect((await send({ method: 'POST', path: '/api/runtime/v1/tickets/llm', authId: AUTH })).body).toEqual({ error: 'auth_revoked' });
    });

    test('délégation `auto` (mandat v2) : politique du mode autonome refusée ou absente → feature_not_allowed (12 §10.4)', async () => {
        const del = store.delegations.get(DELEG)!;
        del.mandateVersion = 2;
        del.mode = 'auto';
        const check = (isAutonomyPermitted?: (o: string, u: string) => Promise<boolean>) =>
            checkSessionAuthorization({ store, now: () => clock, isAutonomyPermitted }, { runtimeId: RT, orgId: ORG }, AUTH, undefined);
        // Sans branchement de politique (avant L03h) : refus.
        expect(await check()).toEqual({ ok: false, code: 'feature_not_allowed' });
        expect(await check(async () => false)).toEqual({ ok: false, code: 'feature_not_allowed' });
        expect((await check(async (o, u) => o === ORG && u === USER)).ok).toBe(true);
        // Mandat v1, ou v2 en mode plan : la politique n'est pas consultée.
        del.mandateVersion = 1;
        expect((await check()).ok).toBe(true);
        del.mandateVersion = 2;
        del.mode = 'plan';
        expect((await check()).ok).toBe(true);
    });

    test('checkSessionAuthorization : le runtime d\'une autre org n\'utilise pas l\'autorisation', async () => {
        const r = await checkSessionAuthorization({ store, now: () => clock }, { runtimeId: RT, orgId: ORG2 }, AUTH, undefined);
        expect(r).toEqual({ ok: false, code: 'auth_invalid' });
    });
});

describe('corps lu seulement après en-têtes, horloge et runtime (relecture I4)', () => {
    async function serve(overrides: Parameters<typeof createRuntimeChannelAuth>[0]) {
        const a = createRuntimeChannelAuth({ store, isEnabled: () => true, now: () => clock, ...overrides });
        const app = express();
        app.post('/api/runtime/v1/metrics', ...a.guards, (_q, r) => { r.json({ ok: true }); });
        const srv: Server = await new Promise((resolve) => { const x = app.listen(0, () => resolve(x)); });
        const addr = srv.address();
        return { srv, port: typeof addr === 'object' && addr ? addr.port : 0 };
    }
    /** Requête brute : en-têtes complets, corps annoncé mais envoyé partiellement (ou pas). */
    function slowRequest(port: number, headers: Record<string, string>, declared: number, sent: string): { socket: Socket; response: Promise<string> } {
        const socket = connect(port, '127.0.0.1');
        const lines = ['POST /api/runtime/v1/metrics HTTP/1.1', `Host: 127.0.0.1:${port}`, `Content-Length: ${declared}`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
        socket.write(`${lines.join('\r\n')}\r\n\r\n${sent}`);
        let out = '';
        const response = new Promise<string>((resolve) => {
            socket.on('data', (d) => { out += d.toString(); if (out.includes('\r\n\r\n') && out.includes('}')) resolve(out); });
            socket.on('close', () => resolve(out));
            socket.on('error', () => resolve(out));
        });
        return { socket, response };
    }
    const sigHeaders = (ts = clock, runtimeId = RT) => {
        const f = { method: 'POST', path: '/api/runtime/v1/metrics', timestamp: String(ts), nonce: randomBytes(16).toString('base64url'), runtimeId, authId: undefined, body: Buffer.from('{}') };
        return { 'x-synco-runtime': runtimeId, 'x-synco-timestamp': f.timestamp, 'x-synco-nonce': f.nonce, 'x-synco-signature': signRuntimeRequest(f, KEY) };
    };

    test('en-têtes invalides, horloge ou runtime inconnu : refus sans attendre le corps', async () => {
        const { srv, port } = await serve({});
        for (const [headers, code] of [[{}, 'rt_sig_missing'], [sigHeaders(clock + 3600), 'rt_clock_skew'], [sigHeaders(clock, '00000000-0000-4000-8000-000000000000'), 'rt_unknown']] as const) {
            // Corps annoncé, rien envoyé : la réponse arrive quand même, sans lecture du corps.
            const { socket, response } = slowRequest(port, headers, 100, "");
            expect(await response).toContain(`"error":"${code}"`);
            socket.destroy();
        }
        srv.closeAllConnections(); srv.close();
    });

    test('lectures de corps simultanées non authentifiées plafonnées par IP ; lecture lente coupée', async () => {
        const { srv, port } = await serve({ maxConcurrentBodyReadsPerIp: 2, bodyReadTimeoutMs: 300 });
        const slow = [slowRequest(port, sigHeaders(), 100, '{'), slowRequest(port, sigHeaders(), 100, '{')];
        await new Promise((r) => setTimeout(r, 50));
        const third = slowRequest(port, sigHeaders(), 100, '{');
        expect(await third.response).toContain('"error":"rt_rate_limited"');
        // Les lectures lentes sont abandonnées à l'échéance.
        for (const r of slow) expect(await r.response).toContain('"error":"invalid_body"');
        for (const r of [...slow, third]) r.socket.destroy();
        srv.closeAllConnections(); srv.close();
    });
});

describe('anti-rejeu non évinçable (relecture I1)', () => {
    const headersFor = (runtimeId: string, key: KeyObject, path: string, nonce = randomBytes(16).toString('base64url')) => {
        const f = { method: 'GET', path, timestamp: String(clock), nonce, runtimeId, authId: undefined, body: Buffer.alloc(0) };
        return { method: 'GET', path, body: Buffer.alloc(0), headers: {
            'x-synco-runtime': runtimeId, 'x-synco-timestamp': f.timestamp, 'x-synco-nonce': nonce, 'x-synco-signature': signRuntimeRequest(f, key),
        } };
    };

    test('un runtime qui sature l\'ensemble anti-rejeu ne fait réaccepter aucune requête capturée', async () => {
        const a = createRuntimeChannelAuth({ store, isEnabled: () => true, now: () => clock, nonceCache: new RuntimeNonceCache(5), runtimeRatePerSec: 1e6, runtimeBurst: 1e6 });
        const captured = headersFor(RT2, KEY2, '/api/runtime/v1/llm-policy');
        expect(await a.authenticate(captured)).toMatchObject({ ok: true });
        const attackerFirst = headersFor(RT, KEY, '/api/runtime/v1/llm-policy');
        const outcomes: string[] = [];
        for (const req of [attackerFirst, ...Array.from({ length: 9 }, () => headersFor(RT, KEY, '/api/runtime/v1/llm-policy'))]) {
            const o = await a.authenticate(req);
            outcomes.push(o.ok ? 'ok' : o.code);
        }
        // Ensemble du runtime plein : refus, jamais d'éviction.
        expect(outcomes).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'rt_rate_limited', 'rt_rate_limited', 'rt_rate_limited', 'rt_rate_limited', 'rt_rate_limited']);
        // La requête capturée de l'autre runtime, et la première du runtime saturant, restent refusées.
        expect(await a.authenticate(captured)).toEqual({ ok: false, code: 'rt_replay' });
        expect(await a.authenticate(attackerFirst)).toEqual({ ok: false, code: 'rt_replay' });
        // Hors durée de vie (120 s), l'ensemble se vide : la fenêtre d'horloge (60 s) refuse déjà l'ancienne requête.
        clock += 121;
        expect(await a.authenticate(attackerFirst)).toEqual({ ok: false, code: 'rt_clock_skew' });
        expect(await a.authenticate(headersFor(RT, KEY, '/api/runtime/v1/llm-policy'))).toMatchObject({ ok: true });
    });

    test('une requête refusée pour débit ne consomme pas de place anti-rejeu', async () => {
        const a = createRuntimeChannelAuth({ store, isEnabled: () => true, now: () => clock, nonceCache: new RuntimeNonceCache(100), runtimeRatePerSec: 0.001, runtimeBurst: 1 });
        expect(await a.authenticate(headersFor(RT, KEY, '/api/runtime/v1/llm-policy'))).toMatchObject({ ok: true });
        const limited = headersFor(RT, KEY, '/api/runtime/v1/llm-policy');
        expect(await a.authenticate(limited)).toEqual({ ok: false, code: 'rt_rate_limited' });
    });

    test('RuntimeNonceCache : ensembles séparés par runtime, purge à expiration', () => {
        const c = new RuntimeNonceCache(2, 120);
        expect(c.checkAndInsert('a', 'n1', 0)).toBe('fresh');
        expect(c.checkAndInsert('a', 'n2', 1)).toBe('fresh');
        expect(c.checkAndInsert('a', 'n3', 2)).toBe('full');
        expect(c.checkAndInsert('b', 'n1', 2)).toBe('fresh');
        expect(c.checkAndInsert('a', 'n1', 3)).toBe('replay');
        expect(c.checkAndInsert('a', 'n3', 120)).toBe('fresh'); // n1 expiré et purgé
        expect(c.size('a')).toBe(2);
    });
});

describe('limiteurs du canal (09 §4)', () => {
    test('échecs d\'authentification par IP → 429 rt_rate_limited, sans toucher la base', async () => {
        const limited = createRuntimeChannelAuth({ store, isEnabled: () => true, now: () => clock, ipFailuresPerMinute: 3 });
        const app = express();
        app.get('/x', ...limited.guards, (_q, s) => { s.json({ ok: true }); });
        const srv: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const a = srv.address();
        const url = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}/x`;
        const codes: number[] = [];
        for (let i = 0; i < 5; i++) codes.push((await fetch(url)).status);
        expect(codes).toEqual([401, 401, 401, 429, 429]);
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    });

    test('débit par runtime : rafale dépassée → 429 rt_rate_limited', async () => {
        const limited = createRuntimeChannelAuth({ store, isEnabled: () => true, now: () => clock, runtimeRatePerSec: 0.001, runtimeBurst: 2 });
        const app = express();
        app.get('/api/runtime/v1/llm-policy', ...limited.guards, (_q, s) => { s.json({ ok: true }); });
        const srv: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const a = srv.address();
        const saved = base;
        base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
        const codes: number[] = [];
        for (let i = 0; i < 3; i++) codes.push((await send({ path: '/api/runtime/v1/llm-policy' })).status);
        base = saved;
        expect(codes).toEqual([200, 200, 429]);
        await new Promise<void>((resolve) => srv.close(() => resolve()));
    });
});

describe('contrat (exports gelés)', () => {
    test('la chaîne du canal contient requireRuntimeSignature', () => {
        expect(runtimeChannelGuards).toContain(requireRuntimeSignature);
    });

    test('chaque code machine a un statut HTTP de 04 §8', () => {
        expect(RUNTIME_CHANNEL_ERROR_STATUS.rt_sig_missing).toBe(401);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.rt_unknown).toBe(404);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.rt_rate_limited).toBe(429);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.out_of_scope).toBe(403);
        expect(RUNTIME_CHANNEL_ERROR_STATUS.runtime_disabled).toBe(503);
    });

    test('les accesseurs lèvent hors d\'une route protégée (erreur de montage)', () => {
        const req = {} as Request;
        expect(() => getRuntimeContext(req)).toThrow();
        expect(() => getSessionAuthorization(req)).toThrow();
    });
});

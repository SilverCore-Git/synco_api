import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createPrivateKey, randomBytes, type KeyObject } from 'crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { createAiRuntimeAdminRouter } from './aiRuntimeAdmin.js';
import { createAiRuntimeTicketsRouter, createAiTicketKeysRouter } from './aiRuntimeTickets.js';
import { createRuntimeChannelRouter } from './runtimeInternal/runtime.js';
import { createRuntimeInternalRouter } from './runtimeInternal/index.js';
import { createRuntimeChannelAuth } from '@/services/aiRuntime/runtimeAuth.js';
import { signRuntimeRequest } from '@/services/aiRuntime/runtimeRequestSigning.js';
import { RuntimeMetricsBoard, type AiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';
import { MemoryRuntimeStore } from '@/services/aiRuntime/runtimeStore.memory.js';
import type { RuntimeChangedPayload, SessionStatusPayload } from '@/services/aiRuntime/runtimeEvents.js';
import type { RuntimeStreamEvent } from '@/services/aiRuntime/runtimeStreamEvents.js';
import { PersonalProviderError } from '@/services/ai/personalProviders.js';
import { parseRuntimeKeyPair, runtimeFingerprintOf } from '@/services/aiRuntime/runtimeFormats.js';
import { readFileSync } from 'fs';

/**
 * Routes de L02 (registre, tickets, canal du runtime) contre un store en mémoire. Invariants de
 * 03 §4 : un non-admin ne peut pas appairer ; un membre d'une autre org ne lit pas le certificat ;
 * ticket refusé hors des conditions ; canal : politique sans secret, désappairage complet.
 */

// Exemple de la spécification (exemples/exemples.json « runtimeKeys », « cert »).
const ORG = 'cm3orgexample0000000000001';
const ADMIN = '11111111-2222-4333-8444-555555555555';
const MEMBER = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const OUTSIDER = 'outsider-1';
const OTHER_ORG = 'cm3orgautre00000000000002';
const RT = '7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
const SIG = '0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc';
const KEX = { crv: 'P-256', kty: 'EC', x: '1lqTl3yqPRsIGFL_V6eeRl8WYFdzBLrq1QXdOkhYnPM', y: 'UBheiVNy32Ih6joTdVfkc_3bZ1XwW9UHw8Uz_OnJEoU' };
const CSK = { crv: 'P-256', kty: 'EC', x: 'UadYCDOJjqGxg8vXNQpAmQeMbvHB4Y6XDNdoMDXyXn0', y: 'ARBSJxKwtafP8IFoVIaYSpTmgx7axG5zYPqdg0p6gaE' };
const FPR = 'f605b872881487a9b37f903d997ff879b94c5718856a5e729587b0e39f8faf2b';
const CERT = {
    v: 1, orgId: ORG, runtimeId: RT, url: 'https://runtime.example.com', keys: { sig: SIG, kex: KEX, csk: CSK },
    adminId: ADMIN, issuedAt: 1795000000, serial: 1,
    signature: '/eMOm477yLCqLufcecivj8XHQ367JVSHsiDxOc5vMCm0Ligt5ohioXhmXxYTN4qOP1VQ3UURMK/qIFef6bxH7w==',
};
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SIG_KEY: KeyObject = createPrivateKey({ key: Buffer.concat([PKCS8, Buffer.alloc(32, 0x11)]), format: 'der', type: 'pkcs8' });
const GW = 'https://gateway.example.com';
const PERSONAL_GW = 'https://gw.membre.example.net';
const NOW = 1_795_000_400;

let store: MemoryRuntimeStore;
let enabled = true;
const notified: Array<{ runtimeId: string; event: RuntimeStreamEvent }> = [];
const disconnected: string[] = [];
const runtimeChanges: RuntimeChangedPayload[] = [];
const sessionStatuses: Array<{ userId: string; payload: SessionStatusPayload }> = [];
const issued: Array<{ family: string; input: Record<string, unknown> }> = [];
let server: Server;
let base: string;

const deps: AiRuntimeRouteDeps = {
    get store() { return store; },
    events: { runtimeChanged: (p) => runtimeChanges.push(p), sessionStatus: (userId, payload) => sessionStatuses.push({ userId, payload }) },
    notify: (runtimeId, event) => { notified.push({ runtimeId, event }); return true; },
    disconnectUnpaired: (runtimeId) => { disconnected.push(runtimeId); },
    isOnline: () => false,
    presence: () => ({ online: false, connectedAt: null, workers: null }),
    isEnabled: () => enabled,
    nowSecs: () => NOW,
    metrics: new RuntimeMetricsBoard(),
    issueRuntimeTicket: (input) => { issued.push({ family: 'srt1', input }); return { ticket: 'srt1.test', expiresAt: (NOW + 300) * 1000 }; },
    issueGatewayTicket: (input) => { issued.push({ family: 'sgt1', input }); return { ticket: 'sgt1.test', expiresAt: (NOW + 300) * 1000 }; },
    personalGatewayUrl: async (_orgId, userId, id) => {
        if (userId === MEMBER && id === 'pg1') return PERSONAL_GW;
        if (id === 'blocked') throw new PersonalProviderError('personal_provider_blocked');
        throw new PersonalProviderError('not_found');
    },
};

function seed(): void {
    store = new MemoryRuntimeStore();
    store.setMember(ADMIN, ORG, { permissions: { ORG_AI: true } });
    store.setMember(MEMBER, ORG);
    store.setMember(OUTSIDER, OTHER_ORG, { isOwner: true });
    store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { providers: { gateway: { enabled: true, gatewayUrl: GW } }, runtime: { enabled: true } } });
    store.orgs.set(OTHER_ORG, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: true } } });
    notified.length = 0; disconnected.length = 0; runtimeChanges.length = 0; sessionStatuses.length = 0; issued.length = 0;
}

/** Runtime appairé + délégation, autorisation et conversation actives du membre. */
function seedPairedWithSession(): void {
    store.addRuntime({ id: RT, orgId: ORG, sigPublicKey: SIG, kexPublicKey: JSON.stringify(KEX), cskPublicKey: JSON.stringify(CSK), certificate: CERT, fingerprint: FPR, pairedById: ADMIN });
    store.delegations.set('d1', { id: 'd1', runtimeId: RT, orgId: ORG, userId: MEMBER, status: 'active', expiresAt: new Date((NOW + 86400) * 1000) });
    store.authorizations.set('a1', { id: 'a1', userId: MEMBER, orgId: ORG, sessionId: 's1', runtimeId: RT, delegationId: 'd1', expiresAt: new Date((NOW + 86400) * 1000), revokedAt: null });
    store.sessions.set('s1', { id: 's1', userId: MEMBER, orgId: ORG, regime: 'runtime', runtimeId: RT, status: 'running' });
}

beforeAll(async () => {
    seed();
    const app = express();
    const fakeAuth = (req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) req.user = { sub } as Request['user'];
        next();
    };
    const channelAuth = createRuntimeChannelAuth({
        store: new Proxy({} as MemoryRuntimeStore, { get: (_t, p) => { const v = Reflect.get(store, p); return typeof v === 'function' ? v.bind(store) : v; } }),
        isEnabled: () => enabled, now: () => NOW,
    });
    // Composition réelle du canal (fichier gelé runtimeInternal/index.ts).
    const channel = createRuntimeInternalRouter(
        { runtime: createRuntimeChannelRouter(deps, channelAuth.requireSessionAuthorization), delegations: Router(), conversations: Router(), e2ee: Router() },
        channelAuth.guards,
    );
    // Comme index.ts : canal monté AVANT tout analyseur de corps (il lit lui-même les octets signés).
    app.use('/api/runtime/v1', channel);
    app.use(express.json());
    app.use('/api/ai/ticket-keys', createAiTicketKeysRouter(() => (enabled ? { v: 1, keys: { 'ai-2026-11': 'RQigeqlBcH8-stuUyIl6gLLBGXR2tt4hOsJz332GxP8' } } : null)));
    app.use('/api/orgs/:orgId/ai/runtime', fakeAuth, createAiRuntimeAdminRouter(deps));
    app.use('/api/orgs/:orgId/ai', fakeAuth, createAiRuntimeTicketsRouter(deps));
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const a = server.address();
    base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});

afterAll(() => {
    server.closeAllConnections();
    server.close();
});

beforeEach(() => {
    seed();
    enabled = true;
});

async function call(method: string, path: string, user?: string, body?: unknown) {
    const res = await fetch(`${base}${path}`, {
        method,
        headers: { ...(user && { 'x-test-user': user }), ...(body !== undefined && { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function signed(method: string, path: string, body = '', authId?: string) {
    const fields = { method, path, timestamp: String(NOW), nonce: randomBytes(16).toString('base64url'), runtimeId: RT, authId, body: Buffer.from(body) };
    const res = await fetch(`${base}${path}`, {
        method,
        headers: {
            'x-synco-runtime': RT, 'x-synco-timestamp': fields.timestamp, 'x-synco-nonce': fields.nonce,
            ...(authId && { 'x-synco-auth': authId }), 'x-synco-signature': signRuntimeRequest(fields, SIG_KEY),
        },
        body: method === 'GET' ? undefined : body,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const runtimePath = `/api/orgs/${ORG}/ai/runtime`;

describe('appairage (01 §7)', () => {
    test('un non-admin ne peut pas appairer (403 forbidden), rien n\'est enregistré', async () => {
        expect(await call('POST', runtimePath, MEMBER, { certificate: { ...CERT, adminId: MEMBER } })).toEqual({ status: 403, body: { error: 'forbidden' } });
        expect(store.runtimes.size).toBe(0);
    });

    test('un admin d\'une autre org ne peut pas appairer ici', async () => {
        expect((await call('POST', runtimePath, OUTSIDER, { certificate: { ...CERT, adminId: OUTSIDER } })).status).toBe(403);
    });

    test('admin (ORG_AI) : certificat stocké tel quel, empreinte calculée, 201', async () => {
        const r = await call('POST', runtimePath, ADMIN, { certificate: CERT });
        expect(r.status).toBe(201);
        const rt = r.body.runtime as Record<string, unknown>;
        expect(rt).toMatchObject({ runtimeId: RT, url: 'https://runtime.example.com', fingerprint: FPR, certificate: CERT, signer: { adminId: ADMIN, isAdmin: true } });
        expect(store.runtimes.get(RT)?.sigPublicKey).toBe(SIG);
        expect(runtimeChanges).toEqual([{ orgId: ORG, runtimeId: RT, change: 'paired', online: false }]);
    });

    test('certificat invalide → 400 cert_invalid (autre org, autre signataire, URL non canonique, champ en plus, clé hors courbe)', async () => {
        const bad = [
            { ...CERT, orgId: OTHER_ORG },
            { ...CERT, adminId: MEMBER },
            { ...CERT, url: 'https://Runtime.example.com/' },
            { ...CERT, url: 'http://runtime.example.com' },
            { ...CERT, extra: true },
            { ...CERT, keys: { ...CERT.keys, kex: { ...KEX, y: KEX.x } } },
            { ...CERT, keys: { ...CERT.keys, csk: KEX } },
            { ...CERT, serial: 0 },
            { ...CERT, issuedAt: NOW + 3600 },
            { ...CERT, signature: 'abc' },
            undefined,
        ];
        for (const certificate of bad) {
            expect({ certificate, ...(await call('POST', runtimePath, ADMIN, { certificate })) }).toEqual({ certificate, status: 400, body: { error: 'cert_invalid' } });
        }
    });

    test('un runtime actif existe déjà → 409 runtime_exists ; recertification (mêmes clés, serial +1) → 200', async () => {
        expect((await call('POST', runtimePath, ADMIN, { certificate: CERT })).status).toBe(201);
        expect(await call('POST', runtimePath, ADMIN, { certificate: CERT })).toEqual({ status: 409, body: { error: 'runtime_exists' } });
        const r = await call('POST', runtimePath, ADMIN, { certificate: { ...CERT, url: 'https://rt2.example.com', serial: 2 } });
        expect(r.status).toBe(200);
        expect(r.body.recertified).toBe(true);
        expect(store.runtimes.get(RT)?.url).toBe('https://rt2.example.com');
    });

    test('module IA désactivé → 403 ai_disabled ; module runtime non configuré → 503', async () => {
        store.orgs.set(ORG, { aiEnabled: false, banned: false, aiConfig: {} });
        expect((await call('POST', runtimePath, ADMIN, { certificate: CERT })).body).toEqual({ error: 'ai_disabled' });
        enabled = false;
        expect(await call('GET', runtimePath, MEMBER)).toEqual({ status: 503, body: { error: 'runtime_disabled' } });
    });
});

describe('lecture du registre', () => {
    test('un membre lit le certificat, la présence et la politique', async () => {
        seedPairedWithSession();
        const r = await call('GET', runtimePath, MEMBER);
        expect(r.status).toBe(200);
        expect(r.body.runtime).toMatchObject({ runtimeId: RT, certificate: CERT, online: false, signer: { adminId: ADMIN, isAdmin: true } });
        expect(r.body.allowedForMe).toBe(true);
    });

    test('un membre d\'une autre org (même propriétaire de la sienne) ne lit pas le certificat', async () => {
        seedPairedWithSession();
        expect(await call('GET', runtimePath, OUTSIDER)).toEqual({ status: 403, body: { error: 'forbidden' } });
        expect(await call('GET', runtimePath)).toEqual({ status: 403, body: { error: 'forbidden' } });
    });

    test('signataire qui n\'est plus admin → signer.isAdmin = false (01 §6.3 étape 2)', async () => {
        seedPairedWithSession();
        store.setMember(ADMIN, ORG);
        expect(((await call('GET', runtimePath, MEMBER)).body.runtime as { signer: unknown }).signer).toEqual({ adminId: ADMIN, isAdmin: false });
    });

    test('aucun runtime → runtime: null', async () => {
        expect((await call('GET', runtimePath, MEMBER)).body.runtime).toBeNull();
    });
});

describe('désappairage (01 §9)', () => {
    test('non-admin → 403 ; admin → transaction complète + notifications', async () => {
        seedPairedWithSession();
        expect((await call('DELETE', runtimePath, MEMBER)).status).toBe(403);
        expect(store.runtimes.get(RT)?.status).toBe('active');
        const r = await call('DELETE', runtimePath, ADMIN);
        expect(r).toEqual({ status: 200, body: { ok: true, runtimeId: RT, sessions: 1 } });
        expect(store.runtimes.get(RT)?.status).toBe('revoked');
        expect(store.delegations.get('d1')).toMatchObject({ status: 'revoked', revokedReason: 'runtime_unpaired' });
        expect(store.authorizations.get('a1')).toMatchObject({ revokedReason: 'runtime_unpaired' });
        expect(store.sessions.get('s1')).toMatchObject({ regime: 'client', status: 'idle', runtimeId: null });
        expect(disconnected).toEqual([RT]);
        expect(runtimeChanges).toEqual([{ orgId: ORG, runtimeId: RT, change: 'unpaired', online: false }]);
        expect(sessionStatuses).toEqual([{ userId: MEMBER, payload: { orgId: ORG, sessionId: 's1', status: 'idle', lastErrorCode: null } }]);
        expect(await call('DELETE', runtimePath, ADMIN)).toEqual({ status: 404, body: { error: 'runtime_not_found' } });
    });

    test('désappairage : TOUTES les entrées de délégation du runtime sont purgées (relecture I3)', async () => {
        seedPairedWithSession();
        store.entries.push({ delegationId: 'd1', kind: 'thread', ref: 't1' }, { delegationId: 'd1', kind: 'space', ref: 'sp1' }, { delegationId: 'd1', kind: 'conv', ref: 's1' },
            { delegationId: 'autre-runtime', kind: 'thread', ref: 't9' });
        expect((await call('DELETE', runtimePath, ADMIN)).status).toBe(200);
        expect(store.entries).toEqual([{ delegationId: 'autre-runtime', kind: 'thread', ref: 't9' }]);
    });

    test('un runtimeId désappairé ne revient ni dans une autre org ni avec d\'autres clés (relecture I3)', async () => {
        expect((await call('POST', runtimePath, ADMIN, { certificate: CERT })).status).toBe(201);
        await call('DELETE', runtimePath, ADMIN);
        const otherKex = { crv: 'P-256', kty: 'EC', x: 'C7vF6LyEvTPR084D_6yadH9MGZP92y7JOkEWqG8CKnc', y: 'w8FxkVWaTCoapX55uNGXfaLJWRcvR440HicCjWn_-3s' };
        expect(await call('POST', `/api/orgs/${OTHER_ORG}/ai/runtime`, OUTSIDER, { certificate: { ...CERT, orgId: OTHER_ORG, adminId: OUTSIDER } }))
            .toEqual({ status: 409, body: { error: 'runtime_id_conflict' } });
        expect(await call('POST', runtimePath, ADMIN, { certificate: { ...CERT, keys: { ...CERT.keys, kex: otherKex } } }))
            .toEqual({ status: 409, body: { error: 'runtime_id_conflict' } });
        expect(store.runtimes.get(RT)).toMatchObject({ status: 'revoked', orgId: ORG });
    });

    test('recertification v1 → v2 (D38) : mêmes sig, clés ML-KEM-1024 / ML-DSA-87, empreinte v2 ; jamais v2 → v1', async () => {
        const v2 = JSON.parse(readFileSync(new URL('../../tests/vectors/synco-e2ee/runtime-v2-from-rust.json', import.meta.url), 'utf8')) as {
            runtime: { keys: { kex: Record<string, string>; csk: Record<string, string> } };
            certificate: { adminV5: { signature: string } };
        };
        const keysV2 = { sig: SIG, kex: v2.runtime.keys.kex, csk: v2.runtime.keys.csk };
        const certV2 = { ...CERT, v: 2, keys: keysV2, serial: 2, signature: v2.certificate.adminV5.signature };
        expect((await call('POST', runtimePath, ADMIN, { certificate: CERT })).status).toBe(201);
        const r = await call('POST', runtimePath, ADMIN, { certificate: certV2 });
        expect(r.status).toBe(200);
        expect(r.body.recertified).toBe(true);
        const pair = parseRuntimeKeyPair(keysV2.kex, keysV2.csk)!;
        expect(store.runtimes.get(RT)).toMatchObject({ kexPublicKey: pair.kex, cskPublicKey: pair.csk, fingerprint: runtimeFingerprintOf(RT, SIG, pair) });
        expect(await call('POST', runtimePath, ADMIN, { certificate: { ...CERT, serial: 3 } })).toEqual({ status: 409, body: { error: 'runtime_exists' } });
        // Désappairé puis réappairé : les clés v2 retenues restent les siennes.
        await call('DELETE', runtimePath, ADMIN);
        expect((await call('POST', runtimePath, ADMIN, { certificate: { ...certV2, serial: 4 } })).status).toBe(201);
    });

    test('après désappairage, le même runtime peut être réappairé', async () => {
        seedPairedWithSession();
        await call('DELETE', runtimePath, ADMIN);
        expect((await call('POST', runtimePath, ADMIN, { certificate: CERT })).status).toBe(201);
    });
});

describe('tickets (02 §3, §4, §7)', () => {
    const ticketPath = `/api/orgs/${ORG}/ai/sessions/s1/runtime-ticket`;

    test('GET /api/ai/ticket-keys public ; 503 si non configuré', async () => {
        expect(await call('GET', '/api/ai/ticket-keys')).toEqual({ status: 200, body: { v: 1, keys: { 'ai-2026-11': 'RQigeqlBcH8-stuUyIl6gLLBGXR2tt4hOsJz332GxP8' } } });
        enabled = false;
        expect((await call('GET', '/api/ai/ticket-keys')).status).toBe(503);
    });

    test('runtime-ticket : propriétaire, autorisation active → srt1 pour CE runtime et CETTE conversation', async () => {
        seedPairedWithSession();
        const r = await call('POST', ticketPath, MEMBER);
        expect(r).toEqual({ status: 200, body: { ticket: 'srt1.test', expiresAt: (NOW + 300) * 1000, url: 'https://runtime.example.com' } });
        expect(issued).toEqual([{ family: 'srt1', input: { sub: MEMBER, org: ORG, rt: RT, conv: 's1' } }]);
    });

    test('runtime-ticket refusé : autre utilisateur, autre org, régime local, autorisation révoquée ou expirée, délégation révoquée, politique', async () => {
        seedPairedWithSession();
        store.setMember(ADMIN, ORG, { isOwner: true });
        expect((await call('POST', ticketPath, ADMIN)).body).toEqual({ error: 'session_not_found' });
        expect((await call('POST', `/api/orgs/${OTHER_ORG}/ai/sessions/s1/runtime-ticket`, OUTSIDER)).body).toEqual({ error: 'session_not_found' });
        expect((await call('POST', ticketPath, OUTSIDER)).body).toEqual({ error: 'forbidden' });
        store.authorizations.get('a1')!.revokedAt = new Date();
        expect((await call('POST', ticketPath, MEMBER)).body).toEqual({ error: 'authorization_inactive' });
        seed(); seedPairedWithSession();
        store.authorizations.get('a1')!.expiresAt = new Date(NOW * 1000);
        expect((await call('POST', ticketPath, MEMBER)).body).toEqual({ error: 'authorization_inactive' });
        seed(); seedPairedWithSession();
        store.delegations.get('d1')!.status = 'revoked';
        expect((await call('POST', ticketPath, MEMBER)).body).toEqual({ error: 'authorization_inactive' });
        seed(); seedPairedWithSession();
        store.sessions.get('s1')!.regime = 'client';
        expect((await call('POST', ticketPath, MEMBER)).body).toEqual({ error: 'not_runtime' });
        seed(); seedPairedWithSession();
        store.runtimes.get(RT)!.status = 'revoked';
        expect((await call('POST', ticketPath, MEMBER)).body).toEqual({ error: 'runtime_unavailable' });
        seed(); seedPairedWithSession();
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { runtime: { enabled: true, members: 'list', memberIds: [ADMIN] } } });
        expect((await call('POST', ticketPath, MEMBER)).body).toEqual({ error: 'runtime_not_allowed' });
        expect(issued).toEqual([]);
    });

    test('gateway-ticket : membre, passerelle configurée → sgt1 avec gw de l\'org ; sinon 409', async () => {
        expect(await call('POST', `/api/orgs/${ORG}/ai/gateway-ticket`, MEMBER)).toEqual({ status: 200, body: { ticket: 'sgt1.test', expiresAt: (NOW + 300) * 1000, url: GW } });
        expect(issued).toEqual([{ family: 'sgt1', input: { sub: MEMBER, org: ORG, gw: GW } }]);
        expect((await call('POST', `/api/orgs/${ORG}/ai/gateway-ticket`, OUTSIDER)).status).toBe(403);
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: { providers: { gateway: { enabled: false, gatewayUrl: GW } } } });
        expect((await call('POST', `/api/orgs/${ORG}/ai/gateway-ticket`, MEMBER)).body).toEqual({ error: 'gateway_not_configured' });
    });

    test('gateway-ticket { purpose: transcription } : gw = la passerelle de transcription, jamais celle du chat', async () => {
        const url = `/api/orgs/${ORG}/ai/gateway-ticket`;
        const STT_GW = 'https://stt-gateway.example.com';
        // Passerelle de chat configurée, aucune de transcription : refus, jamais un ticket pour la passerelle du chat.
        expect((await call('POST', url, MEMBER, { purpose: 'transcription' })).body).toEqual({ error: 'gateway_not_configured' });
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: {
            providers: { gateway: { enabled: true, gatewayUrl: GW } },
            transcription: { providers: { gateway: { enabled: true, gatewayUrl: STT_GW, modelId: 'whisper' } } },
        } });
        expect((await call('POST', url, MEMBER, { purpose: 'transcription' })).body).toMatchObject({ url: STT_GW });
        expect(issued[issued.length - 1]).toEqual({ family: 'sgt1', input: { sub: MEMBER, org: ORG, gw: STT_GW } });
        expect((await call('POST', url, MEMBER, { purpose: 'autre' })).status).toBe(400);
        expect((await call('POST', url, MEMBER, { purpose: 'transcription', personalId: 'p1' })).status).toBe(400);
    });

    test('gateway-ticket { personalId } : gw = la passerelle personnelle du membre ; refus relayés', async () => {
        const url = `/api/orgs/${ORG}/ai/gateway-ticket`;
        expect(await call('POST', url, MEMBER, { personalId: 'pg1' })).toEqual({ status: 200, body: { ticket: 'sgt1.test', expiresAt: (NOW + 300) * 1000, url: PERSONAL_GW } });
        expect(issued).toEqual([{ family: 'sgt1', input: { sub: MEMBER, org: ORG, gw: PERSONAL_GW } }]);
        expect(await call('POST', url, MEMBER, { personalId: 'blocked' })).toEqual({ status: 403, body: { error: 'personal_provider_blocked' } });
        expect(await call('POST', url, ADMIN, { personalId: 'pg1' })).toEqual({ status: 404, body: { error: 'not_found' } });
        expect(await call('POST', url, MEMBER, { personalId: 'a b' })).toEqual({ status: 400, body: { error: 'invalid_body' } });
        expect(issued).toHaveLength(1);
    });
});

describe('canal du runtime (04 §4.1)', () => {
    test('register avant appairage → 404 rt_unknown ; après → { orgId, certificate }', async () => {
        expect(await signed('POST', '/api/runtime/v1/register', '{"url":"https://runtime.example.com","software":{"version":"0.1.0"}}')).toEqual({ status: 404, body: { error: 'rt_unknown' } });
        seedPairedWithSession();
        const r = await signed('POST', '/api/runtime/v1/register', '{"url":"https://runtime.example.com","software":{"version":"0.1.0"}}');
        expect(r).toEqual({ status: 200, body: { orgId: ORG, certificate: CERT } });
        expect(store.runtimes.get(RT)).toMatchObject({ softwareVersion: '0.1.0' });
        expect(store.runtimes.get(RT)?.registeredAt).not.toBeNull();
        expect((await signed('POST', '/api/runtime/v1/register', '{"url":1}')).body).toEqual({ error: 'invalid_body' });
    });

    test('llm-policy : politique sans aucun secret', async () => {
        seedPairedWithSession();
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: {
            defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'gpt-4o', hasApiKey: true, apiKey: 'sk-NE-DOIT-PAS-SORTIR' }, gateway: { enabled: true, gatewayUrl: GW } },
            runtime: { enabled: true, members: 'list', memberIds: [MEMBER], toolPolicy: { create_task: 'ask' } },
        } });
        const r = await signed('GET', '/api/runtime/v1/llm-policy');
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ v: 1, orgId: ORG, defaultProvider: 'openai', providers: [{ id: 'gateway', gatewayUrl: GW }, { id: 'openai', modelId: 'gpt-4o' }] });
        expect((r.body.runtime as { toolPolicy: unknown }).toolPolicy).toEqual({ create_task: 'ask' });
        const text = JSON.stringify(r.body);
        for (const leak of ['sk-NE-DOIT', 'apiKey', 'hasApiKey', MEMBER]) expect(text).not.toContain(leak);
    });

    test('llm-policy : paliers light et strong quand l\'admin les pose (15 §6.3), absents sinon, jamais un fournisseur personnel (PC143)', async () => {
        seedPairedWithSession();
        store.orgs.set(ORG, { aiEnabled: true, banned: false, aiConfig: {
            defaultProvider: 'openai',
            providers: {
                openai: { enabled: true, modelId: 'gpt-main', lightModelId: 'gpt-mini', strongModelId: 'gpt-big' },
                mistral: { enabled: true, modelId: 'mistral-main' },
            },
            runtime: { enabled: true },
            personalProviders: { allowedKinds: ['openai'] },
        } });
        const r = await signed('GET', '/api/runtime/v1/llm-policy');
        expect(r.body.providers).toEqual([
            { id: 'openai', modelId: 'gpt-main', lightModelId: 'gpt-mini', strongModelId: 'gpt-big', models: ['gpt-main', 'gpt-mini', 'gpt-big'] },
            { id: 'mistral', modelId: 'mistral-main', models: ['mistral-main'] }, // ancien format : light = strong = main côté runtime
        ]);
        expect(JSON.stringify(r.body)).not.toMatch(/personal/);
    });

    test('pas de route llm-credentials (D1) : 404 not_found après signature', async () => {
        seedPairedWithSession();
        expect(await signed('GET', '/api/runtime/v1/llm-credentials')).toEqual({ status: 404, body: { error: 'not_found' } });
    });

    test('stream sans Upgrade → 426', async () => {
        seedPairedWithSession();
        expect(await signed('GET', '/api/runtime/v1/stream')).toEqual({ status: 426, body: { error: 'upgrade_required' } });
    });

    test('metrics : ≤ 1 / min, corps validé', async () => {
        seedPairedWithSession();
        expect((await signed('POST', '/api/runtime/v1/metrics', '{"workers":2,"queued":1,"version":"0.1.0"}')).status).toBe(200);
        expect(await signed('POST', '/api/runtime/v1/metrics', '{"workers":2,"queued":1}')).toEqual({ status: 429, body: { error: 'rt_rate_limited' } });
        expect(deps.metrics.get(RT)).toMatchObject({ workers: 2, queued: 1, version: '0.1.0' });
    });

    test('tickets/llm : S+A obligatoire, sgt1 pour l\'utilisateur DE L\'AUTORISATION avec rt', async () => {
        seedPairedWithSession();
        expect((await signed('POST', '/api/runtime/v1/tickets/llm')).body).toEqual({ error: 'auth_invalid' });
        const r = await signed('POST', '/api/runtime/v1/tickets/llm', '{"sub":"quelqu-un-d-autre"}', 'a1');
        expect(r).toEqual({ status: 200, body: { ticket: 'sgt1.test', expiresAt: (NOW + 300) * 1000, url: GW } });
        expect(issued).toEqual([{ family: 'sgt1', input: { sub: MEMBER, org: ORG, gw: GW, rt: RT } }]);
    });

    test('unpair par l\'opérateur : transaction complète, puis le runtime est rt_revoked', async () => {
        seedPairedWithSession();
        expect(await signed('POST', '/api/runtime/v1/unpair')).toEqual({ status: 200, body: { ok: true } });
        expect(store.sessions.get('s1')?.regime).toBe('client');
        expect(disconnected).toEqual([RT]);
        expect(await signed('POST', '/api/runtime/v1/unpair')).toEqual({ status: 401, body: { error: 'rt_revoked' } });
    });
});

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type Recorded, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, depositBody, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { delegationDepositLimiter, entriesAddLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import type { OrgRuntimePolicy } from '@/services/aiRuntime/runtimePolicyContract.js';
import { readFileSync } from 'fs';
import { createAiRuntimeDelegationsRouter } from './aiRuntimeDelegations.js';

// Délégations côté utilisateur (synco_ai_runtime/docs/plan/03 §2, §7, §8, §10 ; 09 §1) — sans base.

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;

async function start(policy?: Partial<OrgRuntimePolicy>) {
    const t = makeTestDeps(fake, { policy });
    recorded = t.recorded;
    server = await startUserApp([['/api/orgs/:orgId/ai/runtime/delegations', createAiRuntimeDelegationsRouter(t.deps)]]);
}

const base = (org: string = W.O1) => `/api/orgs/${org}/ai/runtime/delegations`;
const as = (user: string) => ({ 'x-test-user': user });
const D1 = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const D2 = 'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    delegationDepositLimiter.reset();
    entriesAddLimiter.reset();
});

afterEach(async () => {
    await server?.close();
});

describe('dépôt de délégation : génération du runtime (E2EE v5, D40, D41, D43)', () => {
    const v2 = JSON.parse(readFileSync(new URL('../../tests/vectors/synco-e2ee/runtime-v2-from-rust.json', import.meta.url), 'utf8')) as {
        runtime: { keys: { kex: { alg: string; kty: string; pub: string } } };
        delegation: { wrap: string };
        mandate: { ownerEncKey: { alg: string; kty: string; pub: string }; ownerEncKeyFp: string };
    };
    const akp = (k: { alg: string; kty: string; pub: string }) => JSON.stringify({ alg: k.alg, kty: k.kty, pub: k.pub });
    const FP = v2.mandate.ownerEncKeyFp;
    const RSA_FP = 'ab'.repeat(32);
    const runtimeV2 = () => { fake.rows('aiRuntime').find((r) => r.id === W.R1)!.kexPublicKey = akp(v2.runtime.keys.kex); };
    const accountV5 = () => { fake.rows('user').find((u) => u.id === W.A)!.publicKey = akp(v2.mandate.ownerEncKey); };
    const post = (body: object) => call(server.url + base(), 'POST', as(W.A), body);
    const v3 = (extra: object = {}) => ({ ...depositBody(fake, D1, []), wrap: v2.delegation.wrap, mandateVersion: 3, mode: 'plan', ownerEncKeyFp: FP, ...extra });

    test('runtime v2 : srd2 + mandat v3 (compte v5 ou v4) → 201, empreinte servie avec le mandat', async () => {
        runtimeV2();
        accountV5();
        await start();
        const r = await post(v3());
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ mandateVersion: 3, mode: 'plan' });
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ mandateVersion: 3, ownerEncKeyFp: FP, ownerRsaSpkiHex: null });
        const m = await call(server.url + `${base()}/${D1}/mandate`, 'GET', as(W.B));
        expect(m).toMatchObject({ status: 200, body: { version: 3, mode: 'plan', ownerEncKeyFp: FP, ownerRsaSpkiHex: null } });
    });

    test('runtime v2 : srd1 ou mandat v1 / v2 → 400 delegation_invalid', async () => {
        runtimeV2();
        await start();
        expect((await post({ ...depositBody(fake, D1, []) })).body).toEqual({ error: 'delegation_invalid' });
        expect((await post(v3({ wrap: depositBody(fake, D1, []).wrap }))).body).toEqual({ error: 'delegation_invalid' });
        const { ownerEncKeyFp: _fp, ...noFp } = v3();
        expect((await post({ ...noFp, mandateVersion: 2, ownerRsaSpkiHex: RSA_FP })).body).toEqual({ error: 'delegation_invalid' });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test('runtime v1 : compte v5 → 409 runtime_update_required ; srd2 ou mandat v3 → 400', async () => {
        await start();
        expect((await post(v3())).body).toEqual({ error: 'delegation_invalid' });
        expect((await post(v3({ wrap: depositBody(fake, D1, []).wrap }))).body).toEqual({ error: 'delegation_invalid' });
        accountV5();
        const r = await post(depositBody(fake, D1, []));
        expect(r).toMatchObject({ status: 409, body: { error: 'runtime_update_required' } });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test('forme : ownerEncKeyFp seulement en v3, ownerRsaSpkiHex seulement en v2, mode en v2 et v3', async () => {
        runtimeV2();
        await start();
        const bad = [
            v3({ ownerEncKeyFp: undefined }),
            v3({ ownerRsaSpkiHex: RSA_FP }),
            v3({ mode: undefined }),
            v3({ ownerEncKeyFp: FP.toUpperCase() }),
            { ...depositBody(fake, D1, []), mandateVersion: 2, mode: 'plan', ownerRsaSpkiHex: RSA_FP, ownerEncKeyFp: FP },
            v3({ wrap: 'srd3.' + v2.delegation.wrap.slice(5) }),
        ];
        for (const body of bad) expect((await post(JSON.parse(JSON.stringify(body)))).body).toEqual({ error: 'delegation_invalid' });
    });
});

describe('dépôt de délégation (03 §7.1)', () => {
    test('dépôt valide : 201, wrapHash calculé, une seule délégation active, runtime notifié', async () => {
        await start();
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'thread', ref: W.T1, version: 1 }]));
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ delegationId: D1, status: 'active', entryCount: 1 });
        const row = fake.rows('aiRuntimeDelegation')[0];
        expect(row.activeKey).toBe(`${W.A}:${W.R1}`);
        expect(typeof row.wrapHash).toBe('string');
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'delegation.updated', userId: W.A, delegationId: D1 } });
    });

    test.each([['org'], ['ai'], ['dm'], ['support'], ['account'], ['identity']])('kind « %s » refusé (liste blanche)', async (kind) => {
        await start();
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind, ref: W.O1, version: 1 }]));
        expect(r.status).toBe(403);
        expect(r.body).toEqual({ error: 'delegation_entry_forbidden' });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test("clé d'un salon d'une AUTRE org (même détenue) refusée", async () => {
        await start();
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'thread', ref: W.T3, version: 1 }]));
        expect(r.body).toEqual({ error: 'delegation_entry_forbidden' });
    });

    test('clé non détenue (salon privé d’un autre membre) refusée', async () => {
        await start();
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'thread', ref: W.TP, version: 1 }]));
        expect(r.body).toEqual({ error: 'delegation_entry_forbidden' });
    });

    test("conversation d'un autre utilisateur refusée", async () => {
        await start();
        fake.seed('aiChatSession', { id: 'conv-b', userId: W.B, orgId: W.O1, regime: 'runtime' });
        fake.seed('aiConversationKey', { sessionId: 'conv-b', userId: W.B, encryptedKey: 'x' });
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'conv', ref: 'conv-b', version: 1 }]));
        expect(r.body).toEqual({ error: 'delegation_entry_forbidden' });
    });

    test('durée, horloge et forme contrôlées (09 §1)', async () => {
        await start({ maxDelegationDays: 1 });
        const tooLong = depositBody(fake, D1, []);
        expect((await call(server.url + base(), 'POST', as(W.A), tooLong)).body).toEqual({ error: 'delegation_invalid' });
        const tooShort = { ...depositBody(fake, D1, []), exp: depositBody(fake, D1, []).iat + 600 };
        expect((await call(server.url + base(), 'POST', as(W.A), tooShort)).body).toEqual({ error: 'delegation_invalid' });
        const skewed = depositBody(fake, D1, []);
        const old = { ...skewed, iat: skewed.iat - 1000, exp: skewed.iat - 1000 + 3600 };
        expect((await call(server.url + base(), 'POST', as(W.A), old)).body).toEqual({ error: 'delegation_invalid' });
        const badWrap = { ...depositBody(fake, D1, []), exp: depositBody(fake, D1, []).iat + 3600, wrap: 'srd2.x.y' };
        expect((await call(server.url + base(), 'POST', as(W.A), badWrap)).body).toEqual({ error: 'delegation_invalid' });
        const ok = { ...depositBody(fake, D1, []), exp: depositBody(fake, D1, []).iat + 86_400 };
        expect((await call(server.url + base(), 'POST', as(W.A), ok)).status).toBe(201);
    });

    test('politique : mode runtime désactivé ou membre non autorisé → delegation_not_allowed', async () => {
        await start({ enabled: false });
        expect((await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []))).body).toEqual({ error: 'delegation_not_allowed' });
        await server.close();
        await start({ allowedMembers: [W.B] });
        expect((await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []))).body).toEqual({ error: 'delegation_not_allowed' });
    });

    test("runtime d'une autre org, ou pas de runtime actif → runtime_unavailable", async () => {
        await start();
        const other = { ...depositBody(fake, D1, []), runtimeId: W.R2 };
        expect((await call(server.url + base(), 'POST', as(W.A), other)).body).toEqual({ error: 'runtime_unavailable' });
        fake.rows('aiRuntime')[0].status = 'revoked';
        fake.rows('aiRuntime')[0].activeOrgId = null;
        expect((await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []))).body).toEqual({ error: 'runtime_unavailable' });
    });

    test("un non-membre de l'org ne dépose rien", async () => {
        await start();
        expect((await call(server.url + base(), 'POST', as(W.C), depositBody(fake, D1, []))).status).toBe(403);
    });

    test('un nouveau dépôt remplace atomiquement le précédent et emmène les autorisations', async () => {
        await start();
        await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'thread', ref: W.T1, version: 1 }]));
        fake.seed('aiChatSession', { id: 'conv-a', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1 });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1,
            delegationId: D1, expiresAt: new Date(fake.now().getTime() + 1000),
        });
        fake.advance(1000);
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D2, [{ kind: 'thread', ref: W.T2, version: 1 }]));
        expect(r.status).toBe(201);
        const active = fake.rows('aiRuntimeDelegation').filter((d) => d.status === 'active');
        expect(active.map((d) => d.id)).toEqual([D2]);
        expect(fake.rows('aiRuntimeDelegation').find((d) => d.id === D1)?.status).toBe('superseded');
        expect(fake.rows('aiRuntimeDelegationEntry').every((e) => e.delegationId === D2)).toBe(true);
        const auth = fake.rows('aiSessionAuthorization')[0];
        expect(auth.delegationId).toBe(D2);
        expect((auth.expiresAt as Date).getTime()).toBe((fake.rows('aiRuntimeDelegation').find((d) => d.id === D2)?.expiresAt as Date).getTime());
    });

    test("M1 : membre parti entre la pré-vérification et la transaction → refus, rien d'écrit", async () => {
        await start();
        fake.beforeTransaction = (db) => {
            db.setTable('orgMember', db.rows('orgMember').filter((m) => m.userId !== W.A || m.organizationId !== W.O1));
        };
        const r = await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []));
        expect(r.body).toEqual({ error: 'forbidden' });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test('limite de 10 dépôts par heure', async () => {
        await start();
        for (let i = 0; i < 10; i++) {
            const id = `${String(i).padStart(8, '0')}-e5f6-4a7b-8c9d-0e1f2a3b4c5d`;
            expect((await call(server.url + base(), 'POST', as(W.A), depositBody(fake, id, []))).status).toBe(201);
        }
        expect((await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []))).body).toEqual({ error: 'rate_limited' });
    });
});

describe('état, clés manquantes, entrées (03 §7.2)', () => {
    test('GET /current et /current/missing', async () => {
        await start();
        expect((await call(server.url + base() + '/current', 'GET', as(W.A))).body).toEqual({ delegation: null });
        expect((await call(server.url + base() + '/current/missing', 'GET', as(W.A))).status).toBe(404);
        await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'thread', ref: W.T1, version: 1 }]));
        const cur = await call(server.url + base() + '/current', 'GET', as(W.A));
        expect(cur.body).toMatchObject({ delegation: { delegationId: D1, entryCount: 1, status: 'active' } });
        const missing = await call(server.url + base() + '/current/missing', 'GET', as(W.A));
        // T2 (salon de S1) et S1 v1 ; ni T3 (autre org) ni TP (non détenu).
        expect(missing.body).toEqual([
            { kind: 'thread', ref: W.T2, version: 1 },
            { kind: 'space', ref: W.S1, version: 1 },
        ]);
    });

    test("ajout d'entrées : propriétaire seulement, mêmes contrôles", async () => {
        await start();
        await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []));
        const url = server.url + base() + `/${D1}/entries`;
        const entry = (kind: string, ref: string) => ({ entries: [{ kind, ref, version: 1, ciphertext: sre1(ref) }] });
        expect((await call(url, 'POST', as(W.B), entry('thread', W.T1))).status).toBe(404);
        expect((await call(url, 'POST', as(W.A), entry('dm', 'x'))).body).toEqual({ error: 'delegation_entry_forbidden' });
        const ok = await call(url, 'POST', as(W.A), entry('thread', W.T1));
        expect(ok.status).toBe(201);
        expect(ok.body).toEqual({ added: 1 });
        expect(recorded.notifications.some((n) => n.event.type === 'delegation.entries_added')).toBe(true);
    });

    test('une entrée ajoutée réveille la conversation qui l’attendait (awaiting_key → queued)', async () => {
        await start();
        await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, []));
        fake.seed('aiChatSession', { id: 'conv-a', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'awaiting_key', awaitingKey: `thread:${W.T2}` });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1,
            delegationId: D1, expiresAt: new Date(fake.now().getTime() + 86_400_000),
        });
        await call(server.url + base() + `/${D1}/entries`, 'POST', as(W.A), { entries: [{ kind: 'thread', ref: W.T2, version: 1, ciphertext: sre1() }] });
        const s = fake.rows('aiChatSession').find((r) => r.id === 'conv-a');
        expect(s?.status).toBe('queued');
        expect(s?.awaitingKey).toBeNull();
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'conversation.wake', sessionId: 'conv-a', authId: 'auth-a', reason: 'keys' } });
    });
});

describe('révocations et mandat (03 §7.3, §8, §10)', () => {
    async function withRuntimeConversation() {
        await call(server.url + base(), 'POST', as(W.A), depositBody(fake, D1, [{ kind: 'thread', ref: W.T1, version: 1 }]));
        fake.seed('aiChatSession', { id: 'conv-a', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', leaseHolder: W.R1, leaseEpoch: 4, encryptionScheme: 'conv-gcm1-v1' });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1,
            delegationId: D1, expiresAt: new Date(fake.now().getTime() + 86_400_000),
        });
    }

    test('révocation par l’utilisateur : délégation révoquée, conversation repassée en local, bail clos', async () => {
        await start();
        await withRuntimeConversation();
        const r = await call(server.url + base() + '/current', 'DELETE', as(W.A));
        expect(r.body).toEqual({ revoked: [D1] });
        const d = fake.rows('aiRuntimeDelegation')[0];
        expect(d).toMatchObject({ status: 'revoked', activeKey: null, revokedReason: 'user_revoked' });
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
        const s = fake.rows('aiChatSession').find((x) => x.id === 'conv-a');
        expect(s).toMatchObject({ regime: 'client', status: 'idle', runtimeId: null, leaseHolder: null, leaseEpoch: 5, encryptionScheme: 'conv-gcm1-v1' });
        expect(fake.rows('aiSessionAuthorization')[0]).toMatchObject({ activeSessionId: null });
        const types = recorded.notifications.map((n) => n.event.type);
        expect(types).toContain('conversation.revoked');
        expect(types).toContain('delegation.revoked');
        // Q13 = A (L03c) : liste de révocation des tickets du runtime alimentée.
        expect(types[types.length - 1]).toBe('user.revoked');
    });

    test('révocation admin : membre sans ORG_AI refusé, propriétaire autorisé', async () => {
        await start();
        await withRuntimeConversation();
        expect((await call(server.url + base() + `/${D1}`, 'DELETE', as(W.B))).body).toEqual({ error: 'forbidden' });
        expect((await call(server.url + base(W.O2) + `/${D1}`, 'DELETE', as(W.C))).body).toEqual({ error: 'not_found' });
        const r = await call(server.url + base() + `/${D1}`, 'DELETE', as(W.A));
        expect(r.body).toEqual({ revoked: true });
        expect(fake.rows('aiRuntimeDelegation')[0].revokedReason).toBe('admin_revoked');
    });

    test('R2 : révocation admin de toutes les délégations de l’org, jamais celles d’une autre org', async () => {
        await start();
        await withRuntimeConversation();
        const D_O2 = 'c1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
        fake.seed('aiRuntimeDelegation', {
            id: D_O2, userId: W.A, orgId: W.O2, runtimeId: W.R2, scope: 'org', issuedAt: fake.now(),
            expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
            status: 'active', activeKey: `${W.A}:${W.R2}`,
        });
        expect((await call(server.url + base(), 'DELETE', as(W.B))).body).toEqual({ error: 'forbidden' });
        expect((await call(server.url + base(), 'DELETE', as(W.A))).body).toEqual({ revoked: [D1] });
        expect(fake.rows('aiRuntimeDelegation').find((d) => d.id === D_O2)?.status).toBe('active');
        expect(fake.rows('aiChatSession').find((x) => x.id === 'conv-a')?.regime).toBe('client');
    });

    test("mandat public : membre de l'org oui, autre org non, jamais l'enveloppe", async () => {
        await start();
        await withRuntimeConversation();
        const r = await call(server.url + base() + `/${D1}/mandate`, 'GET', as(W.B));
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ delegationId: D1, userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', certificate: { v: 1 } });
        expect(JSON.stringify(r.body)).not.toContain('srd1.');
        expect((await call(server.url + base(W.O2) + `/${D1}/mandate`, 'GET', as(W.C))).status).toBe(404);
        expect((await call(server.url + base() + `/${D1}/mandate`, 'GET', as(W.C))).status).toBe(403);
    });
});

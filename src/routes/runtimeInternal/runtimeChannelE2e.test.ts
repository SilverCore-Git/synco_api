import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { generateKeyPairSync, sign, type KeyObject } from 'crypto';
import { rt1EnvelopeBytes } from '@/services/aiRuntime/conversationE2ee.js';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, makeTestDeps, type Recorded } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { inboxDepositLimiter, pushLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { checkSessionAuthorization, createRuntimeChannelAuth } from '@/services/aiRuntime/runtimeAuth.js';
import { RuntimeNonceCache } from '@/services/aiRuntime/runtimeRequestSigning.js';
import { readOrgRuntimePolicy } from '@/services/aiRuntime/runtimePolicy.js';
import { onOrgAiStateChanged, onUserBanned } from '@/services/aiRuntime/runtimePolicyEnforcement.js';
import {
    fakeDbRuntimeStore,
    runtimeKey,
    signedRequest,
    startProductionLikeChannel,
    type ChannelServer,
} from '@/services/aiRuntime/runtimeChannelE2eKit.js';
import type { ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { createRuntimeInternalRouter } from './index.js';
import { createRuntimeChannelRouter } from './runtime.js';
import { createRuntimeDelegationsRouter } from './delegations.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// Canal interne de BOUT EN BOUT (L03b) : requêtes réellement signées (Ed25519, 04 §2), VRAIS
// middlewares de L02 (`createRuntimeChannelAuth` : signature, anti-rejeu, module IA, second verrou
// 04 §3.2) et routes de L03 composées comme en production (`createRuntimeInternalRouter`,
// runtimeInternal/index.ts), montées sur /api/runtime/v1 avant tout analyseur de corps. Le second
// verrou et les routes lisent la même base en mémoire. Rejoue les scénarios clés de
// runtimeChannelL03.test.ts (qui, lui, remplace le second verrou par un garde permissif).

const R1_KEY = runtimeKey(0x11);
const R2_KEY = runtimeKey(0x12);
const DA = 'deleg-a';
const DB_ = 'deleg-b';
const DA2 = 'deleg-a-o2';
const DAY = 86_400_000;

let fake: FakeDb;
let server: ChannelServer;
let recorded: Recorded;
let deps: ConversationDeps;
const executed: Array<{ orgId: string; userId: string }> = [];
let category = '';

const tools: ToolSpec[] = [
    {
        name: 'list_things', description: 'test', parameters: z.object({}), category: 'server', mutating: false,
        execute: async (ctx) => {
            executed.push({ orgId: ctx.orgId, userId: ctx.userId });
            return { ok: true, data: { items: [] } };
        },
    },
    {
        name: 'delete_everything', description: 'interdit', parameters: z.object({}), category: 'server', mutating: true,
        execute: async (ctx) => {
            executed.push({ orgId: ctx.orgId, userId: ctx.userId });
            return { ok: true, data: null };
        },
    },
];

const RUNTIME_POLICY = { enabled: true, members: 'all', toolPolicy: { delete_everything: 'deny' } };

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    inboxDepositLimiter.reset();
    pushLimiter.reset();
    executed.length = 0;
    for (const o of fake.rows('organization')) o.activeModules = { ai: true, aiConfig: { runtime: { ...RUNTIME_POLICY } } };
    fake.rows('aiRuntime').find((r) => r.id === W.R1)!.sigPublicKey = R1_KEY.publicB64u;
    fake.rows('aiRuntime').find((r) => r.id === W.R2)!.sigPublicKey = R2_KEY.publicB64u;
    const exp = new Date(fake.now().getTime() + DAY);
    for (const [id, userId, orgId, runtimeId] of [[DA, W.A, W.O1, W.R1], [DB_, W.B, W.O1, W.R1], [DA2, W.A, W.O2, W.R2]] as const) {
        fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
            id, userId, orgId, runtimeId, scope: 'org', issuedAt: fake.now(), expiresAt: exp, wrap: `srd1.${id}.x`,
            mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${userId}:${runtimeId}`,
        });
    }
    for (const [kind, ref] of [['thread', W.T1], ['space', W.S1], ['thread', W.T3]] as const) {
        fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind, ref, version: 1, ciphertext: sre1(ref), writtenBy: 'client' });
    }
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DA2, kind: 'thread', ref: W.T3, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    for (const [id, userId, orgId, runtimeId, delegationId, authId] of [
        ['conv-a', W.A, W.O1, W.R1, DA, 'auth-a'],
        ['conv-b', W.B, W.O1, W.R1, DB_, 'auth-b'],
        ['conv-a2', W.A, W.O2, W.R2, DA2, 'auth-a2'],
    ] as const) {
        fake.seed('aiChatSession', {
            id, userId, orgId, regime: 'runtime', runtimeId, status: 'idle', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('titre'), rev: 3,
        });
        fake.seed('aiSessionAuthorization', { id: authId, sessionId: id, activeSessionId: id, userId, orgId, runtimeId, delegationId, expiresAt: exp });
    }
    category = String(fake.seed('category', { organizationId: W.O1 }).id);

    const t = makeTestDeps(fake, { tools, featurePolicy: allowAutonomy });
    const auth = createRuntimeChannelAuth({
        store: fakeDbRuntimeStore(fake, t.deps),
        isEnabled: () => true,
        now: () => Math.floor(fake.now().getTime() / 1000),
        nonceCache: new RuntimeNonceCache(),
        ipFailuresPerMinute: 10_000,
        runtimeRatePerSec: 10_000,
        runtimeBurst: 10_000,
        isAutonomyPermitted: async () => true,
    });
    // Routes de L03 avec le VRAI second verrou ; politique lue dans la base comme le second verrou.
    deps = { ...t.deps, sessionAuthorization: auth.requireSessionAuthorization, readPolicy: async (c) => {
        const p = readOrgRuntimePolicy(c);
        return { ...p, toolPolicy: { ...p.toolPolicy, create_thread: 'auto', create_file: 'auto' } };
    } };
    recorded = t.recorded;
    server = await startProductionLikeChannel(createRuntimeInternalRouter({
        runtime: createRuntimeChannelRouter(undefined, auth.requireSessionAuthorization),
        delegations: createRuntimeDelegationsRouter(deps),
        conversations: createRuntimeConversationsRouter(deps),
        e2ee: createRuntimeE2eeRouter(deps),
    }, auth.guards));
});

afterEach(async () => {
    await server.close();
});

interface Caller { runtimeId: string; key: KeyObject; authId?: string }
const R1A: Caller = { runtimeId: W.R1, key: R1_KEY.key, authId: 'auth-a' };
const R1: Caller = { runtimeId: W.R1, key: R1_KEY.key };

async function send(who: Caller, method: string, path: string, body?: unknown, opts: { nonce?: string; tamper?: (h: Record<string, string>) => void } = {}) {
    const full = `/api/runtime/v1${path}`;
    const req = signedRequest({ method, path: full, body, runtimeId: who.runtimeId, key: who.key, authId: who.authId, timestamp: Math.floor(fake.now().getTime() / 1000), nonce: opts.nonce });
    opts.tamper?.(req.headers);
    const res = await fetch(`${server.url}${full}`, { method, headers: req.headers, body: method === 'GET' || method === 'HEAD' ? undefined : req.body });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as unknown, nonce: req.nonce };
}

async function lease(who: Caller = R1A, sessionId = 'conv-a'): Promise<number> {
    const r = await send(who, 'POST', `/conversations/${sessionId}/lease`, {});
    expect(r.status).toBe(200);
    return (r.body as { leaseEpoch: number }).leaseEpoch;
}

describe('signature réelle (04 §2.3) devant les routes de L03', () => {
    test('requête signée valide : conversation chiffrée servie', async () => {
        const r = await send(R1A, 'GET', '/conversations/conv-a');
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ id: 'conv-a', rev: 3, encryptionScheme: 'conv-gcm1-v1' });
    });

    test('sans signature, signature d’une autre clé, corps altéré, rejeu → refusé avant toute route', async () => {
        const raw = await fetch(`${server.url}/api/runtime/v1/conversations/conv-a`);
        expect([raw.status, await raw.json()]).toEqual([401, { error: 'rt_sig_missing' }]);
        expect((await send({ ...R1A, key: R2_KEY.key }, 'GET', '/conversations/conv-a')).body).toEqual({ error: 'rt_sig_invalid' });
        const ok = await send(R1A, 'GET', '/e2ee/members/keys');
        expect(ok.status).toBe(200);
        expect((await send(R1A, 'GET', '/e2ee/members/keys', undefined, { nonce: ok.nonce })).body).toEqual({ error: 'rt_replay' });
        // L'autorisation fait partie des octets signés : la remplacer invalide la signature.
        expect((await send(R1A, 'GET', '/conversations/conv-b', undefined, { tamper: (h) => { h['x-synco-auth'] = 'auth-b'; } })).body)
            .toEqual({ error: 'rt_sig_invalid' });
    });

    test('route S+A sans x-synco-auth → auth_invalid ; route inconnue → 404 seulement après signature', async () => {
        expect((await send(R1, 'GET', '/conversations/conv-a')).body).toEqual({ error: 'auth_invalid' });
        expect((await send(R1, 'GET', '/e2ee/members/keys')).body).toEqual({ error: 'auth_invalid' });
        expect((await send(R1, 'POST', '/e2ee/threads', {})).body).toEqual({ error: 'auth_invalid' });
        expect((await send(R1A, 'GET', '/e2ee/dm/x/messages')).status).toBe(404);
    });
});

describe('périmètre derrière le vrai second verrou (03 §4)', () => {
    test("lecture hors org : salon d'une autre org (clé pourtant déléguée) → out_of_scope", async () => {
        expect((await send(R1A, 'GET', `/e2ee/threads/${W.T3}/messages`)).body).toEqual({ error: 'out_of_scope' });
    });

    test("autorisation d'un autre runtime / d'une autre org présentée → auth_invalid", async () => {
        expect((await send({ runtimeId: W.R2, key: R2_KEY.key, authId: 'auth-a' }, 'GET', '/conversations/conv-a')).body).toEqual({ error: 'auth_invalid' });
        expect((await send({ runtimeId: W.R1, key: R1_KEY.key, authId: 'auth-a2' }, 'GET', `/e2ee/threads/${W.T3}/messages`)).body).toEqual({ error: 'auth_invalid' });
    });

    test("sessionId d'URL différent de celui de l'autorisation → out_of_scope (lecture, bail, outils)", async () => {
        for (const [m, p, b] of [
            ['GET', '/conversations/conv-b', undefined],
            ['GET', '/conversations/conv-b/inbox', undefined],
            ['POST', '/conversations/conv-b/lease', {}],
            ['POST', '/conversations/conv-b/tools/list_things/execute', { leaseEpoch: 0 }],
        ] as const) {
            expect([p, (await send(R1A, m, p, b)).body]).toEqual([p, { error: 'out_of_scope' }]);
        }
        expect(executed).toHaveLength(0);
    });

    test('salon dans le périmètre : messages servis', async () => {
        const r = await send(R1A, 'GET', `/e2ee/threads/${W.T1}/messages?limit=2`);
        expect(r.status).toBe(200);
        expect((r.body as { messages: unknown[] }).messages).toHaveLength(2);
    });
});

describe('autorisation ou délégation expirée/révoquée : bloquée par le second verrou (mesure 6)', () => {
    const routes: Array<[string, string, unknown?]> = [
        ['GET', '/conversations/conv-a'],
        ['POST', '/conversations/conv-a/lease', {}],
        ['POST', '/conversations/conv-a/tools/list_things/execute', { leaseEpoch: 0 }],
        ['GET', `/e2ee/threads/${W.T1}/messages`],
        ['POST', '/e2ee/threads', { leaseEpoch: 0, name: 'x', type: 'text', index: 0, categoryId: 'c0000000000' }],
        ['POST', `/delegations/${DA}/entries`, { entries: [] }],
    ];
    const expectAll = async (code: string) => {
        for (const [m, p, b] of routes) {
            const r = await send(R1A, m, p, b);
            expect([p, r.status, r.body]).toEqual([p, 403, { error: code }]);
        }
        expect(executed).toHaveLength(0);
        expect(fake.rows('thread').filter((t) => t.name === 'x')).toHaveLength(0);
    };
    const authA = () => fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!;
    const delegA = () => fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!;

    test('autorisation révoquée', async () => {
        Object.assign(authA(), { revokedAt: fake.now(), activeSessionId: null });
        await expectAll('auth_revoked');
    });

    test('autorisation expirée', async () => {
        authA().expiresAt = new Date(fake.now().getTime() - 1);
        await expectAll('auth_expired');
    });

    test('délégation révoquée, puis expirée sans balayage', async () => {
        Object.assign(delegA(), { status: 'revoked', activeKey: null });
        await expectAll('delegation_revoked');
        Object.assign(delegA(), { status: 'active', expiresAt: new Date(fake.now().getTime() - 1) });
        await expectAll('delegation_expired');
    });

    test("utilisateur parti de l'org", async () => {
        fake.setTable('orgMember', fake.rows('orgMember').filter((m) => !(m.userId === W.A && m.organizationId === W.O1)));
        await expectAll('auth_invalid');
    });

    test('membre retiré des membres autorisés : refusé tout de suite, puis délégation révoquée (M2)', async () => {
        fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = {
            ai: true, aiConfig: { runtime: { ...RUNTIME_POLICY, members: 'list', memberIds: [W.B] } },
        };
        await expectAll('auth_invalid');
        await onOrgAiStateChanged(W.O1, deps);
        expect(delegA()).toMatchObject({ status: 'revoked', revokedReason: 'member_not_allowed' });
        const list = (await send(R1, 'GET', '/delegations')).body as Array<{ delegationId: string }>;
        expect(list.map((d) => d.delegationId)).toEqual([DB_]);
        expect((await send({ ...R1, authId: 'auth-b' }, 'GET', '/conversations/conv-b')).status).toBe(200);
    });

    test('utilisateur banni de la plateforme : refusé tout de suite, puis toutes ses délégations révoquées (Q17 = C)', async () => {
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = fake.now();
        await expectAll('auth_invalid');
        await onUserBanned(W.A, deps);
        // Ses délégations dans TOUTES ses orgs ; B intact.
        expect([DA, DA2, DB_].map((id) => {
            const d = fake.rows('aiRuntimeDelegation').find((x) => x.id === id)!;
            return [id, d.status, d.revokedReason ?? null];
        })).toEqual([[DA, 'revoked', 'user_banned'], [DA2, 'revoked', 'user_banned'], [DB_, 'active', null]]);
        expect(fake.rows('aiChatSession').find((x) => x.id === 'conv-a')).toMatchObject({ regime: 'client' });
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'delegation.revoked', userId: W.A, delegationId: DA, reason: 'user_banned' } });
        const list = (await send(R1, 'GET', '/delegations')).body as Array<{ delegationId: string }>;
        expect(list.map((d) => d.delegationId)).toEqual([DB_]);
        expect((await send({ ...R1, authId: 'auth-b' }, 'GET', '/conversations/conv-b')).status).toBe(200);
    });

    test('org bannie ou module IA coupé → ai_disabled, même sur une route S', async () => {
        fake.rows('organization').find((o) => o.id === W.O1)!.bannedAt = fake.now();
        expect((await send(R1A, 'GET', '/conversations/conv-a')).body).toEqual({ error: 'ai_disabled' });
        expect((await send(R1, 'GET', '/delegations')).body).toEqual({ error: 'ai_disabled' });
        fake.rows('organization').find((o) => o.id === W.O1)!.bannedAt = null;
        ((fake.rows('organization').find((o) => o.id === W.O1)!.activeModules) as Record<string, unknown>).ai = false;
        expect((await send(R1, 'GET', '/delegations')).body).toEqual({ error: 'ai_disabled' });
    });
});

describe('second verrou seul, sur la même base (défaut d’intégration corrigé par L03b)', () => {
    // Le second verrou comparait les expirations à des secondes TRONQUÉES (deps.now()) quand le
    // contrôle métier de L03 compare à la milliseconde : une autorisation ou une délégation expirée
    // depuis moins d'une seconde passait le second verrou (seul L03 la bloquait).
    const check = () => checkSessionAuthorization(
        { store: fakeDbRuntimeStore(fake, deps), now: () => Math.floor(fake.now().getTime() / 1000), isAutonomyPermitted: async () => true },
        { runtimeId: W.R1, orgId: W.O1 }, 'auth-a', undefined,
    );

    test('valide → contexte issu de la base', async () => {
        expect(await check()).toMatchObject({ ok: true, context: { userId: W.A, sessionId: 'conv-a', delegationId: DA } });
    });

    test('utilisateur banni, délégation encore active → auth_invalid (Q17 = C)', async () => {
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = fake.now();
        expect(await check()).toEqual({ ok: false, code: 'auth_invalid' });
    });

    test('autorisation ou délégation expirée depuis moins d’une seconde → refusée', async () => {
        fake.advance(500);
        const past = new Date(fake.now().getTime() - 1);
        fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!.expiresAt = past;
        expect(await check()).toEqual({ ok: false, code: 'auth_expired' });
        fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!.expiresAt = new Date(fake.now().getTime() + DAY);
        fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!.expiresAt = past;
        expect(await check()).toEqual({ ok: false, code: 'delegation_expired' });
    });
});

describe('bail et outils derrière le vrai second verrou', () => {
    test('deux prises de bail concurrentes : une seule réussit', async () => {
        const [a, b] = await Promise.all([
            send(R1A, 'POST', '/conversations/conv-a/lease', {}),
            send(R1A, 'POST', '/conversations/conv-a/lease', {}),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        expect([a.body, b.body]).toContainEqual({ error: 'lease_conflict' });
    });

    test('outil exécuté pour l’utilisateur DE L’AUTORISATION avec le bail courant ; deny → tool_denied_by_policy', async () => {
        const epoch = await lease();
        expect((await send(R1A, 'POST', '/conversations/conv-a/tools/list_things/execute', { leaseEpoch: epoch, args: {} })).body)
            .toEqual({ ok: true, data: { items: [] } });
        expect(executed).toEqual([{ orgId: W.O1, userId: W.A }]);
        expect((await send(R1A, 'POST', '/conversations/conv-a/tools/delete_everything/execute', { leaseEpoch: epoch })).body)
            .toEqual({ error: 'tool_denied_by_policy' });
        expect((await send(R1A, 'POST', '/conversations/conv-a/tools/list_things/execute', { leaseEpoch: epoch + 1 })).body)
            .toEqual({ error: 'lease_conflict' });
        expect(executed).toHaveLength(1);
    });

    test('écriture conditionnée de l’historique et dépôt de boîte, signés de bout en bout', async () => {
        const epoch = await lease();
        expect((await send(R1A, 'POST', '/conversations/conv-a/inbox', { t: 'message', id: 'msg-1', content: gcm1('u'), createdAt: '2026-11-18T10:00:00Z' })).status).toBe(201);
        const w = await send(R1A, 'PUT', '/conversations/conv-a/transcript', {
            leaseEpoch: epoch, baseRev: 3, messages: [encMessage('m1'), encMessage('msg-1')], status: 'idle', pendingToolCall: null, consumedInbox: ['msg-1'],
        });
        expect(w.body).toEqual({ rev: 4 });
    });
});

describe('écritures E2EE (L03b) derrière le vrai second verrou', () => {
    test('salon créé pour A (clés rt1:<délégation de A>), puis entrée ajoutée à SA délégation seulement', async () => {
        const epoch = await lease();
        const r = await send(R1A, 'POST', '/e2ee/threads', {
            leaseEpoch: epoch, name: 'Projets', type: 'text', index: 0, categoryId: category,
            keys: [{ userId: W.A, encryptedKey: 'sealed-a' }, { userId: W.B, encryptedKey: 'sealed-b' }],
        });
        expect(r.status).toBe(201);
        const threadId = (r.body as { id: string }).id;
        expect(fake.rows('threadKey').filter((k) => k.threadId === threadId).map((k) => k.creatorId)).toEqual([`rt1:${DA}`, `rt1:${DA}`]);
        const entry = { entries: [{ kind: 'thread', ref: threadId, version: 1, ciphertext: sre1(threadId) }] };
        expect((await send(R1A, 'POST', `/delegations/${DA}/entries`, entry)).status).toBe(201);
        expect((await send({ ...R1, authId: 'auth-b' }, 'POST', `/delegations/${DB_}/entries`, entry)).body).toEqual({ error: 'forbidden' });
        expect((await send(R1A, 'POST', `/delegations/${DB_}/entries`, entry)).body).toEqual({ error: 'out_of_scope' });
    });

    test('Q11 = B : salon créé sans enveloppe, puis enveloppe rt1 posée une fois par la délégation créatrice', async () => {
        const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const jwk = pair.publicKey.export({ format: 'jwk' });
        fake.rows('aiRuntime').find((r) => r.id === W.R1)!.cskPublicKey = `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
        const epoch = await lease();
        const created = await send(R1A, 'POST', '/e2ee/threads', {
            leaseEpoch: epoch, name: 'Signé', type: 'text', index: 0, categoryId: category,
            keys: [{ userId: W.A, encryptedKey: 'sealed-a' }, { userId: W.B, encryptedKey: 'sealed-b' }],
        });
        const threadId = (created.body as { id: string }).id;
        const commitment = Buffer.alloc(32, 5).toString('base64');
        const env = (delegationId: string, leaseEpoch = epoch) => ({
            leaseEpoch, ctx: `thread:${threadId}`, version: 1, commitment,
            signature: sign('sha256', Buffer.from(rt1EnvelopeBytes(`thread:${threadId}`, 1, commitment, delegationId)), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64'),
        });
        const path = `/e2ee/threads/${threadId}/key-envelope`;
        // Sans autorisation : refusé par le second verrou ; autorisation de B : pas sa délégation.
        expect((await send(R1, 'POST', path, env(DA))).body).toEqual({ error: 'auth_invalid' });
        const epochB = await lease({ ...R1, authId: 'auth-b' }, 'conv-b');
        expect((await send({ ...R1, authId: 'auth-b' }, 'POST', path, env(DB_, epochB))).body).toEqual({ error: 'forbidden' });
        expect(await send(R1A, 'POST', path, env(DA))).toMatchObject({ status: 200, body: { threadId, updated: 2 } });
        expect(fake.rows('threadKey').filter((k) => k.threadId === threadId).map((k) => [k.creatorId, k.commitment])).toEqual([[`rt1:${DA}`, commitment], [`rt1:${DA}`, commitment]]);
        // Utilisateur banni entre-temps : plus rien (Q17).
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = fake.now();
        expect((await send(R1A, 'POST', path, env(DA))).body).toEqual({ error: 'auth_invalid' });
    });

    test('envoi CDN : espace de l’org délégué → ticket ; au nom de A, org forcée', async () => {
        const epoch = await lease();
        const r = await send(R1A, 'POST', '/e2ee/cdn/uploads', {
            leaseEpoch: epoch, workspaceId: W.S1, fileName: 'a.md', size: 10, partSize: 26, encryptedFileKey: 'k', keyVersion: 1, iv: 'v2:10:AAAAAAAAAAA=',
        });
        expect(r.status).toBe(201);
        expect(recorded.uploads.map((u) => [u.userId, u.input.orgId, u.input.workspaceId])).toEqual([[W.A, W.O1, W.S1]]);
    });
});

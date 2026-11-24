import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, call, makeTestDeps, startChannelApp, type Recorded, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { inboxDepositLimiter, pushLimiter, pushOnceLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeDelegationsRouter } from './delegations.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// Canal interne, routes de L03 (synco_ai_runtime/docs/plan/04 §3.2, §4, 07 §4, 08) — sans base.
// Le second verrou de L02 est remplacé par un garde PERMISSIF (conversationTestApp.ts) : chaque
// refus ci-dessous est donc produit par la logique métier de L03 seule.

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;
const executed: Array<{ orgId: string; userId: string; args: unknown }> = [];

const DA = 'deleg-a';
const DB_ = 'deleg-b';
const DA2 = 'deleg-a-o2';
const DAY = 86_400_000;

const tools: ToolSpec[] = [
    {
        name: 'list_things', description: 'test', parameters: z.object({ q: z.string().optional() }), category: 'server', mutating: false,
        execute: async (ctx) => {
            executed.push({ orgId: ctx.orgId, userId: ctx.userId, args: ctx.args });
            return { ok: true, data: { items: [] } };
        },
    },
    { name: 'search_messages', description: 'client', parameters: z.object({}), category: 'client', mutating: false },
    {
        name: 'delete_everything', description: 'interdit par la politique', parameters: z.object({}), category: 'server', mutating: true,
        execute: async (ctx) => {
            executed.push({ orgId: ctx.orgId, userId: ctx.userId, args: ctx.args });
            return { ok: true, data: null };
        },
    },
];

function seedRuntimeConversation(id: string, userId: string, orgId: string, runtimeId: string, delegationId: string, authId: string) {
    fake.seed('aiChatSession', {
        id, userId, orgId, regime: 'runtime', runtimeId, status: 'idle', encryptionScheme: 'conv-gcm1-v1',
        messages: JSON.stringify([encMessage('m1')]), title: gcm1('titre'), rev: 3,
    });
    fake.seed('aiSessionAuthorization', {
        id: authId, sessionId: id, activeSessionId: id, userId, orgId, runtimeId, delegationId,
        expiresAt: new Date(fake.now().getTime() + DAY),
    });
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    inboxDepositLimiter.reset();
    pushLimiter.reset();
    pushOnceLimiter.reset();
    executed.length = 0;
    const exp = new Date(fake.now().getTime() + DAY);
    const deleg = (id: string, userId: string, orgId: string, runtimeId: string) =>
        fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
            id, userId, orgId, runtimeId, scope: 'org', issuedAt: fake.now(), expiresAt: exp, wrap: `srd1.${id}.x`,
            mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${userId}:${runtimeId}`,
        });
    deleg(DA, W.A, W.O1, W.R1);
    deleg(DB_, W.B, W.O1, W.R1);
    deleg(DA2, W.A, W.O2, W.R2);
    for (const [kind, ref] of [['thread', W.T1], ['space', W.S1], ['conv', 'conv-a'], ['thread', W.TP], ['thread', W.T3]] as const) {
        fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind, ref, version: 1, ciphertext: sre1(ref), writtenBy: 'client' });
    }
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DB_, kind: 'thread', ref: W.TP, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DA2, kind: 'thread', ref: W.T3, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    seedRuntimeConversation('conv-a', W.A, W.O1, W.R1, DA, 'auth-a');
    seedRuntimeConversation('conv-b', W.B, W.O1, W.R1, DB_, 'auth-b');
    seedRuntimeConversation('conv-a2', W.A, W.O2, W.R2, DA2, 'auth-a2');
    fake.seed('encryptedSearchIndex', { workspaceId: W.S1, type: 't', resourceId: 'r', encryptedBlob: 'blob', iv: 'iv' });

    const t = makeTestDeps(fake, { tools, featurePolicy: allowAutonomy, policy: { toolPolicy: { delete_everything: 'deny' } } });
    recorded = t.recorded;
    server = await startChannelApp([
        createRuntimeDelegationsRouter(t.deps),
        createRuntimeConversationsRouter(t.deps),
        createRuntimeE2eeRouter(t.deps),
    ]);
});

afterEach(async () => {
    await server.close();
});

const R1A = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
const R1 = { 'x-test-runtime': W.R1, 'x-test-org': W.O1 };
const url = (p: string) => `${server.url}/api/runtime/v1${p}`;

describe('périmètre (03 §4 sécurité) : rien hors de l’org de la délégation, ni autre utilisateur', () => {
    test("salon d'une autre org (clé pourtant déléguée) → out_of_scope", async () => {
        const r = await call(url(`/e2ee/threads/${W.T3}/messages`), 'GET', R1A);
        expect(r).toEqual({ status: 403, body: { error: 'out_of_scope' } });
    });

    test("runtime de l'autre org avec son autorisation : salon de O1 → out_of_scope", async () => {
        const r = await call(url(`/e2ee/threads/${W.T1}/messages`), 'GET', { 'x-test-runtime': W.R2, 'x-test-org': W.O2, 'x-synco-auth': 'auth-a2' });
        expect(r.body).toEqual({ error: 'out_of_scope' });
    });

    test("autorisation d'un autre runtime présentée → auth_invalid", async () => {
        const r = await call(url('/conversations/conv-a'), 'GET', { 'x-test-runtime': W.R2, 'x-test-org': W.O2, 'x-synco-auth': 'auth-a' });
        expect(r.body).toEqual({ error: 'auth_invalid' });
    });

    test("conversation d'un autre utilisateur via sa propre autorisation → out_of_scope", async () => {
        for (const p of ['/conversations/conv-b', '/conversations/conv-b/inbox', '/conversations/conv-b/lease']) {
            const r = await call(url(p), p.endsWith('lease') ? 'POST' : 'GET', R1A);
            expect(r.body).toEqual({ error: 'out_of_scope' });
        }
    });

    test('salon privé auquel l’utilisateur n’a pas accès (entrée présente) → forbidden', async () => {
        expect((await call(url(`/e2ee/threads/${W.TP}/messages`), 'GET', R1A)).body).toEqual({ error: 'forbidden' });
    });

    test('salon accessible mais clé non déléguée → key_not_delegated', async () => {
        expect((await call(url(`/e2ee/threads/${W.T2}/messages`), 'GET', R1A)).body).toEqual({ error: 'key_not_delegated' });
    });

    test('salon dans le périmètre → messages chiffrés de CE salon seulement, paginés', async () => {
        const r = await call(url(`/e2ee/threads/${W.T1}/messages?limit=2`), 'GET', R1A);
        expect(r.status).toBe(200);
        const msgs = (r.body as { messages: Array<{ threadId: string; content: string; id: string }> }).messages;
        expect(msgs).toHaveLength(2);
        expect(msgs.every((m) => m.threadId === W.T1)).toBe(true);
        const older = await call(url(`/e2ee/threads/${W.T1}/messages?before=${msgs[0].id}`), 'GET', R1A);
        expect((older.body as { messages: unknown[] }).messages).toHaveLength(1);
    });

    test('index de recherche : espace de l’org, accessible, délégué ; sans threadKeys', async () => {
        const r = await call(url(`/e2ee/search-index/workspace/${W.S1}`), 'GET', R1A);
        expect(r.status).toBe(200);
        expect(Object.keys(r.body as object)).toEqual(['indexes']);
        fake.rows('workSpace')[0].membersId = [];
        expect((await call(url(`/e2ee/search-index/workspace/${W.S1}`), 'GET', R1A)).body).toEqual({ error: 'forbidden' });
    });

    test("clés publiques : seulement les membres de l'org de l'autorisation", async () => {
        const r = await call(url('/e2ee/members/keys'), 'GET', R1A);
        const ids = (r.body as { members: Array<{ userId: string }> }).members.map((m) => m.userId).sort();
        expect(ids).toEqual([W.A, W.B]);
    });

    test('aucune route DM, support ni création hors liste', async () => {
        for (const p of ['/e2ee/dm/x/messages', '/e2ee/support/x', '/dm', '/e2ee/threads']) {
            expect((await call(url(p), 'GET', R1A)).status).toBe(404);
        }
    });

    test('entrées de délégation : seulement celles des délégations actives de CE runtime', async () => {
        expect((await call(url(`/delegations/${DA2}/entries`), 'GET', R1)).status).toBe(404);
        const list = await call(url('/delegations'), 'GET', R1);
        expect((list.body as Array<{ delegationId: string }>).map((d) => d.delegationId).sort()).toEqual([DA, DB_]);
        const page = await call(url(`/delegations/${DA}/entries?limit=2`), 'GET', R1);
        const body = page.body as { entries: Array<{ id: string }>; next: string };
        expect(body.entries).toHaveLength(2);
        const rest = await call(url(`/delegations/${DA}/entries?after=${body.next}`), 'GET', R1);
        expect((rest.body as { entries: unknown[] }).entries).toHaveLength(3);
    });

    test("clé de signature : seulement d'un utilisateur ayant délégué à ce runtime", async () => {
        expect((await call(url(`/users/${W.A}/sign-key`), 'GET', R1)).body).toEqual({ publicSignKey: `spk-${W.A}`, transitions: [] });
        expect((await call(url(`/users/${W.C}/sign-key`), 'GET', R1)).status).toBe(404);
    });

    test('entrée ajoutée par le runtime : seulement une clé rt1 de cette délégation ou une CK de l’utilisateur', async () => {
        const body = (kind: string, ref: string) => ({ entries: [{ kind, ref, version: 1, ciphertext: sre1(ref) }] });
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('thread', W.T2))).body).toEqual({ error: 'forbidden' });
        fake.rows('threadKey').find((k) => k.threadId === W.T2 && k.userId === W.A)!.creatorId = `rt1:${DA}`;
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('thread', W.T2))).status).toBe(201);
        expect((await call(url(`/delegations/${DB_}/entries`), 'POST', R1A, body('thread', W.T2))).body).toEqual({ error: 'out_of_scope' });
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('conv', 'conv-b'))).body).toEqual({ error: 'out_of_scope' });
    });

    test('M5 : entrées du runtime — conv seulement celle de l’autorisation, thread de l’org et accessible', async () => {
        const body = (kind: string, ref: string) => ({ entries: [{ kind, ref, version: 1, ciphertext: sre1(ref) }] });
        // autre conversation du MÊME utilisateur, avec sa CK : refusée
        fake.seed('aiChatSession', { id: 'conv-a-bis', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1 });
        fake.seed('aiConversationKey', { sessionId: 'conv-a-bis', userId: W.A, encryptedKey: 'x' });
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('conv', 'conv-a-bis'))).body).toEqual({ error: 'out_of_scope' });
        fake.seed('aiConversationKey', { sessionId: 'conv-a', userId: W.A, encryptedKey: 'x' });
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('conv', 'conv-a'))).status).toBe(201);
        // clé rt1 d'un salon d'une autre org : refusée
        fake.rows('threadKey').find((k) => k.threadId === W.T3 && k.userId === W.A)!.creatorId = `rt1:${DA}`;
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('thread', W.T3))).body).toEqual({ error: 'out_of_scope' });
        // clé rt1 d'un salon de l'org devenu inaccessible : refusée
        fake.rows('threadKey').find((k) => k.threadId === W.T2 && k.userId === W.A)!.creatorId = `rt1:${DA}`;
        fake.rows('workSpace')[0].membersId = [];
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', R1A, body('thread', W.T2))).body).toEqual({ error: 'forbidden' });
    });
});

describe("A : même runtimeId rattaché à une autre org — rien n'est servi hors de l'org du runtime", () => {
    beforeEach(() => {
        // Reliquat d'un désappairage/réappairage : délégation active, entrées, conversation et
        // autorisation de l'org O2 rattachées à R1 (qui est aujourd'hui le runtime de O1).
        fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
            id: 'deleg-x', userId: W.C, orgId: W.O2, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
            expiresAt: new Date(fake.now().getTime() + DAY), wrap: 'srd1.x.y', mandateSignature: 'sig', wrapHash: 'h',
            status: 'active', activeKey: `${W.C}:${W.R1}`,
        });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'deleg-x', kind: 'thread', ref: W.T3, version: 1, ciphertext: sre1(), writtenBy: 'client' });
        fake.seed('aiChatSession', { id: 'conv-x', userId: W.C, orgId: W.O2, regime: 'runtime', runtimeId: W.R1, status: 'queued' });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-x', sessionId: 'conv-x', activeSessionId: 'conv-x', userId: W.C, orgId: W.O2, runtimeId: W.R1,
            delegationId: 'deleg-x', expiresAt: new Date(fake.now().getTime() + DAY),
        });
    });

    test('ni la délégation, ni ses entrées, ni la clé de signature, ni la conversation en attente', async () => {
        const list = (await call(url('/delegations'), 'GET', R1)).body as Array<{ delegationId: string }>;
        expect(list.map((d) => d.delegationId)).not.toContain('deleg-x');
        expect((await call(url('/delegations/deleg-x/entries'), 'GET', R1)).status).toBe(404);
        expect((await call(url('/delegations/deleg-x/status'), 'POST', R1, { status: 'ok' })).status).toBe(404);
        expect((await call(url(`/users/${W.C}/sign-key`), 'GET', R1)).status).toBe(404);
        const pending = (await call(url('/conversations?state=pending'), 'GET', R1)).body as Array<{ sessionId: string }>;
        expect(pending.map((p) => p.sessionId)).not.toContain('conv-x');
    });

    test("son autorisation présentée par R1 (org O1) → auth_invalid, aucune donnée", async () => {
        const h = { ...R1, 'x-synco-auth': 'auth-x' };
        for (const p of ['/conversations/conv-x', `/e2ee/threads/${W.T3}/messages`, '/e2ee/members/keys']) {
            expect((await call(url(p), 'GET', h)).body).toEqual({ error: 'auth_invalid' });
        }
    });
});

describe('autorisation expirée ou révoquée : tout est bloqué côté logique métier (mesure 6)', () => {
    const routes: Array<[string, string, unknown?]> = [
        ['GET', '/conversations/conv-a'],
        ['POST', '/conversations/conv-a/lease', {}],
        ['GET', '/conversations/conv-a/inbox'],
        ['GET', '/conversations/conv-a/tools'],
        ['POST', '/conversations/conv-a/tools/list_things/execute', { args: {} }],
        ['POST', '/conversations/conv-a/push', { type: 'AI_TURN_DONE' }],
        ['GET', `/e2ee/threads/${W.T1}/messages`],
        ['GET', '/e2ee/members/keys'],
    ];
    const expectAll = async (code: string) => {
        for (const [m, p, b] of routes) {
            const r = await call(url(p), m, R1A, b);
            expect([p, r.status, r.body]).toEqual([p, 403, { error: code }]);
        }
        expect(executed).toHaveLength(0);
        expect(recorded.pushes).toHaveLength(0);
    };

    test('autorisation révoquée', async () => {
        Object.assign(fake.rows('aiSessionAuthorization')[0], { revokedAt: fake.now(), activeSessionId: null });
        await expectAll('auth_revoked');
    });

    test('autorisation expirée', async () => {
        fake.rows('aiSessionAuthorization')[0].expiresAt = new Date(fake.now().getTime() - 1);
        await expectAll('auth_expired');
    });

    test('délégation révoquée (autorisation encore active)', async () => {
        Object.assign(fake.rows('aiRuntimeDelegation')[0], { status: 'revoked', activeKey: null });
        await expectAll('delegation_revoked');
    });

    test('délégation expirée en base sans balayage', async () => {
        fake.rows('aiRuntimeDelegation')[0].expiresAt = new Date(fake.now().getTime() - 1);
        await expectAll('delegation_expired');
    });

    test("utilisateur parti de l'org", async () => {
        fake.setTable('orgMember', fake.rows('orgMember').filter((m) => !(m.userId === W.A && m.organizationId === W.O1)));
        await expectAll('auth_invalid');
    });

    test('conversation repassée en local', async () => {
        fake.rows('aiChatSession')[0].regime = 'client';
        await expectAll('out_of_scope');
    });

    test('utilisateur banni de la plateforme, délégation encore active (Q17 = C, L03c)', async () => {
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = fake.now();
        await expectAll('auth_invalid');
        // B, non banni, est servi normalement.
        expect((await call(url('/conversations/conv-b'), 'GET', { ...R1A, 'x-synco-auth': 'auth-b' })).status).toBe(200);
    });
});

describe('bail et jeton de clôture (07 §4) : jamais deux baux actifs', () => {
    test('deux prises concurrentes : une seule réussit', async () => {
        const [a, b] = await Promise.all([
            call(url('/conversations/conv-a/lease'), 'POST', R1A, {}),
            call(url('/conversations/conv-a/lease'), 'POST', R1A, {}),
        ]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        expect([a.body, b.body]).toContainEqual({ error: 'lease_conflict' });
    });

    test('bail tenu : nouvelle prise refusée ; renouvellement avec le bon epoch seulement', async () => {
        const first = await call(url('/conversations/conv-a/lease'), 'POST', R1A, {});
        const epoch = (first.body as { leaseEpoch: number }).leaseEpoch;
        expect(epoch).toBe(1);
        expect((await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body).toEqual({ error: 'lease_conflict' });
        expect((await call(url('/conversations/conv-a/lease'), 'POST', R1A, { leaseEpoch: epoch + 1 })).body).toEqual({ error: 'lease_conflict' });
        expect((await call(url('/conversations/conv-a/lease'), 'POST', R1A, { leaseEpoch: epoch })).status).toBe(200);
    });

    test('un worker dont le bail a expiré et a été repris ne peut plus écrire (lease_conflict)', async () => {
        const old = (await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { leaseEpoch: number };
        fake.advance(61_000);
        const fresh = (await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { leaseEpoch: number };
        expect(fresh.leaseEpoch).toBe(old.leaseEpoch + 1);
        const stale = await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: old.leaseEpoch, baseRev: 3, messages: [encMessage('m1')], status: 'idle', pendingToolCall: null, consumedInbox: [],
        });
        expect(stale.body).toEqual({ error: 'lease_conflict' });
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: old.leaseEpoch, status: 'failed', error: 'internal' })).body)
            .toEqual({ error: 'lease_conflict' });
        expect(fake.rows('aiChatSession')[0].rev).toBe(3);
    });

    test('bail expiré sans reprise : écriture refusée', async () => {
        const l = (await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { leaseEpoch: number };
        fake.advance(61_000);
        const r = await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: l.leaseEpoch, baseRev: 3, messages: [], status: 'idle', pendingToolCall: null, consumedInbox: [],
        });
        expect(r.body).toEqual({ error: 'lease_conflict' });
    });

    test('rendre le bail le libère pour une nouvelle prise', async () => {
        const l = (await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { leaseEpoch: number };
        expect((await call(url('/conversations/conv-a/lease'), 'DELETE', R1A, { leaseEpoch: l.leaseEpoch + 7 })).status).toBe(409);
        expect((await call(url('/conversations/conv-a/lease'), 'DELETE', R1A, { leaseEpoch: l.leaseEpoch })).status).toBe(204);
        expect((await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).status).toBe(200);
    });
});

describe('historique, statut, boîte (07 §4.3, 05 §6.2, 08)', () => {
    async function lease(): Promise<number> {
        return ((await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { leaseEpoch: number }).leaseEpoch;
    }

    test('lecture de la conversation chiffrée', async () => {
        const r = await call(url('/conversations/conv-a'), 'GET', R1A);
        expect(r.body).toMatchObject({ id: 'conv-a', rev: 3, status: 'idle', encryptionScheme: 'conv-gcm1-v1', leaseEpoch: 0 });
        expect((r.body as { messages: unknown[] }).messages).toHaveLength(1);
    });

    test('écriture : rev contrôlée, éléments consommés, journal', async () => {
        const epoch = await lease();
        await call(url('/conversations/conv-a/inbox'), 'POST', R1A, { t: 'message', id: 'msg-1', content: gcm1('u'), createdAt: '2026-11-18T10:00:00Z' });
        expect((await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: epoch, baseRev: 2, messages: [], status: 'running', pendingToolCall: null, consumedInbox: [],
        })).body).toEqual({ error: 'rev_conflict' });
        const ok = await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: epoch, baseRev: 3, messages: [encMessage('m1'), encMessage('msg-1')], status: 'running', pendingToolCall: null, consumedInbox: ['msg-1'],
        });
        expect(ok.body).toEqual({ rev: 4 });
        expect(fake.rows('aiChatInboxItem')[0].consumedAt).not.toBeNull();
        expect(fake.rows('aiChatSessionEvent').some((e) => e.type === 'status' && e.toState === 'running')).toBe(true);
    });

    test('Q15 = A : events [{ type, code? }] écrits en AiChatSessionEvent, sans contenu, seulement si l’écriture réussit', async () => {
        const epoch = await lease();
        const workerEvents = () => fake.rows('aiChatSessionEvent')
            .filter((e) => e.type === 'tool_unknown_outcome' || e.type === 'lease_lost')
            .map((e) => [e.type, e.actor, e.code, e.fromState, e.toState]);
        // Écriture refusée (révision périmée, bail périmé) : aucun évènement.
        expect((await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: epoch, baseRev: 2, messages: [], status: 'running', pendingToolCall: null, consumedInbox: [],
            events: [{ type: 'tool_unknown_outcome', code: 'create_task' }],
        })).body).toEqual({ error: 'rev_conflict' });
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch + 1, status: 'running', events: [{ type: 'lease_lost' }] })).body)
            .toEqual({ error: 'lease_conflict' });
        expect(workerEvents()).toEqual([]);
        // Écritures réussies.
        expect((await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: epoch, baseRev: 3, messages: [encMessage('m1')], status: 'running', pendingToolCall: null, consumedInbox: [],
            events: [{ type: 'tool_unknown_outcome', code: 'create_task' }],
        })).body).toEqual({ rev: 4 });
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'running', events: [{ type: 'lease_lost', code: '7' }, { type: 'lease_lost' }] })).status).toBe(200);
        expect(workerEvents()).toEqual([
            ['tool_unknown_outcome', 'runtime', 'create_task', null, null],
            ['lease_lost', 'runtime', '7', null, null],
            ['lease_lost', 'runtime', null, null, null],
        ]);
        // Champ absent : rétrocompatible ; types limités, code machine borné, pas de contenu.
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'idle' })).status).toBe(200);
        for (const events of [
            [{ type: 'status' }],
            [{ type: 'switch_to_local' }],
            [{ type: 'lease_lost', code: 'Texte libre avec espaces' }],
            [{ type: 'lease_lost', code: 'x'.repeat(65) }],
            [{ type: 'lease_lost', detail: 'contenu' }],
            [{ type: 'tool_unknown_outcome', code: gcm1('chiffré') }],
            Array.from({ length: 21 }, () => ({ type: 'lease_lost' })),
            { type: 'lease_lost' },
        ]) {
            expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'idle', events })).body).toEqual({ error: 'invalid_body' });
        }
        expect(workerEvents()).toHaveLength(3);
    });

    test('Q15 (relecture I2) : échec d’écriture des évènements → statut annulé, rien d’orphelin ni de doublé', async () => {
        const epoch = await lease();
        const events = fake.delegate('aiChatSessionEvent');
        const original = events.createMany.bind(events);
        let fail = true;
        events.createMany = async (args) => {
            if (fail) {
                fail = false;
                throw new Error('boom');
            }
            return original(args);
        };
        const body = { leaseEpoch: epoch, status: 'failed', error: 'internal', events: [{ type: 'lease_lost', code: '1' }] };
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, body)).status).toBe(500);
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ status: 'idle', lastErrorCode: null });
        expect(fake.rows('aiChatSessionEvent').filter((e) => e.type === 'lease_lost' || (e.type === 'status' && e.toState === 'failed'))).toEqual([]);
        // Reprise : un seul évènement, statut et journal de transition écrits.
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, body)).status).toBe(200);
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ status: 'failed', lastErrorCode: 'internal' });
        expect(fake.rows('aiChatSessionEvent').filter((e) => e.type === 'lease_lost')).toHaveLength(1);
        expect(fake.rows('aiChatSessionEvent').some((e) => e.type === 'status' && e.toState === 'failed')).toBe(true);
    });

    test('du clair est refusé dans une conversation conv-gcm1-v1', async () => {
        const epoch = await lease();
        const r = await call(url('/conversations/conv-a/transcript'), 'PUT', R1A, {
            leaseEpoch: epoch, baseRev: 3, messages: [{ id: 'm2', role: 'assistant', content: 'Bonjour en clair', createdAt: 'x' }],
            status: 'idle', pendingToolCall: null, consumedInbox: [],
        });
        expect(r.body).toEqual({ error: 'invalid_body' });
    });

    test('awaiting_key exige awaitingKey ; failed porte un code de 08 §6', async () => {
        const epoch = await lease();
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'awaiting_key' })).body).toEqual({ error: 'invalid_body' });
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'failed', error: 'oops' })).body).toEqual({ error: 'invalid_body' });
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'queued' })).body).toEqual({ error: 'invalid_body' });
        const r = await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'awaiting_key', awaitingKey: `thread:${W.T2}` });
        expect(r.status).toBe(200);
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ status: 'awaiting_key', awaitingKey: `thread:${W.T2}` });
    });

    test('Q30 : provider_not_configured est un code de 08 §6 accepté (statut et historique)', async () => {
        const epoch = await lease();
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'failed', error: 'provider_not_configured' })).status).toBe(200);
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ status: 'failed', lastErrorCode: 'provider_not_configured' });
        expect((await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'failed', error: 'provider_unconfigured' })).body)
            .toEqual({ error: 'invalid_body' });
    });

    test('fin de tour avec un message resté dans la boîte : remise en file et réveil', async () => {
        const epoch = await lease();
        fake.seed('aiChatInboxItem', { id: 'late', sessionId: 'conv-a', kind: 'message', payload: '{}', source: 'api' });
        await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'idle' });
        expect(fake.rows('aiChatSession')[0].status).toBe('queued');
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'conversation.wake', sessionId: 'conv-a', authId: 'auth-a', reason: 'inbox' } });
    });

    test('M4 : confirm déposé pendant running, puis le worker écrit awaiting_confirmation → queued et réveil (decision)', async () => {
        const epoch = await lease();
        fake.rows('aiChatSession')[0].status = 'running';
        await call(url('/conversations/conv-a/inbox'), 'POST', R1A, { t: 'confirm', toolCallId: 'call_1', decision: 'accept' });
        expect(fake.rows('aiChatSession')[0].status).toBe('running');
        await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'awaiting_confirmation' });
        expect(fake.rows('aiChatSession')[0].status).toBe('queued');
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'conversation.wake', sessionId: 'conv-a', authId: 'auth-a', reason: 'decision' } });
    });

    test('M4 : un confirm en attente ne relance pas un tour terminé (idle)', async () => {
        const epoch = await lease();
        fake.seed('aiChatInboxItem', { id: 'confirm:x', sessionId: 'conv-a', kind: 'confirm', payload: '{}', source: 'ws' });
        await call(url('/conversations/conv-a/status'), 'POST', R1A, { leaseEpoch: epoch, status: 'idle' });
        expect(fake.rows('aiChatSession')[0].status).toBe('idle');
    });

    test('dépôt par le runtime : idempotent, passe en file, listé jusqu’à consommation', async () => {
        const frame = { t: 'message', id: 'msg-9', content: gcm1('u'), createdAt: '2026-11-18T10:00:00Z' };
        expect((await call(url('/conversations/conv-a/inbox'), 'POST', R1A, frame))).toEqual({ status: 201, body: { id: 'msg-9', status: 'queued' } });
        expect((await call(url('/conversations/conv-a/inbox'), 'POST', R1A, frame)).status).toBe(200);
        expect(fake.rows('aiChatInboxItem')).toHaveLength(1);
        const list = await call(url('/conversations/conv-a/inbox'), 'GET', R1A);
        expect((list.body as { items: Array<{ id: string; kind: string; source: string; payload: unknown }> }).items)
            .toEqual([expect.objectContaining({ id: 'msg-9', kind: 'message', source: 'ws', payload: { id: 'msg-9', content: gcm1('u'), createdAt: '2026-11-18T10:00:00Z' } })]);
        expect((await call(url('/conversations/conv-a/inbox'), 'POST', R1A, { t: 'message', id: 'x', content: 'clair', createdAt: 'x' })).body)
            .toEqual({ error: 'invalid_body' });
    });

    test('conversations en attente : queued, running à bail expiré, awaiting_key résolu, idle avec message', async () => {
        const s = (id: string) => fake.rows('aiChatSession').find((r) => r.id === id)!;
        s('conv-a').status = 'queued';
        s('conv-b').status = 'awaiting_key';
        s('conv-b').awaitingKey = `thread:${W.TP}`;
        let r = await call(url('/conversations?state=pending'), 'GET', R1);
        expect(r.body).toEqual([
            { sessionId: 'conv-a', userId: W.A, authId: 'auth-a', status: 'queued' },
            { sessionId: 'conv-b', userId: W.B, authId: 'auth-b', status: 'awaiting_key' },
        ]);
        s('conv-a').status = 'running';
        s('conv-a').leaseExpiresAt = new Date(fake.now().getTime() + 30_000);
        s('conv-b').awaitingKey = `thread:${W.T2}`;
        r = await call(url('/conversations?state=pending'), 'GET', R1);
        expect(r.body).toEqual([]);
        fake.advance(31_000);
        r = await call(url('/conversations?state=pending'), 'GET', R1);
        expect((r.body as Array<{ sessionId: string }>).map((x) => x.sessionId)).toEqual(['conv-a']);
        expect((await call(url('/conversations?state=all'), 'GET', R1)).status).toBe(400);
    });
});

describe('Q18 / PC17 (L03d) : autorisations actives du runtime et noms d’affichage', () => {
    const R2 = { 'x-test-runtime': W.R2, 'x-test-org': W.O2 };
    type Page = { authorizations: Array<Record<string, unknown>>; next: string | null };
    const list = async (h: Record<string, string>, q = '?state=active') => (await call(url(`/authorizations${q}`), 'GET', h)).body as Page;
    const ids = (p: Page) => p.authorizations.map((a) => a.authId);
    const setUser = (id: string, v: Record<string, unknown>) => Object.assign(fake.rows('user').find((u) => u.id === id)!, v);

    test('forme exacte ; seulement l’org ET le runtime appelants', async () => {
        setUser(W.A, { name: 'Alice Martin', pseudo: 'alice', email: 'alice@example.org' });
        const p = await list(R1);
        expect(p).toEqual({
            authorizations: [
                { authId: 'auth-a', sessionId: 'conv-a', userId: W.A, delegationId: DA, exp: Math.floor((fake.now().getTime() + DAY) / 1000), displayName: 'Alice Martin' },
                { authId: 'auth-b', sessionId: 'conv-b', userId: W.B, delegationId: DB_, exp: Math.floor((fake.now().getTime() + DAY) / 1000), displayName: null },
            ],
            next: null,
        });
        expect(ids(await list(R2))).toEqual(['auth-a2']);
        // Runtime de l'org 1 annoncé avec l'org 2 (contexte incohérent) : rien de l'org 2 ni du runtime 1.
        expect(ids(await list({ 'x-test-runtime': W.R1, 'x-test-org': W.O2 }))).toEqual([]);
    });

    test('exclues : autorisation révoquée ou expirée, délégation révoquée ou expirée, ex-membre, banni', async () => {
        const auth = (id: string) => fake.rows('aiSessionAuthorization').find((a) => a.id === id)!;
        const deleg = (id: string) => fake.rows('aiRuntimeDelegation').find((d) => d.id === id)!;
        Object.assign(auth('auth-b'), { activeSessionId: null, revokedAt: fake.now() });
        expect(ids(await list(R1))).toEqual(['auth-a']);
        Object.assign(auth('auth-b'), { activeSessionId: 'conv-b', revokedAt: null });
        Object.assign(deleg(DB_), { status: 'revoked', activeKey: null });
        expect(ids(await list(R1))).toEqual(['auth-a']);
        Object.assign(deleg(DB_), { status: 'active', expiresAt: new Date(fake.now().getTime() - 1) });
        expect(ids(await list(R1))).toEqual(['auth-a']);
        Object.assign(deleg(DB_), { expiresAt: new Date(fake.now().getTime() + DAY) });
        auth('auth-b').expiresAt = new Date(fake.now().getTime() - 1);
        expect(ids(await list(R1))).toEqual(['auth-a']);
        auth('auth-b').expiresAt = new Date(fake.now().getTime() + DAY);
        expect(ids(await list(R1))).toEqual(['auth-a', 'auth-b']);
        fake.setTable('orgMember', fake.rows('orgMember').filter((m) => !(m.userId === W.B && m.organizationId === W.O1)));
        expect(ids(await list(R1))).toEqual(['auth-a']);
        setUser(W.A, { bannedAt: fake.now() });
        expect(ids(await list(R1))).toEqual([]);
    });

    test('pagination par authId ; requête invalide → invalid_body', async () => {
        const first = await list(R1, '?state=active&limit=1');
        expect([ids(first), first.next]).toEqual([['auth-a'], 'auth-a']);
        const second = await list(R1, '?state=active&limit=1&after=auth-a');
        expect([ids(second), second.next]).toEqual([['auth-b'], 'auth-b']);
        expect(await list(R1, '?state=active&limit=1&after=auth-b')).toEqual({ authorizations: [], next: null });
        // Relecture M1 : autorisation du curseur révoquée entre deux pages → la page suivante, pas un 400.
        Object.assign(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!, { activeSessionId: null, revokedAt: fake.now() });
        expect(ids(await list(R1, '?state=active&limit=1&after=auth-a'))).toEqual(['auth-b']);
        for (const q of ['', '?state=all', '?state=active&limit=501', '?state=active&after=auth-a2', '?state=active&after=inconnue', '?state=active&x=1']) {
            expect((await call(url(`/authorizations${q}`), 'GET', R1)).body).toEqual({ error: 'invalid_body' });
        }
    });

    test('PC17 : GET /delegations porte displayName, jamais l’e-mail', async () => {
        setUser(W.A, { name: 'alice@example.org', pseudo: 'Alice', email: 'alice@example.org' });
        setUser(W.B, { name: 'bob@example.org', pseudo: null, email: 'bob@example.org' });
        const body = (await call(url('/delegations'), 'GET', R1)).body as Array<{ userId: string; displayName: string | null }>;
        expect(body.map((d) => [d.userId, d.displayName])).toEqual([[W.A, 'Alice'], [W.B, null]]);
        expect(JSON.stringify(body)).not.toContain('@');
    });
});

describe('outils et push (04 §5, 07 §7)', () => {
    async function lease(): Promise<number> {
        return ((await call(url('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { leaseEpoch: number }).leaseEpoch;
    }
    const exec = (name: string, body: unknown) => call(url(`/conversations/conv-a/tools/${name}/execute`), 'POST', R1A, body);

    test('manifeste et exécution avec l’utilisateur et l’org DE L’AUTORISATION, bail courant exigé', async () => {
        const m = await call(url('/conversations/conv-a/tools'), 'GET', R1A);
        expect((m.body as { version: string; tools: Array<{ name: string }> }).tools.map((t) => t.name)).toEqual(['list_things', 'search_messages', 'delete_everything']);
        const epoch = await lease();
        const r = await exec('list_things', { leaseEpoch: epoch, args: { q: 'x' } });
        expect(r.body).toEqual({ ok: true, data: { items: [] } });
        expect(executed).toEqual([{ orgId: W.O1, userId: W.A, args: { q: 'x' } }]);
        expect((await exec('search_messages', { leaseEpoch: epoch })).status).toBe(404);
        expect((await exec('list_things', { leaseEpoch: epoch, args: {}, userId: W.B })).body).toEqual({ error: 'invalid_body' });
        expect((await exec('list_things', { args: {} })).body).toEqual({ error: 'invalid_body' });
    });

    test('I2 : sans bail, bail d’un autre epoch ou bail expiré → lease_conflict, rien exécuté', async () => {
        expect((await exec('list_things', { leaseEpoch: 0 })).body).toEqual({ error: 'lease_conflict' });
        const epoch = await lease();
        expect((await exec('list_things', { leaseEpoch: epoch + 1 })).body).toEqual({ error: 'lease_conflict' });
        fake.advance(61_000);
        expect((await exec('list_things', { leaseEpoch: epoch })).body).toEqual({ error: 'lease_conflict' });
        expect(executed).toHaveLength(0);
    });

    test('I2 : outil `deny` dans la politique de l’org → tool_denied_by_policy, rien exécuté', async () => {
        const epoch = await lease();
        expect((await exec('delete_everything', { leaseEpoch: epoch })).body).toEqual({ error: 'tool_denied_by_policy' });
        expect(executed).toHaveLength(0);
    });

    test('module IA désactivé → ai_disabled', async () => {
        (fake.rows('organization')[0].activeModules as Record<string, unknown>).ai = false;
        expect((await exec('list_things', { leaseEpoch: 0 })).body).toEqual({ error: 'ai_disabled' });
    });

    const push = async (type: string) => (await call(url('/conversations/conv-a/push'), 'POST', R1A, { type })).body;
    const enter = (status: string) => {
        Object.assign(fake.rows('aiChatSession')[0], { status, statusChangedAt: fake.now() });
        fake.advance(1_000);
    };

    test('push sans contenu, pour l’état courant, une fois par entrée dans cet état', async () => {
        enter('idle');
        expect(await push('AI_TURN_DONE')).toEqual({ sent: true });
        expect(await push('AI_TURN_DONE')).toEqual({ sent: false }); // doublon de la même entrée
        expect(await push('AI_FAILED')).toEqual({ sent: false }); // état non courant
        expect(recorded.pushes).toEqual([{ userId: W.A, type: 'AI_TURN_DONE', data: { orgId: W.O1, sessionId: 'conv-a' } }]);
        expect(await push('MESSAGE')).toEqual({ error: 'invalid_body' });
    });

    test('Q19 / PC21 : une question posée juste après une confirmation est bien notifiée', async () => {
        enter('awaiting_confirmation');
        expect(await push('AI_AWAITING_CONFIRMATION')).toEqual({ sent: true });
        enter('running'); // l'utilisateur a confirmé, 1 s plus tard
        enter('awaiting_user'); // l'agent pose une question, encore 1 s plus tard
        expect(await push('AI_AWAITING_USER')).toEqual({ sent: true });
        enter('running');
        enter('awaiting_user'); // nouvelle question : nouvelle entrée, nouvelle notification
        expect(await push('AI_AWAITING_USER')).toEqual({ sent: true });
        expect(recorded.pushes.map((p) => p.type)).toEqual(['AI_AWAITING_CONFIRMATION', 'AI_AWAITING_USER', 'AI_AWAITING_USER']);
    });

    test('relecture I1 : question refusée en 429 puis nouvel essai après 60 s → notifiée', async () => {
        for (let i = 0; i < 6; i++) {
            enter('awaiting_confirmation');
            expect(await push('AI_AWAITING_CONFIRMATION')).toEqual({ sent: true });
        }
        enter('awaiting_user');
        expect(await push('AI_AWAITING_USER')).toEqual({ error: 'rt_rate_limited' });
        fake.advance(60_000);
        expect(await push('AI_AWAITING_USER')).toEqual({ sent: true }); // même entrée d'état, pas perdue
        expect(await push('AI_AWAITING_USER')).toEqual({ sent: false });
    });

    test('relecture I1 : envoi qui lève puis nouvel essai → notifiée ; un doublon ne consomme pas le plafond', async () => {
        await server.close();
        const t = makeTestDeps(fake, { tools, featurePolicy: allowAutonomy });
        let fail = true;
        const deps = {
            ...t.deps,
            async sendPush(userId: string, type: Parameters<typeof t.deps.sendPush>[1], data: { orgId: string; sessionId: string }) {
                if (fail) {
                    fail = false;
                    throw new Error('fcm');
                }
                return t.deps.sendPush(userId, type, data);
            },
        };
        server = await startChannelApp([createRuntimeConversationsRouter(deps)]);
        enter('awaiting_user');
        expect((await call(url('/conversations/conv-a/push'), 'POST', R1A, { type: 'AI_AWAITING_USER' })).status).toBe(500);
        expect(await push('AI_AWAITING_USER')).toEqual({ sent: true });
        expect(t.recorded.pushes.map((p) => p.type)).toEqual(['AI_AWAITING_USER']);
        for (let i = 0; i < 10; i++) expect(await push('AI_AWAITING_USER')).toEqual({ sent: false });
        for (let i = 0; i < 4; i++) {
            enter('awaiting_user');
            expect(await push('AI_AWAITING_USER')).toEqual({ sent: true });
        }
    });

    test('plafond de sécurité : au plus 6 notifications par minute et par conversation', async () => {
        for (let i = 0; i < 6; i++) {
            enter('awaiting_user');
            expect(await push('AI_AWAITING_USER')).toEqual({ sent: true });
        }
        enter('awaiting_user');
        expect(await push('AI_AWAITING_USER')).toEqual({ error: 'rt_rate_limited' });
        fake.advance(60_000);
        enter('awaiting_user');
        expect(await push('AI_AWAITING_USER')).toEqual({ sent: true });
    });
});

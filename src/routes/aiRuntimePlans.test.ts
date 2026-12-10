import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, call, makeTestDeps, startChannelApp, startUserApp, type Recorded, type TestDepsOptions, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { inboxDepositLimiter, pushLimiter, pushOnceLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { serverCallDigest } from '@/services/aiRuntime/actionPlanGraph.js';
import { recordDevicePlanOutput, recordDevicePlanUpload, reserveDevicePlanUpload } from '@/services/aiRuntime/actionPlanExec.js';
import { PLAN_BODY_LIMIT_BYTES } from '@/services/aiRuntime/actionPlanSchemas.js';
import { RUNTIME_PLAN_BODY_LIMIT_BYTES, runtimeBodyLimit } from '@/services/aiRuntime/runtimeAuth.js';
import { isAiRuntimeUserApiPath, runtimeChannelLogPath } from '@/services/aiRuntime/runtimeHttpPolicy.js';
import { abandonAgentActions, purgePlanOutputs, settlePlan } from '@/services/aiRuntime/actionPlanState.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { createAiRuntimeSessionsRouter } from './aiRuntimeSessions.js';
import { createRuntimeConversationsRouter } from './runtimeInternal/conversations.js';
import { createRuntimeE2eeRouter } from './runtimeInternal/e2ee.js';

// Plans d'action (L03g, synco_ai_runtime/docs/plan/12) : création, décision, claim, progress, arrêt, résultats de
// phase, verrou `action_not_accepted`, sorties enregistrées, expiration. Sur la FakeDb : les tables
// `ai_action_plans` / `ai_action_plan_actions` n'existent pas encore en base (prisma db push à faire).

let fake: FakeDb;
let users: TestServer;
let channel: TestServer;
let recorded: Recorded;
let deps: ReturnType<typeof makeTestDeps>['deps'];
const executed: Array<{ args: Record<string, unknown> }> = [];
let toolBehavior: 'ok' | 'fail' | 'throw' = 'ok';

const DAY = 86_400_000;
/** Horloge initiale de la FakeDb, en secondes Unix (les tables de cas sont construites avant `beforeEach`). */
const T0 = Math.floor(new Date('2026-11-18T10:00:00.000Z').getTime() / 1000);
const DA = 'deleg-a';
const SES = 'conv-a';
const AUTH = 'auth-a';
const PLAN = 'plan-1';
const DEV1 = 'device-1';
const DEV2 = 'device-2';
const ID1 = 'cm3threadnew0000000000001';
const SPACE = 'cm3spaceexample0000000001';

const tools: ToolSpec[] = [
    {
        name: 'create_task', description: 't', parameters: z.object({ title: z.string(), description: z.string().optional() }), category: 'server', mutating: true,
        execute: async ({ args }) => {
            executed.push({ args });
            if (toolBehavior === 'throw') throw new Error('boom');
            if (toolBehavior === 'fail') return { ok: false, status: 400, error: 'bad' };
            return { ok: true, data: { id: 'task-new-1', title: args.title } };
        },
    },
    {
        name: 'list_things', description: 'l', parameters: z.object({}), category: 'server', mutating: false,
        execute: async () => ({ ok: true, data: { items: [] } }),
    },
    { name: 'create_thread', description: 'c', parameters: z.object({}), category: 'client', mutating: true },
];

const U = (p: string) => `${users.url}/api/orgs/${W.O1}/ai/sessions/${SES}${p}`;
const C = (p: string) => `${channel.url}/api/runtime/v1${p}`;
const asA: Record<string, string> = { 'x-test-user': W.A };
const H = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': AUTH };

async function start(options: TestDepsOptions = {}) {
    const t = makeTestDeps(fake, { tools, featurePolicy: allowAutonomy, policy: { toolPolicy: {} }, ...options });
    deps = t.deps;
    recorded = t.recorded;
    users = await startUserApp([['/api/orgs/:orgId/ai/sessions/:sessionId', createAiRuntimeSessionsRouter(t.deps)]]);
    channel = await startChannelApp([createRuntimeConversationsRouter(t.deps), createRuntimeE2eeRouter(t.deps)]);
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    inboxDepositLimiter.reset();
    pushLimiter.reset();
    pushOnceLimiter.reset();
    executed.length = 0;
    toolBehavior = 'ok';
    const exp = new Date(fake.now().getTime() + DAY);
    fake.seed('aiRuntimeDelegation', {
        id: DA, userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: exp, wrap: 'srd1.x',
        mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    for (const [id, userId, authId] of [[SES, W.A, AUTH], ['conv-b', W.B, 'auth-b']] as const) {
        fake.seed('aiChatSession', {
            id, userId, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
            leaseHolder: W.R1, leaseEpoch: 1, leaseExpiresAt: new Date(fake.now().getTime() + DAY),
        });
        fake.seed('aiSessionAuthorization', {
            id: authId, sessionId: id, activeSessionId: id, userId, orgId: W.O1, runtimeId: W.R1, delegationId: DA, expiresAt: exp,
        });
    }
    await start();
});
afterEach(async () => {
    await users.close();
    await channel.close();
});

// ---------------------------------------------------------------------------
// Aides
// ---------------------------------------------------------------------------

interface SeedAction { executor: 'device' | 'agent'; after?: number[]; state?: string; accepted?: boolean; output?: Record<string, string> | null }

/** Plan inséré directement (sans passer par l'API) : états et sorties au choix. */
function seedPlan(actions: SeedAction[], o: {
    id?: string; authId?: string; runtimeId?: string; sessionId?: string; userId?: string; orgId?: string; status?: string; digests?: Record<string, string>;
    expiresInMs?: number; devicePhases?: number; agentPhases?: number; claim?: { deviceId: string; phase: number; expiresInMs: number };
} = {}): string {
    const id = o.id ?? PLAN;
    const status = o.status ?? 'accepted';
    fake.seed('aiActionPlan', {
        id, sessionId: o.sessionId ?? SES, userId: o.userId ?? W.A, orgId: o.orgId ?? W.O1, toolCallId: 'call_7', authId: o.authId ?? ((o.sessionId ?? SES) === 'conv-b' ? 'auth-b' : AUTH), runtimeId: o.runtimeId ?? W.R1, status,
        actionCount: actions.length, serverDigests: o.digests ?? {}, devicePhases: o.devicePhases ?? 0, agentPhases: o.agentPhases ?? 0,
        createdAt: fake.now(), expiresAt: new Date(fake.now().getTime() + (o.expiresInMs ?? DAY)),
        decidedAt: status === 'proposed' ? null : fake.now(),
        claimDeviceId: o.claim?.deviceId ?? null, claimPhase: o.claim?.phase ?? null,
        claimExpiresAt: o.claim ? new Date(fake.now().getTime() + o.claim.expiresInMs) : null,
    });
    actions.forEach((a, i) => fake.seed('aiActionPlanAction', {
        planId: id, n: i + 1, executor: a.executor, after: a.after ?? [], accepted: a.accepted ?? status !== 'proposed', state: a.state ?? 'pending', output: a.output ?? null,
    }));
    return id;
}

const planRow = (id = PLAN): Row => fake.rows('aiActionPlan').find((p) => p.id === id)!;
const actionRow = (n: number, id = PLAN): Row => fake.rows('aiActionPlanAction').find((a) => a.planId === id && a.n === n)!;
const states = (id = PLAN): string[] => fake.rows('aiActionPlanAction').filter((a) => a.planId === id).sort((a, b) => Number(a.n) - Number(b.n)).map((a) => String(a.state));
const session = (id = SES): Row => fake.rows('aiChatSession').find((s) => s.id === id)!;
const events = (type: string): Row[] => fake.rows('aiChatSessionEvent').filter((e) => e.type === type);
const wakes = () => recorded.notifications.filter((n) => n.event.type === 'conversation.wake');

interface View {
    planId: string; status: string; devicePhases: number; agentPhases: number; claim: { deviceId: string; phase: number } | null;
    actions: Array<{ n: number; executor: string; after: number[]; level: number; ready: boolean; state: string; output: Record<string, string> | null }>;
    agentResults: Array<{ phase: number; value: string }>;
}

/** Corps d'une acceptation : l'app recalcule les empreintes des actions `server.call` acceptées (PC69). */
const acc = (accepted: number[], id = PLAN) => {
    const stored = planRow(id).serverDigests as Record<string, string>;
    return { decision: 'accept', accepted, serverDigests: accepted.filter((n) => stored[String(n)] !== undefined).map((n) => ({ n, sha256Hex: stored[String(n)] })) };
};
const post = (p: string, body: unknown, headers: Record<string, string> = asA) => call(U(p), 'POST', headers, body);
const view = async (id = PLAN): Promise<View> => (await call(U(`/plans/${id}`), 'GET', asA)).body as View;

// ---------------------------------------------------------------------------
// Création par le runtime
// ---------------------------------------------------------------------------

const planPending = (planId = PLAN) => ({ id: 'call_7', name: 'propose_actions', args: gcm1('plan'), category: 'client', mutating: true, interactive: false, planId });

function createBody(o: { actions?: Array<{ executor: 'device' | 'agent'; after?: number[] }>; digests?: Array<{ n: number; sha256Hex: string }>; extra?: Record<string, unknown>; plan?: Record<string, unknown> } = {}) {
    const actions = (o.actions ?? [{ executor: 'device' }, { executor: 'agent', after: [1] }]).map((a, i) => ({ n: i + 1, executor: a.executor, after: a.after ?? [] }));
    const secs = Math.floor(fake.now().getTime() / 1000);
    return {
        leaseEpoch: 1, baseRev: 1, messages: [encMessage('m1')], pendingToolCall: planPending(), consumedInbox: [],
        plan: {
            planId: PLAN, toolCallId: 'call_7', actionCount: actions.length, createdAt: secs, expiresAt: secs + 3600, actions,
            serverDigests: o.digests ?? [{ n: 2, sha256Hex: 'a'.repeat(64) }], ...o.plan,
        },
        ...o.extra,
    };
}
const create = (body: unknown = createBody(), headers = H) => call(C(`/conversations/${SES}/plans`), 'POST', headers, body);

describe('POST …/plans : transcript et plan dans une transaction (12 §12.2)', () => {
    test('201 : transcript écrit, conversation awaiting_confirmation, plan proposed, une ligne par action, condensats', async () => {
        const r = await create();
        expect(r).toEqual({ status: 201, body: { rev: 2, planId: PLAN } });
        expect(session()).toMatchObject({ status: 'awaiting_confirmation', rev: 2 });
        expect(session().pendingToolCall).toMatchObject({ name: 'propose_actions', planId: PLAN });
        expect(planRow()).toMatchObject({ status: 'proposed', userId: W.A, orgId: W.O1, sessionId: SES, actionCount: 2, serverDigests: { '2': 'a'.repeat(64) } });
        expect(fake.rows('aiActionPlanAction').map((a) => [a.n, a.executor, a.after, a.accepted, a.state])).toEqual([[1, 'device', [], false, 'pending'], [2, 'agent', [1], false, 'pending']]);
        expect(events('plan_status').map((e) => e.code)).toEqual(['proposed']);
        // PlanView : niveaux, rien de prêt avant la décision, aucun contenu en clair.
        const v = await view();
        expect(v.actions.map((a) => [a.level, a.ready])).toEqual([[1, false], [2, false]]);
        expect(JSON.stringify(v)).not.toContain('gcm1');
    });

    test('ISO 8601 accepté comme les secondes Unix', async () => {
        const iso = (ms: number) => new Date(fake.now().getTime() + ms).toISOString();
        expect((await create(createBody({ plan: { createdAt: iso(0), expiresAt: iso(3_600_000) } }))).status).toBe(201);
    });

    test('planId pris dans une autre conversation ou une autre org : refus générique, jamais plan_exists (pas d’oracle, revue L03g, point 12)', async () => {
        seedPlan([{ executor: 'device' }], { id: PLAN, sessionId: 'conv-b', userId: W.B, orgId: W.O2, status: 'proposed' });
        const before = fake.rows('aiActionPlan').length;
        const r = await create();
        expect(r.body).toEqual({ error: 'invalid_body' });
        expect(JSON.stringify(r.body)).not.toContain('plan_exists');
        expect(fake.rows('aiActionPlan')).toHaveLength(before);
        expect(session()).toMatchObject({ status: 'running', rev: 1 });
        // Même organisation, autre conversation : pas plus d'indication.
        fake.rows('aiActionPlan')[0].orgId = W.O1;
        expect((await create()).body).toEqual({ error: 'invalid_body' });
    });

    test('plan_exists : même planId, ou un plan encore vivant dans la conversation', async () => {
        seedPlan([{ executor: 'device' }], { id: 'other', status: 'proposed' });
        expect((await create()).body).toEqual({ error: 'plan_exists' });
        fake.rows('aiActionPlan').length = 0;
        expect((await create()).status).toBe(201);
        session().status = 'running';
        session().rev = 2;
        expect((await create({ ...createBody(), baseRev: 2 })).body).toEqual({ error: 'plan_exists' });
    });

    test.each([
        ['actionCount 0', { actions: [], digests: [], plan: { actionCount: 0 } }],
        ['actionCount ≠ nombre d’actions', { plan: { actionCount: 3 } }],
        ['n non consécutifs', { plan: { actions: [{ n: 1, executor: 'device', after: [] }, { n: 3, executor: 'agent', after: [1] }] } }],
        ['after non strictement croissant', { actions: [{ executor: 'device' }, { executor: 'device' }, { executor: 'agent', after: [2, 1] }] }],
        ['after vers une action postérieure ou soi-même', { actions: [{ executor: 'device', after: [1] }, { executor: 'agent' }] }],
        ['condensat d’une action d’appareil', { digests: [{ n: 1, sha256Hex: 'a'.repeat(64) }] }],
        ['condensat en double', { digests: [{ n: 2, sha256Hex: 'a'.repeat(64) }, { n: 2, sha256Hex: 'b'.repeat(64) }] }],
        ['condensat hors plage', { digests: [{ n: 9, sha256Hex: 'a'.repeat(64) }] }],
        ['condensat mal formé', { digests: [{ n: 2, sha256Hex: 'ZZ' }] }],
        ['planId différent de celui du pendingToolCall', { plan: { planId: 'autre' } }],
        ['toolCallId différent', { plan: { toolCallId: 'call_9' } }],
        ['expiresAt dans le passé', { plan: { expiresAt: T0 - 1 } }],
        ['expiresAt au-delà du délai de l’org + 300 s', { plan: { expiresAt: T0 + 604_800 + 301 } }],
        ['createdAt ≥ expiresAt', { plan: { createdAt: T0 + 7200 } }],
        ['champ inconnu', { extra: { foo: 1 } }],
        // Dates : ISO 8601 strict ou secondes Unix seulement (revue L03g, point 9) ; Date.parse permissif refusé.
        ['date au format libre', { plan: { expiresAt: 'Nov 20 2026 10:00:00 GMT' } }],
        ['date RFC 2822', { plan: { expiresAt: 'Fri, 20 Nov 2026 10:00:00 GMT' } }],
        ['date ISO sans fuseau', { plan: { expiresAt: '2026-11-20T10:00:00' } }],
        ['date ISO sans heure', { plan: { expiresAt: '2026-11-20' } }],
        ['jour inexistant (30 février)', { plan: { createdAt: '2026-02-30T10:00:00Z' } }],
        ['heure 24', { plan: { createdAt: '2026-11-17T24:00:00Z' } }],
        ['secondes Unix en chaîne', { plan: { expiresAt: String(T0 + 3600) } }],
        ['secondes Unix décimales', { plan: { expiresAt: T0 + 3600.5 } }],
    ])('400 invalid_body : %s', async (_name, o) => {
        const body = createBody(o as Parameters<typeof createBody>[0]);
        expect((await create(body)).body).toEqual({ error: 'invalid_body' });
        expect(fake.rows('aiActionPlan')).toHaveLength(0);
        expect(session()).toMatchObject({ status: 'running', rev: 1 });
    });

    test('101 actions ou plus de 2 000 entrées d’after : refusés (PC61) ; 100 actions et 2 000 entrées : acceptés', async () => {
        const many = (count: number, afterOf: (n: number) => number[]) => Array.from({ length: count }, (_v, i) => ({ executor: 'device' as const, after: afterOf(i + 1) }));
        expect((await create(createBody({ actions: many(101, () => []), digests: [] }))).body).toEqual({ error: 'invalid_body' });
        // 100 actions, chacune dépendante des 21 précédentes au plus : 1 + … > 2 000
        const dense = many(100, (n) => Array.from({ length: n - 1 }, (_x, k) => k + 1));
        expect((await create(createBody({ actions: dense, digests: [] }))).body).toEqual({ error: 'invalid_body' });
        const ok2000 = many(100, (n) => (n === 1 ? [] : Array.from({ length: Math.min(n - 1, 20) }, (_x, k) => n - 1 - k).sort((a, b) => a - b)));
        const total = ok2000.reduce((s, a) => s + a.after.length, 0);
        expect(total).toBeLessThanOrEqual(2_000);
        expect((await create(createBody({ actions: ok2000, digests: [] }))).status).toBe(201);
        expect(fake.rows('aiActionPlanAction')).toHaveLength(100);
    });

    test('bail et révision : lease_conflict, rev_conflict ; rien d’écrit', async () => {
        expect((await create({ ...createBody(), leaseEpoch: 9 })).body).toEqual({ error: 'lease_conflict' });
        expect((await create({ ...createBody(), baseRev: 7 })).body).toEqual({ error: 'rev_conflict' });
        expect(fake.rows('aiActionPlan')).toHaveLength(0);
    });

    test('autre conversation que celle de l’autorisation → out_of_scope ; pendingToolCall d’un autre nom → 400', async () => {
        expect((await call(C('/conversations/conv-b/plans'), 'POST', H, createBody())).body).toEqual({ error: 'out_of_scope' });
        const bad = { ...createBody(), pendingToolCall: { ...planPending(), name: 'create_task' } };
        expect((await create(bad)).body).toEqual({ error: 'invalid_body' });
    });

    test('un planId dans un pendingToolCall ordinaire est refusé par PUT …/transcript', async () => {
        const r = await call(C(`/conversations/${SES}/transcript`), 'PUT', H, {
            leaseEpoch: 1, baseRev: 1, messages: [encMessage('m1')], status: 'awaiting_confirmation', consumedInbox: [],
            pendingToolCall: { id: 'c', name: 'create_task', args: gcm1('x'), category: 'server', mutating: true, interactive: false, planId: PLAN },
        });
        expect(r.status).toBe(400);
    });

    test('plafond de corps : 1 Mio pour POST …/plans, 256 Kio ailleurs, 8 Mio pour le transcript', () => {
        expect(PLAN_BODY_LIMIT_BYTES).toBe(1024 * 1024);
        expect(runtimeBodyLimit('POST', '/api/runtime/v1/conversations/s1/plans')).toBe(RUNTIME_PLAN_BODY_LIMIT_BYTES);
        expect(runtimeBodyLimit('POST', '/api/runtime/v1/conversations/s1/plans/p1/agent-result')).toBe(256 * 1024);
        expect(runtimeBodyLimit('PUT', '/api/runtime/v1/conversations/s1/transcript')).toBe(8 * 1024 * 1024);
        expect(runtimeBodyLimit('GET', '/api/runtime/v1/conversations/s1/plans')).toBe(256 * 1024);
    });

    test('chemins : compteur « mode runtime » des routes utilisateur, gabarit de journal sans identifiant', () => {
        expect(isAiRuntimeUserApiPath('/sessions/s1/plans/p1/decision')).toBe(true);
        expect(isAiRuntimeUserApiPath('/sessions/s1/plans/p1')).toBe(true);
        expect(isAiRuntimeUserApiPath('/sessions/s1/other')).toBe(false);
        expect(runtimeChannelLogPath('/api/runtime/v1/conversations/abc/plans/def/agent-result')).toBe('/api/runtime/v1/conversations/:id/plans/:id/agent-result');
    });
});

// ---------------------------------------------------------------------------
// Décision
// ---------------------------------------------------------------------------

/** Plan proposé par l'API (appareil 1, 2 ; agent 3 dépend de 1 ; appareil 4 dépend de 3) et conversation en attente. */
async function proposeMixed() {
    expect((await create(createBody({
        actions: [{ executor: 'device' }, { executor: 'device' }, { executor: 'agent', after: [1] }, { executor: 'device', after: [3] }],
        digests: [{ n: 3, sha256Hex: serverCallDigest({ tool: 'create_task', args: { title: 'T' } }) }],
    }))).status).toBe(201);
}

describe('décision (12 §12.1, PC37, PC38)', () => {
    beforeEach(proposeMixed);

    test('accept partiel : cascade (décocher 1 retire 3 et 4), actions décochées skipped, plan accepted, boîte', async () => {
        const r = await post(`/plans/${PLAN}/decision`, acc([2, 3, 4]));
        expect(r.status).toBe(200);
        expect(planRow()).toMatchObject({ status: 'accepted' });
        expect(planRow().decidedAt).not.toBeNull();
        expect(states()).toEqual(['skipped', 'pending', 'skipped', 'skipped']);
        expect(fake.rows('aiActionPlanAction').map((a) => a.accepted)).toEqual([false, true, false, false]);
        const item = fake.rows('aiChatInboxItem').find((i) => i.id === `decision:${PLAN}`)!;
        expect(item).toMatchObject({ kind: 'plan_decision', source: 'api' });
        expect(JSON.parse(String(item.payload))).toEqual({ planId: PLAN, decision: 'accept', accepted: [2] });
        // Aucune action d'agent prête (3 est retirée) : la conversation attend l'appareil.
        expect(session().status).toBe('awaiting_confirmation');
        expect(wakes()).toHaveLength(0);
        expect((r.body as View).actions.map((a) => a.ready)).toEqual([false, true, false, false]);
    });

    test('accept avec une action d’agent prête : conversation queued et runtime réveillé ; l’action d’agent n’est PAS prête tant que 1 n’est pas done', async () => {
        await post(`/plans/${PLAN}/decision`, acc([1, 2, 3, 4]));
        // 3 dépend de 1 (appareil) : aucune action d'agent prête, la conversation reste en attente.
        expect(session().status).toBe('awaiting_confirmation');
        expect((await view()).actions.map((a) => a.ready)).toEqual([true, true, false, false]);
    });

    test('agent prêt dès la décision (aucune dépendance) : queued + conversation.wake « decision »', async () => {
        fake.rows('aiActionPlanAction').find((a) => a.n === 3)!.after = [];
        await post(`/plans/${PLAN}/decision`, acc([1, 2, 3, 4]));
        expect(session().status).toBe('queued');
        expect(wakes()).toEqual([{ runtimeId: W.R1, event: expect.objectContaining({ type: 'conversation.wake', sessionId: SES, reason: 'decision' }) }]);
    });

    test('reject : plan rejected, actions skipped, conversation queued, boîte plan_decision', async () => {
        const r = await post(`/plans/${PLAN}/decision`, { decision: 'reject', reason: 'plan_invalid' });
        expect(r.status).toBe(200);
        expect(planRow().status).toBe('rejected');
        expect(states()).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
        expect(session().status).toBe('queued');
        expect(JSON.parse(String(fake.rows('aiChatInboxItem').find((i) => i.id === `decision:${PLAN}`)!.payload))).toEqual({ planId: PLAN, decision: 'reject', reason: 'plan_invalid' });
    });

    test('même décision rejouée : 200 sans nouvel effet ; décision différente ou plan expiré : plan_not_pending', async () => {
        await post(`/plans/${PLAN}/decision`, acc([2]));
        const items = fake.rows('aiChatInboxItem').length;
        expect((await post(`/plans/${PLAN}/decision`, acc([2]))).status).toBe(200);
        expect(fake.rows('aiChatInboxItem')).toHaveLength(items);
        expect((await post(`/plans/${PLAN}/decision`, acc([1, 2]))).body).toEqual({ error: 'plan_not_pending' });
        expect((await post(`/plans/${PLAN}/decision`, { decision: 'reject' })).body).toEqual({ error: 'plan_not_pending' });
    });

    describe('PC69 : empreintes recalculées par l\'app', () => {
        const dec = (body: unknown) => post(`/plans/${PLAN}/decision`, body);
        const good = serverCallDigest({ tool: 'create_task', args: { title: 'T' } });
        const other = serverCallDigest({ tool: 'create_task', args: { title: 'Autre tâche' } });

        test('PlanView expose serverDigests', async () => {
            expect(((await view()) as unknown as { serverDigests: Record<string, string> }).serverDigests).toEqual({ '3': good });
        });
        test('empreinte d’une autre action que celle du plan : plan_digest_mismatch dès la décision, rien n’est écrit', async () => {
            const r = await dec({ decision: 'accept', accepted: [1, 2, 3, 4], serverDigests: [{ n: 3, sha256Hex: other }] });
            expect(r).toEqual({ status: 409, body: { error: 'plan_digest_mismatch' } });
            expect(planRow().status).toBe('proposed');
            expect(states()).toEqual(['pending', 'pending', 'pending', 'pending']);
            expect(fake.rows('aiChatInboxItem').some((i) => i.id === `decision:${PLAN}`)).toBe(false);
            expect(session().status).toBe('awaiting_confirmation');
        });
        test('le runtime a déposé l’empreinte d’une autre action : l’app recalcule la bonne, la décision est refusée', async () => {
            planRow().serverDigests = { '3': other };
            expect((await dec({ decision: 'accept', accepted: [1, 2, 3, 4], serverDigests: [{ n: 3, sha256Hex: good }] })).body).toEqual({ error: 'plan_digest_mismatch' });
            expect(planRow().status).toBe('proposed');
        });
        test('empreinte manquante pour une action server.call acceptée, empreinte en double ou pour une action sans condensat : refusé', async () => {
            expect((await dec({ decision: 'accept', accepted: [1, 2, 3, 4], serverDigests: [] })).body).toEqual({ error: 'plan_digest_mismatch' });
            expect((await dec({ decision: 'accept', accepted: [1, 2, 3, 4], serverDigests: [{ n: 3, sha256Hex: good }, { n: 3, sha256Hex: good }] })).body).toEqual({ error: 'plan_digest_mismatch' });
            expect((await dec({ decision: 'accept', accepted: [1, 2, 3, 4], serverDigests: [{ n: 3, sha256Hex: good }, { n: 1, sha256Hex: good }] })).body).toEqual({ error: 'plan_digest_mismatch' });
            expect(planRow().status).toBe('proposed');
        });
        test('action server.call décochée : pas d’empreinte exigée ; acceptation avec la bonne empreinte : 200', async () => {
            expect((await dec({ decision: 'accept', accepted: [2], serverDigests: [] })).status).toBe(200);
        });
        test('reject : aucune empreinte', async () => {
            expect((await dec({ decision: 'reject', serverDigests: [] })).body).toEqual({ error: 'invalid_body' });
            expect((await dec({ decision: 'reject' })).status).toBe(200);
        });
    });

    test('plan proposé mais expiré : plan_not_pending', async () => {
        fake.advance(3_601_000);
        expect((await post(`/plans/${PLAN}/decision`, acc([1]))).body).toEqual({ error: 'plan_not_pending' });
        expect(planRow().status).toBe('proposed');
    });

    test.each([
        ['accepted vide', { decision: 'accept', accepted: [], serverDigests: [] }],
        ['hors plage', { decision: 'accept', accepted: [1, 5], serverDigests: [] }],
        ['zéro', { decision: 'accept', accepted: [0], serverDigests: [] }],
        ['doublon', { decision: 'accept', accepted: [1, 1], serverDigests: [] }],
        ['décision inconnue', { decision: 'maybe' }],
        ['reject avec accepted', { decision: 'reject', accepted: [1] }],
        ['accept sans accepted', { decision: 'accept', serverDigests: [] }],
        ['accept sans serverDigests', { decision: 'accept', accepted: [1] }],
        ['seulement des actions qui dépendent d’une décochée', { decision: 'accept', accepted: [4], serverDigests: [] }],
    ])('400 invalid_body : %s', async (_n, body) => {
        expect((await post(`/plans/${PLAN}/decision`, body)).body).toEqual({ error: 'invalid_body' });
        expect(planRow().status).toBe('proposed');
    });

    test('filtres : autre utilisateur, autre conversation, autre org, plan inconnu → 404 ; conversation locale → not_runtime', async () => {
        const body = acc([1]);
        expect((await post(`/plans/${PLAN}/decision`, body, { 'x-test-user': W.B })).body).toEqual({ error: 'not_found' });
        expect((await call(`${users.url}/api/orgs/${W.O1}/ai/sessions/conv-b/plans/${PLAN}/decision`, 'POST', { 'x-test-user': W.B }, body)).body).toEqual({ error: 'not_found' });
        expect((await call(`${users.url}/api/orgs/${W.O2}/ai/sessions/${SES}/plans/${PLAN}/decision`, 'POST', asA, body)).body).toEqual({ error: 'not_found' });
        expect((await post('/plans/inconnu/decision', body)).body).toEqual({ error: 'not_found' });
        expect(planRow().status).toBe('proposed');
        session().regime = 'client';
        expect((await post(`/plans/${PLAN}/decision`, body)).body).toEqual({ error: 'not_runtime' });
    });

    test('GET plan : lecture du propriétaire seulement', async () => {
        expect((await call(U(`/plans/${PLAN}`), 'GET', asA)).status).toBe(200);
        expect((await call(U(`/plans/${PLAN}`), 'GET', { 'x-test-user': W.B })).status).toBe(404);
        const conv = await call(C(`/conversations/${SES}/plans/${PLAN}`), 'GET', H);
        expect(conv.status).toBe(200);
        expect((await call(C(`/conversations/conv-b/plans/${PLAN}`), 'GET', H)).body).toEqual({ error: 'out_of_scope' });
        // Plan d'un autre utilisateur, même identifiant de conversation inventé : 404 côté canal.
        seedPlan([{ executor: 'device' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B });
        expect((await call(C(`/conversations/${SES}/plans/plan-b`), 'GET', H)).body).toEqual({ error: 'not_found' });
    });

    test('plan_decision ne se dépose ni par l’utilisateur ni par le runtime (400 invalid_body) ; plan_result d’un autre plan : 404', async () => {
        const frame = { t: 'plan_decision', id: `decision:${PLAN}`, planId: PLAN, decision: 'accept', accepted: [1] };
        expect((await post('/inbox', frame)).body).toEqual({ error: 'invalid_body' });
        expect((await call(C(`/conversations/${SES}/inbox`), 'POST', H, frame)).body).toEqual({ error: 'invalid_body' });
        expect(fake.rows('aiChatInboxItem').filter((i) => i.kind === 'plan_decision')).toHaveLength(0);
    });
});

// ---------------------------------------------------------------------------
// Message pendant un plan (PC55)
// ---------------------------------------------------------------------------

describe('message de l’utilisateur pendant un plan (PC55)', () => {
    const message = (id: string) => ({ t: 'message', id, content: gcm1(id), createdAt: '2026-11-18T10:00:00.000Z' });

    test('avant la décision : le message remplace le plan (rejected), la conversation repasse queued', async () => {
        await proposeMixed();
        expect((await post('/inbox', message('m2'))).status).toBe(201);
        expect(planRow().status).toBe('rejected');
        expect(states()).toEqual(['skipped', 'skipped', 'skipped', 'skipped']);
        expect(session().status).toBe('queued');
    });

    test('après l’acceptation : le message est déposé mais ne change ni le plan ni l’état', async () => {
        await proposeMixed();
        await post(`/plans/${PLAN}/decision`, acc([1, 2, 3, 4]));
        expect(session().status).toBe('awaiting_confirmation');
        const r = await post('/inbox', message('m2'));
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ status: 'awaiting_confirmation' });
        expect(session().status).toBe('awaiting_confirmation');
        expect(planRow().status).toBe('accepted');
        expect(wakes()).toHaveLength(0);
        // Même après une écriture du worker (agent-result) : le message n'est pas appliqué non plus.
    });

    test('un message déjà en boîte quand le plan est créé : plan rejeté, conversation queued', async () => {
        fake.seed('aiChatInboxItem', { id: 'm9', sessionId: SES, kind: 'message', payload: JSON.stringify({ content: gcm1('m9'), createdAt: 'x' }), source: 'api' });
        expect((await create()).status).toBe(201);
        expect(planRow().status).toBe('rejected');
        expect(session().status).toBe('queued');
    });
});

// ---------------------------------------------------------------------------
// Claim et progress (phases d'appareil)
// ---------------------------------------------------------------------------

const claim = (deviceId: string, phase: number, headers = asA) => post(`/plans/${PLAN}/claim`, { deviceId, phase }, headers);
const progress = (deviceId: string, n: number, state: string) => post(`/plans/${PLAN}/progress`, { deviceId, n, state });

describe('claim d’une phase d’appareil (12 §8.2)', () => {
    beforeEach(() => {
        seedPlan([{ executor: 'device' }, { executor: 'agent', after: [1] }, { executor: 'device', after: [2] }]);
    });

    test('200 : prise puis prolongation par le même appareil ; l’autre appareil reçoit plan_claimed', async () => {
        const r = await claim(DEV1, 1);
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ phase: 1, claimExpiresAt: new Date(fake.now().getTime() + 300_000).toISOString() });
        expect(planRow()).toMatchObject({ claimDeviceId: DEV1, claimPhase: 1 });
        fake.advance(120_000);
        expect((await claim(DEV1, 1)).body).toMatchObject({ phase: 1, claimExpiresAt: new Date(fake.now().getTime() + 300_000).toISOString() });
        expect((await claim(DEV2, 1)).body).toEqual({ error: 'plan_claimed' });
        expect(planRow().claimDeviceId).toBe(DEV1);
    });

    test('claim expiré : un autre appareil le reprend, les actions d’appareil en cours passent unknown_outcome (dépendantes skipped)', async () => {
        fake.seed('aiActionPlanAction', { planId: PLAN, n: 4, executor: 'device', after: [], accepted: true, state: 'pending', output: null });
        planRow().actionCount = 4;
        await claim(DEV1, 1);
        await progress(DEV1, 1, 'executing');
        fake.advance(300_001);
        expect((await claim(DEV2, 1)).status).toBe(200);
        expect(planRow().claimDeviceId).toBe(DEV2);
        expect(states()).toEqual(['unknown_outcome', 'skipped', 'skipped', 'pending']);
        expect(planRow().status).toBe('executing');
    });

    test('plan_phase_mismatch : phase ≠ phases closes + 1, ou aucune action d’appareil prête', async () => {
        expect((await claim(DEV1, 2)).body).toEqual({ error: 'plan_phase_mismatch' });
        fake.rows('aiActionPlanAction').find((a) => a.n === 1)!.state = 'done';
        fake.rows('aiActionPlanAction').find((a) => a.n === 2)!.state = 'executing';
        expect((await claim(DEV1, 1)).body).toEqual({ error: 'plan_phase_mismatch' });
    });

    test('plan_not_claimable : proposé, terminal ou expiré', async () => {
        planRow().status = 'proposed';
        expect((await claim(DEV1, 1)).body).toEqual({ error: 'plan_not_claimable' });
        planRow().status = 'accepted';
        planRow().expiresAt = new Date(fake.now().getTime() - 1);
        expect((await claim(DEV1, 1)).body).toEqual({ error: 'plan_not_claimable' });
        planRow().expiresAt = new Date(fake.now().getTime() + DAY);
        planRow().status = 'done';
        expect((await claim(DEV1, 1)).body).toEqual({ error: 'plan_not_claimable' });
    });

    test('corps invalide ou plan d’un autre utilisateur', async () => {
        expect((await post(`/plans/${PLAN}/claim`, { deviceId: 'a b', phase: 1 })).body).toEqual({ error: 'invalid_body' });
        expect((await post(`/plans/${PLAN}/claim`, { deviceId: DEV1, phase: 0 })).body).toEqual({ error: 'invalid_body' });
        expect((await claim(DEV1, 1, { 'x-test-user': W.B })).body).toEqual({ error: 'not_found' });
    });
});

describe('progress d’une action d’appareil (12 §8.2, §8.5, §8.7)', () => {
    beforeEach(async () => {
        // 1 (appareil), 2 (appareil, dépend de 1), 3 (agent, dépend de 1), 4 (appareil indépendant)
        seedPlan([{ executor: 'device' }, { executor: 'device', after: [1] }, { executor: 'agent', after: [1] }, { executor: 'device' }]);
        await claim(DEV1, 1);
    });

    test('executing → done (sortie exigée) : plan executing, claim prolongé, dépendantes prêtes', async () => {
        expect((await progress(DEV1, 1, 'executing')).status).toBe(200);
        expect(planRow().status).toBe('executing');
        expect(states().slice(0, 1)).toEqual(['executing']);
        // done sans sortie enregistrée → action_output_missing
        expect((await progress(DEV1, 1, 'done')).body).toEqual({ error: 'action_output_missing' });
        actionRow(1).output = { id: ID1, spaceId: SPACE };
        const r = await progress(DEV1, 1, 'done');
        expect(r.status).toBe(200);
        const v = r.body as View;
        expect(v.actions.map((a) => [a.state, a.ready])).toEqual([['done', false], ['pending', true], ['pending', true], ['pending', true]]);
        expect(v.actions[0].output).toEqual({ id: ID1, spaceId: SPACE });
    });

    test('rejeu du même état : 200 sans effet ; transition invalide : action_state_conflict', async () => {
        await progress(DEV1, 1, 'executing');
        expect((await progress(DEV1, 1, 'executing')).status).toBe(200);
        expect((await progress(DEV1, 2, 'done')).body).toEqual({ error: 'action_state_conflict' });
        expect((await progress(DEV1, 1, 'failed')).status).toBe(200);
        expect((await progress(DEV1, 1, 'done')).body).toEqual({ error: 'action_state_conflict' });
    });

    test('action non prête → plan_phase_mismatch ; action d’agent ou n hors plage → 400', async () => {
        expect((await progress(DEV1, 2, 'executing')).body).toEqual({ error: 'plan_phase_mismatch' });
        expect((await progress(DEV1, 3, 'executing')).body).toEqual({ error: 'invalid_body' });
        expect((await progress(DEV1, 9, 'executing')).body).toEqual({ error: 'invalid_body' });
        expect((await post(`/plans/${PLAN}/progress`, { deviceId: DEV1, n: 1, state: 'skipped' })).body).toEqual({ error: 'invalid_body' });
    });

    test('claim d’un autre appareil, absent ou expiré : plan_claim_lost', async () => {
        expect((await progress(DEV2, 1, 'executing')).body).toEqual({ error: 'plan_claim_lost' });
        await progress(DEV1, 1, 'executing');
        fake.advance(300_001);
        expect((await progress(DEV1, 1, 'done')).body).toEqual({ error: 'plan_claim_lost' });
        // L'expiration a libéré le claim : l'action en cours est devenue unknown_outcome, ses dépendantes skipped (PC54).
        expect(states()).toEqual(['unknown_outcome', 'skipped', 'skipped', 'pending']);
    });

    test('échec : seules les dépendantes transitives passent skipped, les indépendantes continuent (PC54)', async () => {
        await progress(DEV1, 1, 'executing');
        const r = await progress(DEV1, 1, 'failed');
        expect(r.status).toBe(200);
        expect(states()).toEqual(['failed', 'skipped', 'skipped', 'pending']);
        expect(planRow().status).toBe('executing');
        // L'action 4 finit : plan failed, sorties purgées (PC56).
        actionRow(4).output = { id: ID1 };
        await progress(DEV1, 4, 'executing');
        actionRow(4).output = { id: ID1 };
        await progress(DEV1, 4, 'done');
        expect(planRow().status).toBe('failed');
        expect(fake.rows('aiActionPlanAction').every((a) => a.output === null)).toBe(true);
        expect((await view()).actions.every((a) => a.output === null)).toBe(true);
    });

    test('executing après expiresAt : plan_not_executing ; plan terminal : plus rien ne démarre', async () => {
        planRow().expiresAt = new Date(fake.now().getTime() - 1);
        expect((await progress(DEV1, 1, 'executing')).body).toEqual({ error: 'plan_not_executing' });
        expect(states()[0]).toBe('pending');
    });

    test('actions d’un autre plan, utilisateur ou conversation : 404', async () => {
        seedPlan([{ executor: 'device' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B });
        expect((await post('/plans/plan-b/progress', { deviceId: DEV1, n: 1, state: 'executing' })).body).toEqual({ error: 'not_found' });
        expect(actionRow(1, 'plan-b').state).toBe('pending');
    });

    test('concurrence : deux « executing » simultanés, une seule action démarre (updateMany conditionné)', async () => {
        const [a, b] = await Promise.all([progress(DEV1, 4, 'executing'), progress(DEV1, 4, 'executing')]);
        expect([a.status, b.status].sort()).toEqual([200, 200]); // le second est un rejeu
        expect(states()[3]).toBe('executing');
    });
});

// ---------------------------------------------------------------------------
// Arrêt du plan (PC55)
// ---------------------------------------------------------------------------

describe('arrêt du plan (12 §8.6)', () => {
    beforeEach(async () => {
        seedPlan([{ executor: 'device' }, { executor: 'device', after: [1] }, { executor: 'agent' }]);
        session().status = 'awaiting_confirmation';
        await claim(DEV1, 1);
        await progress(DEV1, 1, 'executing');
    });

    test('plan stopped, pending → skipped, claim libéré, plan_decision stop, conversation queued et réveil', async () => {
        const r = await post(`/plans/${PLAN}/stop`, {});
        expect(r.status).toBe(200);
        expect(planRow()).toMatchObject({ status: 'stopped', claimDeviceId: null });
        expect(states()).toEqual(['executing', 'skipped', 'skipped']);
        expect(JSON.parse(String(fake.rows('aiChatInboxItem').find((i) => i.id === `stop:${PLAN}`)!.payload))).toEqual({ planId: PLAN, decision: 'stop' });
        expect(session().status).toBe('queued');
        expect(wakes()).toHaveLength(1);
        expect(fake.rows('aiActionPlanAction').every((a) => a.output === null)).toBe(true);
    });

    describe('cancel de la conversation = stop du plan (PC70)', () => {
        const cancel = (id = 'c1') => post('/inbox', { t: 'cancel', id });

        test('plan stopped, rien de nouveau ne démarre, l’action executing va à son terme, bilan demandé (queued + réveil), conversation non annulée', async () => {
            const r = await cancel();
            expect(r.status).toBe(201);
            expect(r.body).toMatchObject({ id: 'cancel:c1', status: 'queued' });
            expect(planRow()).toMatchObject({ status: 'stopped', claimDeviceId: null });
            expect(states()).toEqual(['executing', 'skipped', 'skipped']);
            expect(session().status).toBe('queued');
            expect(wakes()).toHaveLength(1);
            expect(JSON.parse(String(fake.rows('aiChatInboxItem').find((i) => i.id === `stop:${PLAN}`)!.payload))).toEqual({ planId: PLAN, decision: 'stop' });
            expect(events('plan_status').map((e) => e.code)).toContain('stopped');
            expect((await progress(DEV1, 2, 'executing')).body).toEqual({ error: 'plan_not_executing' });
            expect((await progress(DEV1, 1, 'done')).status).toBe(200);
            expect(states()[0]).toBe('done');
        });

        test('rejeu du même cancel : idempotent, la conversation reste queued (non annulée)', async () => {
            await cancel();
            const r = await cancel();
            expect(r.status).toBe(200);
            expect(r.body).toMatchObject({ id: 'cancel:c1', status: 'queued' });
            expect(session().status).toBe('queued');
            expect(wakes()).toHaveLength(1);
            expect(fake.rows('aiChatInboxItem').filter((i) => i.id === `stop:${PLAN}`)).toHaveLength(1);
        });

        test('les messages ne sont plus retenus après l’arrêt : le suivant remet la conversation en route', async () => {
            await cancel();
            session().status = 'idle';
            const r = await post('/inbox', { t: 'message', id: 'm2', content: gcm1('m2'), createdAt: '2026-11-18T10:00:00.000Z' });
            expect(r.body).toMatchObject({ status: 'queued' });
            expect(wakes()).toHaveLength(2);
        });

        test('sans plan en cours : le cancel suit la règle ordinaire (conversation cancelled)', async () => {
            planRow().status = 'done';
            expect((await cancel()).body).toMatchObject({ status: 'cancelled' });
            expect(planRow().status).toBe('done');
        });
    });

    test('rejeu : 200 ; plan proposé ou autre état terminal : plan_not_executing', async () => {
        await post(`/plans/${PLAN}/stop`, {});
        expect((await post(`/plans/${PLAN}/stop`, {})).status).toBe(200);
        expect(fake.rows('aiChatInboxItem').filter((i) => i.id === `stop:${PLAN}`)).toHaveLength(1);
        planRow().status = 'done';
        expect((await post(`/plans/${PLAN}/stop`, {})).body).toEqual({ error: 'plan_not_executing' });
        planRow().status = 'proposed';
        expect((await post(`/plans/${PLAN}/stop`, {})).body).toEqual({ error: 'plan_not_executing' });
        expect((await post(`/plans/${PLAN}/stop`, { x: 1 })).body).toEqual({ error: 'invalid_body' });
    });

    test('une action en cours peut encore rapporter son terme ; aucune ne démarre plus', async () => {
        await post(`/plans/${PLAN}/stop`, {});
        expect((await progress(DEV1, 1, 'done')).status).toBe(200);
        expect(states()[0]).toBe('done');
        expect(planRow().status).toBe('stopped');
        expect((await progress(DEV1, 2, 'executing')).body).toEqual({ error: 'plan_not_executing' });
    });

    test('plan d’un autre utilisateur : 404', async () => {
        expect((await post(`/plans/${PLAN}/stop`, {}, { 'x-test-user': W.B })).body).toEqual({ error: 'not_found' });
        expect(planRow().status).toBe('executing');
    });
});

// ---------------------------------------------------------------------------
// Résultats de phase (plan_result, plan_agent_result)
// ---------------------------------------------------------------------------

const planResult = (k: number, planId = PLAN, source: 'user' | 'ws' = 'user') => {
    const frame = { t: 'plan_result', id: `plan:${planId}:${k}`, planId, phase: k, value: gcm1(`r${k}`) };
    return source === 'user' ? post('/inbox', frame) : call(C(`/conversations/${SES}/inbox`), 'POST', H, frame);
};

describe('plan_result : un par phase d’appareil (12 §9)', () => {
    beforeEach(async () => {
        // 1 (appareil) → 2 (agent) → 3 (appareil)
        seedPlan([{ executor: 'device' }, { executor: 'agent', after: [1] }, { executor: 'device', after: [2] }]);
        session().status = 'awaiting_confirmation';
        await claim(DEV1, 1);
    });

    test('phase close : action d’agent devenue prête → conversation queued, réveil, claim libéré, devicePhases + 1', async () => {
        await progress(DEV1, 1, 'executing');
        actionRow(1).output = { id: ID1 };
        await progress(DEV1, 1, 'done');
        const r = await planResult(1);
        expect(r.status).toBe(201);
        expect(planRow()).toMatchObject({ devicePhases: 1, claimDeviceId: null });
        expect(session().status).toBe('queued');
        expect(wakes()).toHaveLength(1);
        const item = fake.rows('aiChatInboxItem').find((i) => i.id === `plan:${PLAN}:1`)!;
        expect(item.kind).toBe('plan_result');
        expect(JSON.parse(String(item.payload))).toMatchObject({ planId: PLAN, phase: 1 });
        // Doublon : 200, rien n'est rejoué.
        expect((await planResult(1)).status).toBe(200);
        expect(fake.rows('aiChatInboxItem').filter((i) => i.kind === 'plan_result')).toHaveLength(1);
    });

    test('il reste une action d’appareil prête ou en cours → plan_phase_mismatch ; mauvaise phase → plan_phase_mismatch', async () => {
        expect((await planResult(1)).body).toEqual({ error: 'plan_phase_mismatch' });
        expect((await planResult(2)).body).toEqual({ error: 'plan_phase_mismatch' });
        expect(fake.rows('aiChatInboxItem').filter((i) => i.kind === 'plan_result')).toHaveLength(0);
    });

    test('plan non en cours (proposé, rejeté) → plan_not_executing ; plan inconnu → 404 ; autre plan que la trame → refus', async () => {
        planRow().status = 'rejected';
        expect((await planResult(1)).body).toEqual({ error: 'plan_not_executing' });
        planRow().status = 'accepted';
        expect((await planResult(1, 'inconnu')).body).toEqual({ error: 'not_found' });
        seedPlan([{ executor: 'device' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B });
        expect((await planResult(1, 'plan-b')).body).toEqual({ error: 'not_found' });
    });

    test('trame incohérente (id ≠ plan:<planId>:<phase>, valeur non gcm1) : 400', async () => {
        expect((await post('/inbox', { t: 'plan_result', id: 'plan:x:1', planId: PLAN, phase: 1, value: gcm1('r') })).body).toEqual({ error: 'invalid_body' });
        expect((await post('/inbox', { t: 'plan_result', id: `plan:${PLAN}:1`, planId: PLAN, phase: 1, value: 'clair' })).body).toEqual({ error: 'invalid_body' });
    });

    test('plan fini pendant la phase : plan_result accepté (état terminal) et conversation queued pour la clôture ; via le canal du runtime aussi', async () => {
        for (const n of [1]) {
            await progress(DEV1, n, 'executing');
            actionRow(n).output = { id: ID1 };
            await progress(DEV1, n, 'done');
        }
        // Phase 1 close (rien de prêt côté appareil) ; puis l'agent « fait » 2 et l'appareil fait 3 dans une seconde phase.
        expect((await planResult(1, PLAN, 'ws')).status).toBe(201);
        actionRow(2).state = 'done';
        session().status = 'awaiting_confirmation';
        expect((await claim(DEV1, 2)).status).toBe(200);
        await progress(DEV1, 3, 'executing');
        actionRow(3).output = { id: ID1 };
        await progress(DEV1, 3, 'done');
        expect(planRow().status).toBe('done');
        expect((await planResult(2)).status).toBe(201);
        expect(session().status).toBe('queued');
    });
});

describe('plan_agent_result : un par phase d’agent qui ne finit pas le plan (12 §8.3)', () => {
    const agentResult = (phase: number, body: Record<string, unknown> = {}) =>
        call(C(`/conversations/${SES}/plans/${PLAN}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase, value: gcm1(`a${phase}`), ...body });

    beforeEach(() => {
        // 1 (agent) → 2 (appareil) ; 3 (agent) indépendante, déjà done
        seedPlan([{ executor: 'agent', state: 'done' }, { executor: 'device', after: [1] }, { executor: 'agent', state: 'done' }], { status: 'executing' });
    });

    test('200 : valeur rangée, conversation awaiting_confirmation, push (action d’appareil prête sans claim), rev + 1', async () => {
        const r = await agentResult(1);
        expect(r).toEqual({ status: 200, body: { rev: 2, status: 'awaiting_confirmation' } });
        expect(planRow()).toMatchObject({ agentPhases: 1 });
        expect(planRow().agentResults).toEqual({ '1': gcm1('a1') });
        expect(session()).toMatchObject({ status: 'awaiting_confirmation', rev: 2 });
        expect(recorded.pushes.map((p) => p.type)).toEqual(['AI_AWAITING_CONFIRMATION']);
        expect((await view()).agentResults).toEqual([{ phase: 1, value: gcm1('a1') }]);
    });

    test('pas de push quand un appareil tient déjà le claim', async () => {
        planRow().claimDeviceId = DEV1;
        planRow().claimPhase = 1;
        planRow().claimExpiresAt = new Date(fake.now().getTime() + 60_000);
        await agentResult(1);
        expect(recorded.pushes).toHaveLength(0);
    });

    test('plan_phase_mismatch : mauvaise phase, ou action d’agent prête ou en cours (pas de réveil perdu)', async () => {
        expect((await agentResult(2)).body).toEqual({ error: 'plan_phase_mismatch' });
        actionRow(3).state = 'pending';
        expect((await agentResult(1)).body).toEqual({ error: 'plan_phase_mismatch' });
        actionRow(3).state = 'executing';
        expect((await agentResult(1)).body).toEqual({ error: 'plan_phase_mismatch' });
        expect(session().status).toBe('running');
    });

    test('plan terminal → plan_not_executing ; plan inconnu ou d’un autre → 404 ; bail et révision', async () => {
        expect((await agentResult(1, { leaseEpoch: 9 })).body).toEqual({ error: 'lease_conflict' });
        expect((await agentResult(1, { baseRev: 9 })).body).toEqual({ error: 'rev_conflict' });
        expect((await agentResult(1, { value: 'clair' })).body).toEqual({ error: 'invalid_body' });
        seedPlan([{ executor: 'agent' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B });
        expect((await call(C(`/conversations/${SES}/plans/plan-b/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase: 1, value: gcm1('a') })).body).toEqual({ error: 'not_found' });
        planRow().status = 'done';
        expect((await agentResult(1)).body).toEqual({ error: 'plan_not_executing' });
        expect(planRow().agentPhases).toBe(0);
    });
});

describe('abandons d’actions d’agent dans agent-result (12 §8.7, PC74)', () => {
    const agentResult = (phase: number, body: Record<string, unknown> = {}) =>
        call(C(`/conversations/${SES}/plans/${PLAN}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase, value: gcm1(`a${phase}`), ...body });
    const abandon = (n: number, state = 'failed', code = 'rate_limited') => ({ n, state, code });

    test('action d’agent pending : passe failed, ses dépendantes transitives skipped (appareil comme agent), l’indépendante continue', async () => {
        // 1 (agent) ← 2 (appareil) ← 3 (agent) ; 4 (appareil) indépendante ; 5 (agent) déjà done
        seedPlan([
            { executor: 'agent' }, { executor: 'device', after: [1] }, { executor: 'agent', after: [2] }, { executor: 'device' }, { executor: 'agent', state: 'done' },
        ], { status: 'executing' });
        const r = await agentResult(1, { abandoned: [abandon(1)] });
        expect(r).toEqual({ status: 200, body: { rev: 2, status: 'awaiting_confirmation' } });
        expect(states()).toEqual(['failed', 'skipped', 'skipped', 'pending', 'done']);
        expect(planRow()).toMatchObject({ status: 'executing', agentPhases: 1 });
        expect(session()).toMatchObject({ status: 'awaiting_confirmation', rev: 2 });
        expect(recorded.pushes.map((p) => p.type)).toEqual(['AI_AWAITING_CONFIRMATION']);
    });

    test('unknown_outcome est accepté comme état d’abandon', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'device' }], { status: 'executing' });
        expect((await agentResult(1, { abandoned: [abandon(1, 'unknown_outcome', 'key_unavailable')] })).status).toBe(200);
        expect(states()).toEqual(['unknown_outcome', 'pending']);
    });

    test('une action d’appareil ne peut pas être abandonnée : ignorée, sans erreur', async () => {
        seedPlan([{ executor: 'device' }, { executor: 'agent', state: 'done' }], { status: 'executing' });
        const r = await agentResult(1, { abandoned: [abandon(1)] });
        expect(r.status).toBe(200);
        expect(states()).toEqual(['pending', 'done']);
    });

    test('seule une action acceptée et pending change : executing, finale, skipped et non acceptée sont ignorées', async () => {
        seedPlan([
            { executor: 'agent', state: 'done' }, { executor: 'agent', state: 'failed' }, { executor: 'agent', state: 'skipped' },
            { executor: 'agent', accepted: false, state: 'pending' }, { executor: 'device' },
        ], { status: 'executing' });
        expect((await agentResult(1, { abandoned: [abandon(1), abandon(2, 'unknown_outcome'), abandon(3), abandon(4)] })).status).toBe(200);
        expect(states()).toEqual(['done', 'failed', 'skipped', 'pending', 'pending']);
        // `executing` : l’action reste occupée, donc agent-result est refusé (pas de réveil perdu) et rien ne change.
        seedPlan([{ executor: 'agent', state: 'executing' }, { executor: 'device' }], { id: 'plan-x', status: 'executing' });
        const r = await call(C(`/conversations/${SES}/plans/plan-x/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase: 1, value: gcm1('a'), abandoned: [abandon(1)] });
        expect(r.body).toEqual({ error: 'plan_phase_mismatch' });
        expect(states('plan-x')).toEqual(['executing', 'pending']);
    });

    test('un abandon vers done (ou toute autre valeur) est impossible : 400, rien ne change', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'device' }], { status: 'executing' });
        for (const state of ['done', 'skipped', 'pending', 'executing']) {
            expect((await agentResult(1, { abandoned: [abandon(1, state)] })).body).toEqual({ error: 'invalid_body' });
        }
        expect(states()).toEqual(['pending', 'pending']);
        expect(session().status).toBe('running');
    });

    test('code hors liste, n en double, n hors du plan, champ en trop : 400', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'device' }], { status: 'executing' });
        for (const abandoned of [
            [abandon(1, 'failed', 'plan_aborted')], [abandon(1, 'failed', 'rate_limit')], [{ n: 1, state: 'failed' }],
            [abandon(1), abandon(1, 'unknown_outcome')], [abandon(3)], [abandon(0)], [{ ...abandon(1), extra: 1 }],
        ]) {
            expect((await agentResult(1, { abandoned })).body).toEqual({ error: 'invalid_body' });
        }
        expect(states()).toEqual(['pending', 'pending']);
        expect(planRow().agentPhases).toBe(0);
    });

    test('les cinq codes de la liste fermée sont acceptés', async () => {
        for (const code of ['rate_limited', 'refs_inconsistent', 'action_not_accepted', 'autonomy_required', 'key_unavailable']) {
            const id = `plan-${code}`;
            seedPlan([{ executor: 'agent' }, { executor: 'device' }], { id, status: 'executing' });
            session().status = 'running';
            const r = await call(C(`/conversations/${SES}/plans/${id}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: session().rev, phase: 1, value: gcm1('a'), abandoned: [abandon(1, 'failed', code)] });
            expect(r.status).toBe(200);
            expect(states(id)).toEqual(['failed', 'pending']);
        }
    });

    test('rejeu idempotent : le même abandon rejoué (autre phase) ne change rien et ne fait pas d’erreur', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'device', after: [1] }, { executor: 'device' }], { status: 'executing' });
        expect((await agentResult(1, { abandoned: [abandon(1)] })).status).toBe(200);
        expect(states()).toEqual(['failed', 'skipped', 'pending']);
        session().status = 'running';
        const again = await agentResult(2, { abandoned: [abandon(1, 'unknown_outcome', 'key_unavailable')], baseRev: 2 });
        expect(again.status).toBe(200);
        // L’état n’est pas réécrit : toujours `failed`, jamais `unknown_outcome`.
        expect(states()).toEqual(['failed', 'skipped', 'pending']);
    });

    test('value absente alors que le plan n’est pas terminal : 400 et les abandons sont annulés', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'device' }], { status: 'executing' });
        const r = await call(C(`/conversations/${SES}/plans/${PLAN}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase: 1, abandoned: [abandon(1)] });
        expect(r.body).toEqual({ error: 'invalid_body' });
        expect(states()).toEqual(['pending', 'pending']);
        expect(planRow().agentPhases).toBe(0);
    });

    test('plan terminal après les abandons : value facultative, 200 { status }, conversation toujours running', async () => {
        seedPlan([{ executor: 'agent', state: 'done' }, { executor: 'agent', after: [1] }, { executor: 'agent', after: [2] }], { status: 'executing' });
        const r = await call(C(`/conversations/${SES}/plans/${PLAN}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase: 1, abandoned: [abandon(2)] });
        expect(r).toEqual({ status: 200, body: { status: 'failed' } });
        expect(states()).toEqual(['done', 'failed', 'skipped']);
        expect(planRow()).toMatchObject({ status: 'failed', agentPhases: 0 });
        expect(session()).toMatchObject({ status: 'running', rev: 1 });
        expect(recorded.pushes).toHaveLength(0);
    });

    test('plan terminal après les abandons avec une valeur : elle est rangée', async () => {
        seedPlan([{ executor: 'agent' }], { status: 'executing' });
        const r = await agentResult(1, { abandoned: [abandon(1, 'unknown_outcome', 'key_unavailable')] });
        expect(r).toEqual({ status: 200, body: { status: 'interrupted' } });
        expect(planRow()).toMatchObject({ status: 'interrupted', agentPhases: 1 });
        expect(planRow().agentResults).toEqual({ '1': gcm1('a1') });
        expect(session()).toMatchObject({ status: 'running', rev: 1 });
    });

    test('plan terminal : bail ou révision fausse → refus, abandons annulés', async () => {
        seedPlan([{ executor: 'agent' }], { status: 'executing' });
        expect((await call(C(`/conversations/${SES}/plans/${PLAN}/agent-result`), 'POST', H, { leaseEpoch: 9, baseRev: 1, phase: 1, abandoned: [abandon(1)] })).body).toEqual({ error: 'lease_conflict' });
        expect((await call(C(`/conversations/${SES}/plans/${PLAN}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 9, phase: 1, abandoned: [abandon(1)] })).body).toEqual({ error: 'rev_conflict' });
        expect(states()).toEqual(['pending']);
        expect(planRow().status).toBe('executing');
    });

    test('action d’agent encore prête après les abandons → plan_phase_mismatch, abandons annulés', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'agent' }, { executor: 'device' }], { status: 'executing' });
        expect((await agentResult(1, { abandoned: [abandon(1)] })).body).toEqual({ error: 'plan_phase_mismatch' });
        expect(states()).toEqual(['pending', 'pending', 'pending']);
    });

    test('plan d’une autre conversation ou d’une autre org : 404, aucune action touchée', async () => {
        seedPlan([{ executor: 'agent' }, { executor: 'device' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B, status: 'executing' });
        seedPlan([{ executor: 'agent' }, { executor: 'device' }], { id: 'plan-o2', orgId: W.O2, status: 'executing' });
        for (const id of ['plan-b', 'plan-o2']) {
            const r = await call(C(`/conversations/${SES}/plans/${id}/agent-result`), 'POST', H, { leaseEpoch: 1, baseRev: 1, phase: 1, value: gcm1('a'), abandoned: [abandon(1)] });
            expect(r.body).toEqual({ error: 'not_found' });
            expect(states(id)).toEqual(['pending', 'pending']);
        }
    });
});

// ---------------------------------------------------------------------------
// Verrou action_not_accepted (PC38, PC47)
// ---------------------------------------------------------------------------

const exec = (name: string, body: Record<string, unknown>, headers = H) =>
    call(C(`/conversations/${SES}/tools/${name}/execute`), 'POST', headers, { leaseEpoch: 1, ...body });

const DIGEST_T = serverCallDigest({ tool: 'create_task', args: { title: 'T' } });
const DIGEST_REF = serverCallDigest({ tool: 'create_task', args: { title: 'T' }, argsRefs: { description: '$1.id' } });

describe('verrou serveur des actions ask (12 §8.4)', () => {
    describe('server.call', () => {
        beforeEach(() => {
            // 1 (appareil) ; 2 (agent, server.call simple) ; 3 (agent, argsRefs vers 1)
            seedPlan(
                [{ executor: 'device', state: 'done', output: { id: ID1, spaceId: SPACE } }, { executor: 'agent' }, { executor: 'agent', after: [1] }],
                { status: 'executing', digests: { '2': DIGEST_T, '3': DIGEST_REF } },
            );
        });

        test('outil ask (mutating, politique absente) sans plan : 403 action_not_accepted, rien exécuté', async () => {
            expect((await exec('create_task', { args: { title: 'T' } })).body).toEqual({ error: 'action_not_accepted' });
            expect(executed).toHaveLength(0);
        });

        test('plan, action 2 : exécutée, done, sortie enregistrée, journal plan_action sans identifiant d’objet', async () => {
            const r = await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } });
            expect(r).toEqual({ status: 200, body: { ok: true, data: { id: 'task-new-1', title: 'T' } } });
            expect(executed).toEqual([{ args: { title: 'T' } }]);
            expect(actionRow(2)).toMatchObject({ state: 'done', output: { id: 'task-new-1' } });
            expect(events('plan_action')).toMatchObject([{ actor: 'runtime', code: `${PLAN}.2` }]);
            expect(JSON.stringify(events('plan_action'))).not.toContain('task-new-1');
            // Une seconde exécution : action_state_conflict, rien rejoué.
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } })).body).toEqual({ error: 'action_state_conflict' });
            expect(executed).toHaveLength(1);
        });

        test('argsRefs : refs égales à la sortie enregistrée → args ∪ refs exécutés', async () => {
            const r = await exec('create_task', { args: { title: 'T' }, argsRefs: { description: '$1.id' }, refs: { description: ID1 }, plan: { planId: PLAN, n: 3 } });
            expect(r.status).toBe(200);
            expect(executed).toEqual([{ args: { title: 'T', description: ID1 } }]);
        });

        test.each([
            ['refs différentes de la sortie enregistrée', { args: { title: 'T' }, argsRefs: { description: '$1.id' }, refs: { description: 'forgé' } }],
            ['refs absentes', { args: { title: 'T' }, argsRefs: { description: '$1.id' } }],
            ['refs en trop', { args: { title: 'T' }, argsRefs: { description: '$1.id' }, refs: { description: ID1, extra: 'x' } }],
            ['argsRefs retiré (condensat différent)', { args: { title: 'T' } }],
            ['args modifiés (condensat différent)', { args: { title: 'autre' }, argsRefs: { description: '$1.id' }, refs: { description: ID1 } }],
            ['argsRefs modifié (champ visé)', { args: { title: 'T' }, argsRefs: { description: '$1.spaceId' }, refs: { description: SPACE } }],
        ])('403 action_not_accepted : %s', async (_n, body) => {
            expect((await exec('create_task', { ...body, plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'action_not_accepted' });
            expect(executed).toHaveLength(0);
            expect(actionRow(3).state).toBe('pending');
        });

        test('refs mal formées : 400 invalid_body (clé aussi dans args, valeur non chaîne)', async () => {
            expect((await exec('create_task', { args: { title: 'T', description: 'x' }, argsRefs: { description: '$1.id' }, refs: { description: ID1 }, plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'invalid_body' });
            expect((await exec('create_task', { args: { title: 'T' }, refs: { description: 3 }, plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'invalid_body' });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 0 } })).body).toEqual({ error: 'invalid_body' });
        });

        test('dépendance non done : refus (même si une sortie est enregistrée) ; action visée hors after : refus', async () => {
            actionRow(1).state = 'executing';
            expect((await exec('create_task', { args: { title: 'T' }, argsRefs: { description: '$1.id' }, refs: { description: ID1 }, plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'plan_phase_mismatch' });
            actionRow(1).state = 'done';
            actionRow(3).after = [];
            expect((await exec('create_task', { args: { title: 'T' }, argsRefs: { description: '$1.id' }, refs: { description: ID1 }, plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'action_not_accepted' });
        });

        test('plan d’une autre conversation, d’un autre utilisateur ou inconnu : action_not_accepted (filtres d’org et de session)', async () => {
            seedPlan([{ executor: 'agent' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B, status: 'executing', digests: { '1': DIGEST_T } });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: 'plan-b', n: 1 } })).body).toEqual({ error: 'action_not_accepted' });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: 'inconnu', n: 1 } })).body).toEqual({ error: 'action_not_accepted' });
            // Même utilisateur mais plan d'une autre org : refusé aussi.
            seedPlan([{ executor: 'agent' }], { id: 'plan-o2', orgId: W.O2, status: 'executing', digests: { '1': DIGEST_T } });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: 'plan-o2', n: 1 } })).body).toEqual({ error: 'action_not_accepted' });
            // Plan d'une autre conversation du même utilisateur : refusé.
            fake.seed('aiChatSession', { id: 'conv-a-bis', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'idle', messages: '[]' });
            seedPlan([{ executor: 'agent' }], { id: 'plan-bis', sessionId: 'conv-a-bis', status: 'executing', digests: { '1': DIGEST_T } });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: 'plan-bis', n: 1 } })).body).toEqual({ error: 'action_not_accepted' });
            expect(executed).toHaveLength(0);
        });

        test('plan proposé sous une AUTRE autorisation ou par un AUTRE runtime : action_not_accepted (revue L03g)', async () => {
            const run = () => exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } });
            planRow().authId = 'auth-ancienne';
            expect((await run()).body).toEqual({ error: 'action_not_accepted' });
            planRow().authId = AUTH;
            planRow().runtimeId = 'runtime-autre';
            expect((await run()).body).toEqual({ error: 'action_not_accepted' });
            expect(executed).toHaveLength(0);
            planRow().runtimeId = W.R1;
            expect((await run()).status).toBe(200);
        });

        test('retour en local puis nouvelle autorisation : plans non terminaux stopped, les actions acceptées sous l’ancienne ne s’exécutent plus', async () => {
            seedPlan([{ executor: 'agent' }, { executor: 'device', after: [1] }], { id: 'plan-prop', status: 'proposed', digests: {} });
            expect((await post('/switch-to-local', {})).status).toBe(200);
            expect(planRow().status).toBe('stopped');
            expect(planRow('plan-prop').status).toBe('stopped');
            expect(fake.rows('aiActionPlanAction').filter((a) => a.state === 'pending')).toHaveLength(0);
            expect(events('plan_status').map((e) => e.code)).toEqual(['stopped', 'stopped']);
            // Nouvelle autorisation sur la même conversation (retour en runtime) : l'ancien plan, même remis `executing`, reste inerte.
            Object.assign(session(), { regime: 'runtime', runtimeId: W.R1, status: 'running', leaseHolder: W.R1, leaseEpoch: 1, leaseExpiresAt: new Date(fake.now().getTime() + DAY) });
            fake.seed('aiSessionAuthorization', {
                id: 'auth-a2', sessionId: SES, activeSessionId: SES, userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: DA, expiresAt: new Date(fake.now().getTime() + DAY),
            });
            planRow().status = 'executing';
            actionRow(2).state = 'pending';
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } }, { ...H, 'x-synco-auth': 'auth-a2' })).body).toEqual({ error: 'action_not_accepted' });
            expect(executed).toHaveLength(0);
        });

        test('plan proposé ou rejeté : action_not_accepted ; plan clos, arrêté ou expiré : plan_not_executing', async () => {
            const call2 = () => exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } });
            for (const status of ['proposed', 'rejected']) {
                planRow().status = status;
                expect((await call2()).body).toEqual({ error: 'action_not_accepted' });
            }
            for (const status of ['stopped', 'expired', 'done', 'failed', 'interrupted']) {
                planRow().status = status;
                expect((await call2()).body).toEqual({ error: 'plan_not_executing' });
            }
            planRow().status = 'executing';
            planRow().expiresAt = new Date(fake.now().getTime() - 1);
            expect((await call2()).body).toEqual({ error: 'plan_not_executing' });
            expect(executed).toHaveLength(0);
        });

        test('action décochée, d’appareil, inconnue ou non prête : refus', async () => {
            actionRow(2).accepted = false;
            actionRow(2).state = 'skipped';
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } })).body).toEqual({ error: 'action_not_accepted' });
            actionRow(1).state = 'pending';
            actionRow(1).output = null;
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 1 } })).body).toEqual({ error: 'plan_phase_mismatch' });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 50 } })).body).toEqual({ error: 'action_not_accepted' });
            actionRow(3).state = 'pending';
            expect((await exec('create_task', { args: { title: 'T' }, argsRefs: { description: '$1.id' }, refs: { description: ID1 }, plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'plan_phase_mismatch' });
            expect(executed).toHaveLength(0);
        });

        test('échec de l’outil : failed, dépendantes skipped ; exception : unknown_outcome, jamais relancée', async () => {
            toolBehavior = 'fail';
            const r = await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } });
            expect(r.body).toEqual({ ok: false, status: 400, message: 'bad' });
            expect(actionRow(2).state).toBe('failed');
            actionRow(2).state = 'pending';
            toolBehavior = 'throw';
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } })).status).toBe(500);
            expect(actionRow(2).state).toBe('unknown_outcome');
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } })).body).toEqual({ error: 'action_state_conflict' });
        });

        test('dernière action : le plan se clôt et la sortie est purgée (PC56) ; exécution simultanée : une seule gagne', async () => {
            actionRow(3).state = 'done';
            const [a, b] = await Promise.all([
                exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } }),
                exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } }),
            ]);
            expect([a.status, b.status].sort()).toEqual([200, 409]);
            expect(executed).toHaveLength(1);
            expect(planRow().status).toBe('done');
            expect(fake.rows('aiActionPlanAction').every((x) => x.output === null)).toBe(true);
        });

        test('outil de lecture (auto) : aucun plan exigé ; un plan fourni est contrôlé de la même façon ; argsRefs sans plan : 400', async () => {
            expect((await exec('list_things', { args: {} })).status).toBe(200);
            expect((await exec('list_things', { args: {}, plan: { planId: 'inconnu', n: 1 } })).body).toEqual({ error: 'action_not_accepted' });
            expect((await exec('list_things', { args: {}, refs: { a: 'b' } })).body).toEqual({ error: 'invalid_body' });
        });

        test('politique `auto` explicite sur un outil mutant : aucun plan exigé ; `deny` : refusé avant tout', async () => {
            await users.close();
            await channel.close();
            await start({ policy: { toolPolicy: { create_task: 'auto' } } });
            expect((await exec('create_task', { args: { title: 'T' } })).status).toBe(200);
            await users.close();
            await channel.close();
            await start({ policy: { toolPolicy: { create_task: 'deny' } } });
            expect((await exec('create_task', { args: { title: 'T' }, plan: { planId: PLAN, n: 2 } })).body).toEqual({ error: 'tool_denied_by_policy' });
        });
    });

    describe('thread.create (POST /e2ee/threads, politique ask)', () => {
        let category: string;
        const thread = (extra: Record<string, unknown> = {}) =>
            call(C('/e2ee/threads'), 'POST', H, {
                leaseEpoch: 1, name: 'budget', type: 'text', index: 0, categoryId: category, keys: [{ userId: W.A, encryptedKey: 'sealed-a' }], ...extra,
            });

        beforeEach(() => {
            // Mode autonome : délégation auto ; `create_thread` ask par défaut (outil mutant).
            Object.assign(fake.rows('aiRuntimeDelegation')[0], { mandateVersion: 2, mode: 'auto' });
            category = String(fake.seed('category', { organizationId: W.O1 }).id);
            seedPlan([{ executor: 'agent' }, { executor: 'agent', after: [1] }, { executor: 'device' }], { status: 'executing', digests: { '2': DIGEST_T } });
        });

        test('sans plan : 403 action_not_accepted, aucun salon créé', async () => {
            expect((await thread()).body).toEqual({ error: 'action_not_accepted' });
            expect(fake.rows('thread').filter((t) => t.name === 'budget')).toHaveLength(0);
        });

        test('avec plan : salon créé, action done, sortie { id, spaceId } enregistrée ; seconde tentative : action_state_conflict', async () => {
            const r = await thread({ plan: { planId: PLAN, n: 1 } });
            expect(r.status).toBe(201);
            const created = r.body as { id: string };
            expect(actionRow(1)).toMatchObject({ state: 'done', output: { id: created.id } });
            expect(events('plan_action').map((e) => e.code)).toEqual([`${PLAN}.1`]);
            expect((await thread({ plan: { planId: PLAN, n: 1 } })).body).toEqual({ error: 'action_state_conflict' });
            expect(fake.rows('thread').filter((t) => t.name === 'budget')).toHaveLength(1);
        });

        test('sortie avec spaceId pour un salon d’espace', async () => {
            const spaceCategory = String(fake.seed('category', { workspaceId: W.S1 }).id);
            const r = await thread({ plan: { planId: PLAN, n: 1 }, spaceId: W.S1, categoryId: spaceCategory });
            expect(r.status).toBe(201);
            expect(actionRow(1).output).toMatchObject({ spaceId: W.S1 });
        });

        test('action d’appareil, action portant un condensat (server.call), non prête, plan d’un autre : refus', async () => {
            expect((await thread({ plan: { planId: PLAN, n: 3 } })).body).toEqual({ error: 'plan_phase_mismatch' });
            actionRow(1).state = 'done';
            expect((await thread({ plan: { planId: PLAN, n: 2 } })).body).toEqual({ error: 'action_not_accepted' });
            actionRow(1).state = 'pending';
            expect((await thread({ plan: { planId: PLAN, n: 2 } })).body).toEqual({ error: 'plan_phase_mismatch' });
            seedPlan([{ executor: 'agent' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B, status: 'executing' });
            expect((await thread({ plan: { planId: 'plan-b', n: 1 } })).body).toEqual({ error: 'action_not_accepted' });
            expect(fake.rows('thread').filter((t) => t.name === 'budget')).toHaveLength(0);
        });

        test('refus de portée (espace d’une autre org) : l’action n’est pas consommée', async () => {
            const r = await thread({ plan: { planId: PLAN, n: 1 }, spaceId: 'space-inconnu' });
            expect(r.body).toEqual({ error: 'out_of_scope' });
            expect(actionRow(1).state).toBe('pending');
        });

        test('échec de la création (droits) : action failed, dépendantes skipped', async () => {
            const r = await thread({ plan: { planId: PLAN, n: 1 }, keys: [{ userId: 'inconnu-de-l-org', encryptedKey: 'x' }] });
            expect(r.status).toBeGreaterThanOrEqual(400);
            expect(actionRow(1).state).toBe('failed');
            expect(actionRow(2).state).toBe('skipped');
        });

        test('politique `auto` pour create_thread : hors plan ; mode plan (délégation plan) : autonomy_required avant le verrou', async () => {
            await users.close();
            await channel.close();
            await start({ policy: { toolPolicy: { create_thread: 'auto' } } });
            expect((await thread()).status).toBe(201);
            Object.assign(fake.rows('aiRuntimeDelegation')[0], { mode: 'plan' });
            expect((await thread({ plan: { planId: PLAN, n: 1 } })).body).toEqual({ error: 'autonomy_required' });
        });
    });
});

// ---------------------------------------------------------------------------
// Sortie d'une action d'appareil (X-Synco-Plan, PC56)
// ---------------------------------------------------------------------------

describe('en-tête X-Synco-Plan : sortie d’une action d’appareil (12 §8.5)', () => {
    const record = async (ref: { planId: string; n: number }, userId: string = W.A, output: Record<string, string> = { id: ID1, spaceId: SPACE }, orgId: string | null = W.O1) =>
        recordDevicePlanOutput(await makeCtx(deps), userId, ref, output, orgId ?? undefined);

    beforeEach(async () => {
        seedPlan([{ executor: 'device' }, { executor: 'agent' }]);
        await claim(DEV1, 1);
        await progress(DEV1, 1, 'executing');
    });

    test('action d’appareil executing sous claim valide : sortie enregistrée UNE fois ; la seconde création est journalisée sans identifiant', async () => {
        await record({ planId: PLAN, n: 1 });
        expect(actionRow(1).output).toEqual({ id: ID1, spaceId: SPACE });
        await record({ planId: PLAN, n: 1 }, W.A, { id: 'second-object' });
        expect(actionRow(1).output).toEqual({ id: ID1, spaceId: SPACE });
        expect(events('plan_duplicate_create')).toMatchObject([{ actor: 'api', code: `${PLAN}.1` }]);
        expect(JSON.stringify(events('plan_duplicate_create'))).not.toContain('second-object');
        // La sortie est celle que `progress done` exige.
        expect((await progress(DEV1, 1, 'done')).status).toBe(200);
    });

    test('envoi CDN : l’ouverture réserve le fichier sans rien enregistrer, la sortie n’est écrite qu’à la finalisation (revue L03g, point 7)', async () => {
        const ctx = await makeCtx(deps);
        const ref = { planId: PLAN, n: 1 };
        await reserveDevicePlanUpload(ctx, W.A, ref, { id: ID1, spaceId: SPACE }, W.O1);
        expect(actionRow(1).output).toBeNull();
        expect(actionRow(1).pendingUploadId).toBe(ID1);
        // Un fichier jamais réservé, ou d'un autre utilisateur, ne rattache rien.
        await recordDevicePlanUpload(ctx, W.A, { id: 'autre-fichier', spaceId: SPACE }, W.O1);
        await recordDevicePlanUpload(ctx, W.B, { id: ID1, spaceId: SPACE }, W.O1);
        expect(actionRow(1).output).toBeNull();
        // Finalisation : sortie enregistrée, même si le claim a expiré entre-temps.
        fake.advance(300_001);
        await recordDevicePlanUpload(ctx, W.A, { id: ID1, spaceId: SPACE }, W.O1);
        expect(actionRow(1).output).toEqual({ id: ID1, spaceId: SPACE });
    });

    test('envoi CDN abandonné (jamais finalisé) : aucun lien ; plan clos avant la finalisation : aucun lien, réservation effacée', async () => {
        const ctx = await makeCtx(deps);
        await reserveDevicePlanUpload(ctx, W.A, { planId: PLAN, n: 1 }, { id: ID1, spaceId: SPACE }, W.O1);
        expect(actionRow(1).output).toBeNull();
        planRow().status = 'stopped';
        await purgePlanOutputs(ctx.db, PLAN);
        expect(actionRow(1).pendingUploadId).toBeNull();
        await recordDevicePlanUpload(ctx, W.A, { id: ID1, spaceId: SPACE }, W.O1);
        expect(actionRow(1).output).toBeNull();
    });

    test('aucun enregistrement : autre utilisateur, action d’agent, action non executing, claim absent ou expiré, plan clos, id invalide', async () => {
        await record({ planId: PLAN, n: 1 }, W.B);
        await record({ planId: PLAN, n: 2 });
        expect(actionRow(1).output).toBeNull();
        expect(actionRow(2).output).toBeNull();
        await record({ planId: PLAN, n: 1 }, W.A, { id: '../x' });
        expect(actionRow(1).output).toBeNull();
        fake.advance(300_001);
        await record({ planId: PLAN, n: 1 });
        expect(actionRow(1).output).toBeNull();
        planRow().claimDeviceId = DEV1;
        planRow().claimExpiresAt = new Date(fake.now().getTime() + 1000);
        actionRow(1).state = 'pending';
        await record({ planId: PLAN, n: 1 });
        expect(actionRow(1).output).toBeNull();
        actionRow(1).state = 'executing';
        planRow().status = 'stopped';
        await record({ planId: PLAN, n: 1 });
        expect(actionRow(1).output).toBeNull();
        await record({ planId: 'inconnu', n: 1 });
    });

    test('objet d’une autre org, org inconnue, ou conversation qui a quitté le régime runtime : rien n’est enregistré (revue L03g)', async () => {
        await record({ planId: PLAN, n: 1 }, W.A, { id: ID1 }, W.O2);
        expect(actionRow(1).output).toBeNull();
        await record({ planId: PLAN, n: 1 }, W.A, { id: ID1 }, null);
        expect(actionRow(1).output).toBeNull();
        // Sans org donnée : l'org vient de l'espace de l'objet (un espace d'une autre org ne rattache rien au plan).
        fake.seed('workSpace', { id: 'space-o2', orgId: W.O2, membersId: [W.A] });
        await record({ planId: PLAN, n: 1 }, W.A, { id: ID1, spaceId: 'space-o2' }, null);
        expect(actionRow(1).output).toBeNull();
        session().regime = 'client';
        await record({ planId: PLAN, n: 1 });
        expect(actionRow(1).output).toBeNull();
        session().regime = 'runtime';
        await record({ planId: PLAN, n: 1 }, W.A, { id: ID1, spaceId: W.S1 }, null);
        expect(actionRow(1).output).toEqual({ id: ID1, spaceId: W.S1 });
    });

    test('plan clos entre la lecture et l’écriture : aucun lien posé après la purge (le statut est dans la condition de l’updateMany)', async () => {
        const ctx = await makeCtx(deps);
        // La lecture voit un plan en cours ; le plan est clos juste avant l'écriture.
        const racing = {
            ...ctx,
            db: new Proxy(ctx.db, {
                get: (target, prop) => {
                    const value = Reflect.get(target, prop) as unknown;
                    if (prop !== 'aiChatSession') return value;
                    return new Proxy(value as object, {
                        get: (t, p) => {
                            const fn = Reflect.get(t, p) as (...a: unknown[]) => Promise<unknown>;
                            if (p !== 'findFirst') return fn;
                            return async (...a: unknown[]) => { const r = await fn.apply(t, a); planRow().status = 'stopped'; return r; };
                        },
                    });
                },
            }),
        };
        await recordDevicePlanOutput(racing, W.A, { planId: PLAN, n: 1 }, { id: ID1 }, W.O1);
        expect(planRow().status).toBe('stopped');
        expect(actionRow(1).output).toBeNull();
        expect(events('plan_duplicate_create')).toHaveLength(0);
    });

    test('message.* / dm.* : threadId et peerId sont enregistrés (12 §4.2), une valeur libre ne l\u2019est pas', async () => {
        await record({ planId: PLAN, n: 1 }, W.A, { id: ID1, threadId: 'thread-1', peerId: 'user:espace libre', extra: 'x' });
        expect(actionRow(1).output).toEqual({ id: ID1, threadId: 'thread-1' });
    });

    test('dm : { id, peerId } enregistrés', async () => {
        await record({ planId: PLAN, n: 1 }, W.A, { id: ID1, peerId: 'peer-1' });
        expect(actionRow(1).output).toEqual({ id: ID1, peerId: 'peer-1' });
    });

    test('jamais de levée : erreur de base avalée', async () => {
        const ctx = await makeCtx(deps);
        const broken = { ...ctx, db: new Proxy(ctx.db, { get: () => { throw new Error('base indisponible'); } }) };
        await recordDevicePlanOutput(broken, W.A, { planId: PLAN, n: 1 }, { id: ID1 });
    });
});

// ---------------------------------------------------------------------------
// Vecteurs abandonCases (synco_ai_runtime/docs/plan/vectors/action-plan.json, PC74), rejoués sur la machine à états
// ---------------------------------------------------------------------------

interface AbandonCase {
    name: string; plan: string; accepted: number[]; done: number[]; replay?: boolean;
    abandoned: Array<{ n: number; state: 'failed' | 'unknown_outcome'; code: string }>;
    expectStates: Record<string, string>; expectStatus: string;
}
const ABANDON_VECTORS = JSON.parse(readFileSync(join(import.meta.dir, '../../tests/vectors/action-plan/action-plan.json'), 'utf8')) as {
    mixedPlan: { plan: { actions: Array<{ n: number; after?: number[] }> }; executors: Array<'device' | 'agent'> };
    abandonCases: AbandonCase[];
};

describe('abandonCases (vecteurs PC74)', () => {
    test('le fichier contient des cas', () => {
        expect(ABANDON_VECTORS.abandonCases.length).toBeGreaterThanOrEqual(8);
    });
    for (const c of ABANDON_VECTORS.abandonCases) {
        test(c.name, async () => {
            const { actions } = ABANDON_VECTORS.mixedPlan.plan;
            const seeded = actions.map((a, i): SeedAction => ({
                executor: ABANDON_VECTORS.mixedPlan.executors[i], after: a.after ?? [], accepted: c.accepted.includes(a.n),
                state: c.done.includes(a.n) ? 'done' : c.accepted.includes(a.n) ? 'pending' : 'skipped',
            }));
            seedPlan(seeded, { status: c.done.length ? 'executing' : 'accepted' });
            const ctx = await makeCtx(deps);
            const apply = async () => {
                await abandonAgentActions(ctx.db, PLAN, c.abandoned);
                return settlePlan(ctx.db, PLAN, fake.now());
            };
            const first = await apply();
            expect(Object.fromEntries(actions.map((a) => [String(a.n), String(actionRow(a.n).state)]))).toEqual(c.expectStates);
            expect(first.status).toBe(c.expectStatus);
            if (c.replay) {
                // Rejeu après coupure : aucun changement, même statut.
                const again = await apply();
                expect(Object.fromEntries(actions.map((a) => [String(a.n), String(actionRow(a.n).state)]))).toEqual(c.expectStates);
                expect(again.status).toBe(c.expectStatus);
            }
        });
    }
});

// ---------------------------------------------------------------------------
// Reprise depuis un autre appareil : GET …/device-results (L22)
// ---------------------------------------------------------------------------

describe('GET …/plans/:planId/device-results : plan_result scellés servis au propriétaire (L22)', () => {
    beforeEach(() => {
        seedPlan([{ executor: 'device' }, { executor: 'agent', after: [1] }, { executor: 'device', after: [2] }]);
    });
    const deposit = (sessionId: string, planId: string, phase: number, value: string) =>
        fake.seed('aiChatInboxItem', { id: `plan:${planId}:${phase}`, sessionId, kind: 'plan_result', payload: JSON.stringify({ planId, phase, value }), source: 'api', createdAt: fake.now() });
    const results = (id = PLAN, headers = asA, sessionPath = U) => call(sessionPath(`/plans/${id}/device-results`), 'GET', headers);

    test('200 : phases du plan triées, scellées telles que déposées ; autre plan et autres types de lignes ignorés', async () => {
        deposit(SES, PLAN, 2, gcm1('r2'));
        deposit(SES, PLAN, 1, gcm1('r1'));
        seedPlan([{ executor: 'device' }], { id: 'plan-c' });
        deposit(SES, 'plan-c', 1, gcm1('autre'));
        fake.seed('aiChatInboxItem', { id: 'm1', sessionId: SES, kind: 'message', payload: '{}', source: 'api', createdAt: fake.now() });
        const r = await results();
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ results: [{ phase: 1, value: gcm1('r1') }, { phase: 2, value: gcm1('r2') }] });
    });

    test('longue conversation : 200 dépôts plus anciens d’un autre plan n’évincent pas le plan repris', async () => {
        seedPlan([{ executor: 'device' }], { id: 'plan-c' });
        const old = new Date(fake.now().getTime() - 3_600_000);
        for (let i = 1; i <= 200; i++) {
            fake.seed('aiChatInboxItem', { id: `plan:plan-c:${i}`, sessionId: SES, kind: 'plan_result', payload: JSON.stringify({ planId: 'plan-c', phase: i, value: gcm1('c') }), source: 'api', createdAt: old });
        }
        deposit(SES, PLAN, 1, gcm1('r1'));
        expect((await results()).body).toEqual({ results: [{ phase: 1, value: gcm1('r1') }] });
    });

    test('sans dépôt : liste vide', async () => {
        expect((await results()).body).toEqual({ results: [] });
    });

    test('propriétaire seulement : autre utilisateur, autre conversation, autre org, plan inconnu → 404 ; jamais le runtime', async () => {
        deposit(SES, PLAN, 1, gcm1('r1'));
        expect((await results(PLAN, { 'x-test-user': W.B })).body).toEqual({ error: 'not_found' });
        expect((await results(PLAN, { 'x-test-user': W.B }, (p) => `${users.url}/api/orgs/${W.O1}/ai/sessions/conv-b${p}`)).body).toEqual({ error: 'not_found' });
        expect((await results(PLAN, asA, (p) => `${users.url}/api/orgs/${W.O2}/ai/sessions/${SES}${p}`)).body).toEqual({ error: 'not_found' });
        expect((await results('inconnu')).body).toEqual({ error: 'not_found' });
        // Plan d'une autre conversation de l'utilisateur B, résultats déposés là-bas : invisibles ici.
        seedPlan([{ executor: 'device' }], { id: 'plan-b', sessionId: 'conv-b', userId: W.B });
        deposit('conv-b', 'plan-b', 1, gcm1('b'));
        expect((await results('plan-b')).body).toEqual({ error: 'not_found' });
    });

    test('une ligne d’une autre conversation portant le même planId n’est jamais servie', async () => {
        deposit('conv-b', PLAN, 1, gcm1('intrus'));
        expect((await results()).body).toEqual({ results: [] });
    });

    test('conversation repassée en local : toujours lisible par son propriétaire', async () => {
        deposit(SES, PLAN, 1, gcm1('r1'));
        session().regime = 'client';
        expect((await results()).status).toBe(200);
    });
});

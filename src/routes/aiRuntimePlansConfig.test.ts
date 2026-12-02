import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import type { FeatureDecision, PolicyFeature } from '@/services/aiRuntime/conversationDeps.js';
import { createRuntimeConversationsRouter } from './runtimeInternal/conversations.js';

// Configuration de l'org par la conversation (L17-conf, 15 §13.3 point 1, PC147) : l'API refuse au dépôt (`POST …/plans`)
// un plan dont une action de configuration exige une permission ou une politique que le propriétaire n'a pas
// (`403 permission_required`, `n`) ; rien n'est écrit. Sur la FakeDb (même monde que aiRuntimePlans.test.ts).

let fake: FakeDb;
let channel: TestServer;
let allowed: PolicyFeature[] = [];
const DAY = 86_400_000;
const C = (p: string) => `${channel.url}/api/runtime/v1${p}`;

async function start() {
    const featurePolicy = (_o: string, _u: string, f: PolicyFeature): FeatureDecision => ({ allowed: allowed.includes(f), enabled: allowed.includes(f) });
    const t = makeTestDeps(fake, { featurePolicy, policy: { toolPolicy: {} } });
    channel = await startChannelApp([createRuntimeConversationsRouter(t.deps)]);
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    allowed = [];
    const exp = new Date(fake.now().getTime() + DAY);
    for (const [id, userId, authId, deleg] of [['conv-a', W.A, 'auth-a', 'deleg-a'], ['conv-b', W.B, 'auth-b', 'deleg-b']] as const) {
        fake.seed('aiRuntimeDelegation', {
            id: deleg, userId, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: exp, wrap: 'srd1.x',
            mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${userId}:${W.R1}`,
        });
        fake.seed('aiChatSession', {
            id, userId, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
            leaseHolder: W.R1, leaseEpoch: 1, leaseExpiresAt: exp,
        });
        fake.seed('aiSessionAuthorization', { id: authId, sessionId: id, activeSessionId: id, userId, orgId: W.O1, runtimeId: W.R1, delegationId: deleg, expiresAt: exp });
    }
    await start();
});
afterEach(async () => {
    await channel.close();
});

type Meta = Record<string, unknown>;
function body(configs: Array<Meta | undefined>, planId = 'plan-c1') {
    const secs = Math.floor(fake.now().getTime() / 1000);
    return {
        leaseEpoch: 1, baseRev: 1, messages: [encMessage('m1')], consumedInbox: [],
        pendingToolCall: { id: 'call_7', name: 'propose_actions', args: gcm1('plan'), category: 'client', mutating: true, interactive: false, planId },
        plan: {
            planId, toolCallId: 'call_7', actionCount: configs.length, createdAt: secs, expiresAt: secs + 3600, serverDigests: [],
            actions: configs.map((config, i) => ({ n: i + 1, executor: 'device', after: [], ...(config && { config }) })),
        },
    };
}
const create = (session: 'conv-a' | 'conv-b', b: unknown) =>
    call(C(`/conversations/${session}/plans`), 'POST', { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': session === 'conv-a' ? 'auth-a' : 'auth-b' }, b);
const nothingWritten = (session: string) => {
    expect(fake.rows('aiActionPlan')).toHaveLength(0);
    expect(fake.rows('aiChatSession').find((s) => s.id === session)).toMatchObject({ status: 'running', rev: 1 });
};

describe('POST …/plans : permission des actions de configuration (PC147)', () => {
    test('membre sans ORG_GENERAL ni ORG_AI : config IA refusée, n de l’action, rien d’écrit', async () => {
        const r = await create('conv-b', body([undefined, { kind: 'org.ai.config.update' }]));
        expect(r).toEqual({ status: 403, body: { error: 'permission_required', n: 2 } });
        nothingWritten('conv-b');
    });

    test('membre : clé de l’org, modules, politique refusés', async () => {
        for (const kind of ['org.ai.key.set', 'org.modules.update', 'org.ai.policy.update', 'org.ai.personal_provider.block']) {
            const r = await create('conv-b', body([{ kind }]));
            expect(r.body).toEqual({ error: 'permission_required', n: 1 });
        }
        nothingWritten('conv-b');
    });

    test('propriétaire : réglages de l’org acceptés', async () => {
        const r = await create('conv-a', body([{ kind: 'org.ai.config.update' }, { kind: 'org.ai.key.set' }, { kind: 'org.ai.policy.update' }]));
        expect(r.status).toBe(201);
    });

    test('fournisseur personnel : refusé sans la politique, accepté avec, suppression toujours permise', async () => {
        expect((await create('conv-b', body([{ kind: 'personal_provider.delete' }, { kind: 'personal_provider.upsert' }]))).body)
            .toEqual({ error: 'permission_required', n: 2 });
        nothingWritten('conv-b');
        allowed = ['personal_ai_providers'];
        expect((await create('conv-b', body([{ kind: 'personal_provider.upsert' }, { kind: 'personal_provider.key.set' }]))).status).toBe(201);
    });

    test('activation personnelle : refusée sans la politique de CETTE fonctionnalité ; désactivation permise', async () => {
        allowed = ['autonomous_mode'];
        expect((await create('conv-b', body([{ kind: 'ai.self.opt_in', feature: 'web_access', enabled: true }]))).body)
            .toEqual({ error: 'permission_required', n: 1 });
        expect((await create('conv-b', body([{ kind: 'ai.self.opt_in', feature: 'web_access', enabled: false }]))).status).toBe(201);
    });

    test('action de configuration servie avec l’agent comme exécutant : invalid_body, rien d’écrit (m10)', async () => {
        const b = body([{ kind: 'org.settings.update' }]) as { plan: { actions: Array<Record<string, unknown>> } };
        b.plan.actions[0]!.executor = 'agent';
        expect((await create('conv-a', b)).body).toEqual({ error: 'invalid_body' });
        nothingWritten('conv-a');
    });

    test('métadonnée mal formée (opt-in sans fonctionnalité, kind inconnu) : invalid_body', async () => {
        expect((await create('conv-a', body([{ kind: 'ai.self.opt_in' }]))).body).toEqual({ error: 'invalid_body' });
        expect((await create('conv-a', body([{ kind: 'server.call' }]))).body).toEqual({ error: 'invalid_body' });
    });
});

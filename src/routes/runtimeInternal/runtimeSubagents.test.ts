import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { SPAWN_SUBAGENT, agentTools } from '@/services/ai/tools/agent.js';
import { buildVersionedManifest, isRuntimeOnlyTool } from '@/services/ai/toolManifest.js';
import { findTools } from '@/services/ai/toolSearch.js';
import { toolRegistry } from '@/services/ai/toolRegistry.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeChannelRouter } from './runtime.js';
import { createAiFeaturePoliciesRouter } from '../aiFeaturePolicies.js';
import { defaultAiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';

// Sous-agents côté API (L17-sub-rt-2 ; 15 §2.2, §2.8, 12 §11.1, PC133, PC146) : `spawn_subagent` marqué `mayMutate`,
// propre au régime `runtime`, servi au runtime et annoncé au bail (`features.subagentsAllowed`) seulement si la
// politique `subagents` est autorisée ; fermée par défaut. Sans base (FakeDb).

let fake: FakeDb;
let channel: TestServer;
let users: TestServer;
const DAY = 86_400_000;
const R1A = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
const as = (u: string) => ({ 'x-test-user': u });
const rt = (p: string) => `${channel.url}/api/runtime/v1${p}`;
const pol = (p: string) => `${users.url}/api/orgs/${W.O1}/ai/feature-policies${p}`;

const spawn = agentTools.find((t) => t.name === SPAWN_SUBAGENT)!;
const tools: ToolSpec[] = [
    { name: 'list_things', description: 't', parameters: z.object({}), category: 'server', mutating: false },
    spawn,
];

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    fake.seed('aiRuntimeDelegation', {
        mandateVersion: 1, mode: 'plan', id: 'deleg-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
        expiresAt: new Date(fake.now().getTime() + DAY), wrap: 'srd1.x', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    fake.seed('aiChatSession', {
        id: 'conv-a', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'idle', encryptionScheme: 'conv-gcm1-v1',
        messages: JSON.stringify([encMessage('m1')]), title: gcm1('titre'), rev: 1,
    });
    fake.seed('aiSessionAuthorization', {
        id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: 'deleg-a',
        expiresAt: new Date(fake.now().getTime() + DAY),
    });
    const t = makeTestDeps(fake, { tools, realFeaturePolicy: true });
    channel = await startChannelApp([createRuntimeChannelRouter(defaultAiRuntimeRouteDeps), createRuntimeConversationsRouter(t.deps)]);
    users = await startUserApp([['/api/orgs/:orgId/ai/feature-policies', createAiFeaturePoliciesRouter(t.deps)]]);
});
afterEach(async () => {
    await channel?.close();
    await users?.close();
});

type Entry = { name: string; mayMutate?: boolean; mutating: boolean };
const manifest = async () => ((await call(rt('/conversations/conv-a/tools'), 'GET', R1A)).body as { tools: Entry[] }).tools;
const lease = async () => (await call(rt('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { features: Record<string, unknown> };

describe('politique subagents : fermée par défaut (PC146), relue au bail', () => {
    test('par défaut : subagentsAllowed vaut false (jamais absent) et spawn_subagent est absent du manifeste — échoue sans le filtre', async () => {
        const l = await lease();
        expect(l.features).toEqual({ webAllowed: false, subagentsAllowed: false });
        expect((await manifest()).map((t) => t.name)).toEqual(['list_things']);
    });

    test('autorisée par l\'admin : bail et manifeste l\'annoncent ; retirée : plus rien', async () => {
        expect((await call(pol('/subagents'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        fake.advance(61_000);
        expect((await lease()).features).toMatchObject({ subagentsAllowed: true });
        const entry = (await manifest()).find((t) => t.name === SPAWN_SUBAGENT);
        expect(entry).toMatchObject({ name: SPAWN_SUBAGENT, mutating: false, mayMutate: true });
        expect((await call(pol('/subagents'), 'PUT', as(W.A), { mode: 'none' })).status).toBe(200);
        fake.advance(61_000);
        expect((await lease()).features).toMatchObject({ subagentsAllowed: false });
        expect((await manifest()).map((t) => t.name)).not.toContain(SPAWN_SUBAGENT);
    });

    test('liste restreinte : seulement les membres listés', async () => {
        expect((await call(pol('/subagents'), 'PUT', as(W.A), { mode: 'list', userIds: [W.B] })).status).toBe(200);
        fake.advance(61_000);
        expect((await lease()).features).toMatchObject({ subagentsAllowed: false });
    });
});

describe('spawn_subagent : propre au runtime (PC133), mayMutate (15 §2.2)', () => {
    test('absent du manifeste de l\'app, du régime server et de find_tools hors runtime — échoue sans regimes', () => {
        expect(isRuntimeOnlyTool(spawn)).toBe(true);
        expect(buildVersionedManifest(toolRegistry).tools.map((t) => t.name)).not.toContain(SPAWN_SUBAGENT);
        expect(buildVersionedManifest(toolRegistry, { forRuntime: true }).tools.map((t) => t.name)).toContain(SPAWN_SUBAGENT);
        const found = findTools({ query: 'sous-agent' }, undefined, { runtime: false });
        expect(JSON.stringify(found)).not.toContain(SPAWN_SUBAGENT);
    });

    test('seul spawn_subagent porte mayMutate ; jamais confirmé (auto, non mutant au sens du plan), jamais exécuté par l\'API', () => {
        const entries = buildVersionedManifest(toolRegistry, { forRuntime: true }).tools as Entry[];
        expect(entries.filter((t) => t.mayMutate === true).map((t) => t.name)).toEqual([SPAWN_SUBAGENT]);
        expect(entries.every((t) => t.mayMutate === undefined || t.mayMutate === true)).toBe(true);
        expect(spawn).toMatchObject({ category: 'client', mutating: false, defaultPolicy: 'auto', untrusted: 'subagent' });
        expect(spawn.execute).toBeUndefined();
    });

    test('arguments stricts : tier (retiré, 15 §2.2) et champs inconnus refusés', () => {
        const ok = { profile: 'synco', title: 'Salon', task: 'Résume', refs: ['thread:t1'], difficulty: 'low' };
        expect(spawn.parameters.safeParse(ok).success).toBe(true);
        expect(spawn.parameters.safeParse({ ...ok, tier: 'strong' }).success).toBe(false);
        expect(spawn.parameters.safeParse({ ...ok, profile: 'reader' }).success).toBe(false);
        expect(spawn.parameters.safeParse({ ...ok, title: 'x'.repeat(81) }).success).toBe(false);
        expect(spawn.parameters.safeParse({ ...ok, refs: Array.from({ length: 21 }, (_, i) => `thread:t${i}`) }).success).toBe(false);
    });
});

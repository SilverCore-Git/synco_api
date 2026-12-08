import { afterEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { PROPOSE_MEMORY, SPAWN_SUBAGENT, agentTools } from '@/services/ai/tools/agent.js';
import { buildVersionedManifest } from '@/services/ai/toolManifest.js';
import { toolRegistry } from '@/services/ai/toolRegistry.js';
import { toolsForTurn } from '@/services/ai/aiTurnRunner.js';
import { DEFAULT_ORG_RUNTIME_LIMITS } from '@/services/aiRuntime/runtimePolicyContract.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeChannelRouter } from './runtime.js';
import { createAiFeaturePoliciesRouter } from '../aiFeaturePolicies.js';
import { defaultAiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';

// L17-fix D1 et mineur : `propose_memory` (15 §4.4, PC134, PC160) offert seulement si la politique `agent_memory` est
// ouverte ET l'interrupteur du compte allumé ; `spawn_subagent` disparaît à `maxSubagentsPerTurn = 0`. Sans base (FakeDb).

const DAY = 86_400_000;
const R1A = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
const as = (u: string) => ({ 'x-test-user': u });

const propose = agentTools.find((t) => t.name === PROPOSE_MEMORY)!;
const spawn = agentTools.find((t) => t.name === SPAWN_SUBAGENT)!;
const tools: ToolSpec[] = [{ name: 'list_things', description: 't', parameters: z.object({}), category: 'server', mutating: false }, spawn, propose];

let fake: FakeDb;
let channel: TestServer;
let users: TestServer;
const rt = (p: string) => `${channel.url}/api/runtime/v1${p}`;
const pol = (p: string) => `${users.url}/api/orgs/${W.O1}/ai/feature-policies${p}`;
const names = async () => ((await call(rt('/conversations/conv-a/tools'), 'GET', R1A)).body as { tools: { name: string }[] }).tools.map((t) => t.name);

async function setup(policy: Parameters<typeof makeTestDeps>[1] = {}): Promise<void> {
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
    const t = makeTestDeps(fake, { tools, realFeaturePolicy: true, ...policy });
    channel = await startChannelApp([createRuntimeChannelRouter(defaultAiRuntimeRouteDeps), createRuntimeConversationsRouter(t.deps)]);
    users = await startUserApp([['/api/orgs/:orgId/ai/feature-policies', createAiFeaturePoliciesRouter(t.deps)]]);
}
afterEach(async () => {
    await channel?.close();
    await users?.close();
});

describe('propose_memory : offert seulement si la mémoire est utilisable', () => {
    test('politique agent_memory fermée (défaut, PC146) : absent du manifeste du runtime — échoue sans le filtre', async () => {
        await setup();
        expect(await names()).not.toContain(PROPOSE_MEMORY);
    });

    test('politique ouverte, interrupteur allumé : offert ; politique refermée : retiré', async () => {
        await setup();
        expect((await call(pol('/agent_memory'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        expect(await names()).toContain(PROPOSE_MEMORY);
        expect((await call(pol('/agent_memory'), 'PUT', as(W.A), { mode: 'none' })).status).toBe(200);
        expect(await names()).not.toContain(PROPOSE_MEMORY);
    });

    test('politique ouverte mais interrupteur du compte éteint (PC160) : absent', async () => {
        await setup();
        expect((await call(pol('/agent_memory'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        fake.seed('aiMemoryPreference', { userId: W.A, disabled: true });
        expect(await names()).not.toContain(PROPOSE_MEMORY);
    });

    test('régime server : toolsForTurn ne l\'offre qu\'avec la mémoire utilisable', () => {
        expect(toolsForTurn(false).map((t) => t.name)).not.toContain(PROPOSE_MEMORY);
        expect(toolsForTurn(true).map((t) => t.name)).toContain(PROPOSE_MEMORY);
    });
});

describe('propose_memory : outil interne auto, hors plan, qui n\'écrit rien (PC134)', () => {
    test('non mutant, auto, côté client (le texte ne passe pas par l\'API), sans execute, offert aux trois régimes', () => {
        expect(propose).toMatchObject({ category: 'client', mutating: false, defaultPolicy: 'auto', risk: 'R0', runtime: 'yes' });
        expect(propose.execute).toBeUndefined();
        expect(propose.regimes).toBeUndefined();
        expect(buildVersionedManifest(toolRegistry).tools.map((t) => t.name)).toContain(PROPOSE_MEMORY);
        expect(buildVersionedManifest(toolRegistry, { forRuntime: true }).tools.map((t) => t.name)).toContain(PROPOSE_MEMORY);
    });

    test('arguments stricts : texte de 500 caractères au plus, catégorie de la liste, aucun champ de plus', () => {
        expect(propose.parameters.safeParse({ text: 'Préfère le vendredi', category: 'preference' }).success).toBe(true);
        expect(propose.parameters.safeParse({ text: 'x'.repeat(501) }).success).toBe(false);
        expect(propose.parameters.safeParse({ text: '' }).success).toBe(false);
        expect(propose.parameters.safeParse({ text: 'a', category: 'secret' }).success).toBe(false);
        expect(propose.parameters.safeParse({ text: 'a', expiresAt: 1 }).success).toBe(false);
    });
});

describe('maxSubagentsPerTurn = 0 : ni l\'outil ni le bloc subagents', () => {
    test('politique subagents ouverte, limite par défaut : offert', async () => {
        await setup();
        expect((await call(pol('/subagents'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        expect(await names()).toContain(SPAWN_SUBAGENT);
        const l = (await call(rt('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { features: Record<string, unknown> };
        expect(l.features).toMatchObject({ subagentsAllowed: true });
    });

    test('limite à 0 : retiré du manifeste et du bail (donc du bloc) — échoue sans la condition', async () => {
        await setup({ policy: { limits: { ...DEFAULT_ORG_RUNTIME_LIMITS, maxSubagentsPerTurn: 0 } } });
        expect((await call(pol('/subagents'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        expect(await names()).not.toContain(SPAWN_SUBAGENT);
        const l = (await call(rt('/conversations/conv-a/lease'), 'POST', R1A, {})).body as { features: Record<string, unknown> };
        expect(l.features).toMatchObject({ subagentsAllowed: false });
    });
});

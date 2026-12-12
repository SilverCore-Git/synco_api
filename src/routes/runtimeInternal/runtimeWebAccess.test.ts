import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, startUserApp, type Recorded, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { WEB_ACCESS_WARNING_VERSION } from '@/services/aiRuntime/featurePolicyContract.js';
import { declareWebProvider, resetDeclaredWebProviders, type WebProvider } from '@/services/aiRuntime/webAccessService.js';
import { encryptedPendingToolCallSchema } from '@/services/aiRuntime/conversationValidation.js';
import type { RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { webTools } from '@/services/ai/tools/web.js';
import { buildVersionedManifest } from '@/services/ai/toolManifest.js';
import { findTools } from '@/services/ai/toolSearch.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeChannelRouter } from './runtime.js';
import { createAiFeaturePoliciesRouter } from '../aiFeaturePolicies.js';
import { defaultAiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';

// Accès web de l'agent côté API (L15-web ; 12 §11 ; 04 §4.1, §4.2, §6) : politique `web_access` fermée par défaut,
// bail `features.webAllowed`, manifeste filtré, noms pour la garde de fuite, service déclaré, retrait. Sans base (FakeDb).

let fake: FakeDb;
let channel: TestServer;
let users: TestServer;
let recorded: Recorded;
const DAY = 86_400_000;
const R1A = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
const as = (u: string) => ({ 'x-test-user': u });
const rt = (p: string) => `${channel.url}/api/runtime/v1${p}`;
const pol = (p: string) => `${users.url}/api/orgs/${W.O1}/ai/feature-policies${p}`;

const tools: ToolSpec[] = [
    { name: 'list_things', description: 't', parameters: z.object({}), category: 'server', mutating: false },
    ...webTools,
];

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    resetDeclaredWebProviders();
    for (const u of fake.rows('user')) {
        u.name = `Nom ${u.id}`;
        u.pseudo = u.id === W.B ? 'bébé' : null;
    }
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
    recorded = t.recorded;
    channel = await startChannelApp([createRuntimeChannelRouter(defaultAiRuntimeRouteDeps), createRuntimeConversationsRouter(t.deps)]);
    users = await startUserApp([['/api/orgs/:orgId/ai/feature-policies', createAiFeaturePoliciesRouter(t.deps)]]);
});
afterEach(async () => {
    await channel?.close();
    await users?.close();
});

/** A (propriétaire de O1) ouvre l'accès web à tous et l'active pour lui-même. */
async function openAndOptIn(user: string = W.A) {
    expect((await call(pol('/web_access'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
    expect(await call(pol('/me/web_access/opt-in'), 'PUT', as(user), { warningVersion: WEB_ACCESS_WARNING_VERSION }))
        .toEqual({ status: 200, body: { feature: 'web_access', enabled: true } });
}

const toolNames = async () => ((await call(rt('/conversations/conv-a/tools'), 'GET', R1A)).body as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

describe('politique web_access : fermée par défaut (PC92), ouverte par l\'admin, activée par chacun', () => {
    test('par défaut : bail sans accès web, outils web absents du manifeste, noms refusés', async () => {
        const lease = await call(rt('/conversations/conv-a/lease'), 'POST', R1A, {});
        expect(lease.status).toBe(200);
        expect(lease.body).toMatchObject({ features: { webAllowed: false } });
        expect(await toolNames()).toEqual(['list_things']);
        expect(await call(rt('/conversations/conv-a/web-guard/names'), 'GET', R1A)).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        // Non autorisé : l'activation par l'utilisateur échoue comme la route le prévoit.
        expect(await call(pol('/me/web_access/opt-in'), 'PUT', as(W.A), { warningVersion: WEB_ACCESS_WARNING_VERSION }))
            .toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
    });

    test('sans la permission ORG_AI, un membre ne peut pas ouvrir l\'accès web (403, rien écrit)', async () => {
        expect(await call(pol('/web_access'), 'PUT', as(W.B), { mode: 'all' })).toEqual({ status: 403, body: { error: 'forbidden' } });
        expect(fake.rows('aiFeaturePolicy')).toHaveLength(0);
    });

    test('autorisé mais non activé : toujours rien ; autorisé et activé : bail, manifeste et noms', async () => {
        expect((await call(pol('/web_access'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        expect((await call(rt('/conversations/conv-a/lease'), 'POST', R1A, {})).body).toMatchObject({ features: { webAllowed: false } });
        expect(await toolNames()).toEqual(['list_things']);
        expect(await call(pol('/me/web_access/opt-in'), 'PUT', as(W.A), { warningVersion: WEB_ACCESS_WARNING_VERSION + 1 })).toEqual({ status: 400, body: { error: 'invalid_body' } });
        expect(await call(pol('/me/web_access/opt-in'), 'PUT', as(W.A), { warningVersion: WEB_ACCESS_WARNING_VERSION })).toMatchObject({ status: 200 });
        fake.advance(61_000);
        expect((await call(rt('/conversations/conv-a/lease'), 'POST', R1A, {})).body).toMatchObject({ features: { webAllowed: true } });
        expect(await toolNames()).toEqual(['list_things', 'web_search', 'web_fetch']);
        const names = await call(rt('/conversations/conv-a/web-guard/names'), 'GET', R1A);
        expect(names.status).toBe(200);
        const list = (names.body as { names: string[] }).names;
        expect(list).toEqual(expect.arrayContaining([`Nom ${W.A}`, `Nom ${W.B}`, 'bébé']));
        // Ni identifiant ni e-mail : seulement des noms affichés.
        expect(list.some((n) => n.includes('@') || n === W.A || n === W.B)).toBe(false);
        // Membres de O1 seulement.
        const o2Only = fake.rows('orgMember').filter((m) => m.organizationId === W.O2 && !fake.rows('orgMember').some((x) => x.organizationId === W.O1 && x.userId === m.userId));
        for (const m of o2Only) expect(list).not.toContain(`Nom ${m.userId}`);
    });

    test('GET /me nomme le service déclaré par le runtime actif de l\'org (avertissement)', async () => {
        const me = async () => ((await call(pol('/me'), 'GET', as(W.B))).body as { features: Array<Record<string, unknown>> }).features.find((f) => f.feature === 'web_access');
        expect(await me()).toEqual({ feature: 'web_access', allowed: false, enabled: false, warningVersion: WEB_ACCESS_WARNING_VERSION, provider: null, via: 'runtime' });
        expect((await call(rt('/web-provider'), 'PUT', { 'x-test-runtime': W.R1, 'x-test-org': W.O1 }, { provider: 'staan' })).status).toBe(204);
        expect(await me()).toMatchObject({ provider: 'staan' });
    });
});

describe('retrait (12 §11.4) : opt-in supprimé, feature.revoked au runtime, notification', () => {
    test('passage à none : trame et notification pour la personne qui l\'avait activé', async () => {
        await openAndOptIn(W.B);
        const r = await call(pol('/web_access'), 'PUT', as(W.A), { mode: 'none' });
        expect(r).toEqual({ status: 200, body: { feature: 'web_access', mode: 'none', revoked: 1 } });
        expect(fake.rows('aiFeatureOptIn').filter((o) => o.feature === 'web_access')).toHaveLength(0);
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'feature.revoked', userId: W.B, feature: 'web_access' } });
        expect(recorded.pushes).toContainEqual({ userId: W.B, type: 'AI_WEB_ACCESS_WITHDRAWN', data: { orgId: W.O1 } });
        expect(fake.rows('aiFeaturePolicyEvent').some((e) => e.feature === 'web_access' && e.type === 'revoked' && e.userId === W.B)).toBe(true);
        // Aucune délégation ni conversation touchée.
        expect(fake.rows('aiRuntimeDelegation').every((d) => d.status === 'active')).toBe(true);
    });

    test('retrait de la liste : seule la personne retirée ; DELETE par soi-même : trame sans notification', async () => {
        expect((await call(pol('/web_access'), 'PUT', as(W.A), { mode: 'list', userIds: [W.A, W.B] })).status).toBe(200);
        for (const u of [W.A, W.B]) expect((await call(pol('/me/web_access/opt-in'), 'PUT', as(u), { warningVersion: WEB_ACCESS_WARNING_VERSION })).status).toBe(200);
        expect((await call(pol('/web_access/members/remove'), 'POST', as(W.A), { userIds: [W.B] })).body).toEqual({ removed: 1, revoked: 1 });
        expect(recorded.notifications.filter((n) => n.event.type === 'feature.revoked').map((n) => (n.event as { userId: string }).userId)).toEqual([W.B]);
        expect(await call(pol('/me/web_access/opt-in'), 'DELETE', as(W.A))).toEqual({ status: 200, body: { feature: 'web_access', enabled: false, revoked: [] } });
        expect(recorded.notifications.filter((n) => n.event.type === 'feature.revoked').map((n) => (n.event as { userId: string }).userId)).toEqual([W.B, W.A]);
        expect(recorded.pushes.filter((p) => p.type === 'AI_WEB_ACCESS_WITHDRAWN').map((p) => p.userId)).toEqual([W.B]);
    });
});

describe('PUT /web-provider (04 §4.1)', () => {
    const R1 = { 'x-test-runtime': W.R1, 'x-test-org': W.O1 };
    test('liste fermée, null admis, corps strict', async () => {
        const seen: Array<[string, WebProvider | null]> = [];
        await channel.close();
        channel = await startChannelApp([createRuntimeChannelRouter(defaultAiRuntimeRouteDeps, undefined, (id, p) => seen.push([id, p]))]);
        for (const provider of ['staan', 'mojeek', 'searxng', 'brave', null]) {
            expect((await call(rt('/web-provider'), 'PUT', R1, { provider })).status).toBe(204);
        }
        for (const bad of [{ provider: 'google' }, {}, { provider: 'staan', apiKey: 'x' }, { provider: 1 }, []]) {
            expect(await call(rt('/web-provider'), 'PUT', R1, bad)).toEqual({ status: 400, body: { error: 'invalid_body' } });
        }
        expect(seen).toEqual([[W.R1, 'staan'], [W.R1, 'mojeek'], [W.R1, 'searxng'], [W.R1, 'brave'], [W.R1, null]]);
    });

    test('le service déclaré suit le runtime, pas l\'org d\'un autre', async () => {
        declareWebProvider(W.R2, 'brave');
        const me = ((await call(pol('/me'), 'GET', as(W.A))).body as { features: Array<Record<string, unknown>> }).features.find((f) => f.feature === 'web_access');
        expect(me?.provider).toBeNull();
    });
});

describe('outils web : runtime seulement (v1)', () => {
    test('absents du manifeste de l\'appareil et de find_tools hors runtime ; présents pour le runtime', () => {
        expect(buildVersionedManifest(tools).tools.map((t) => t.name)).toEqual(['list_things']);
        expect(buildVersionedManifest(tools, { forRuntime: true }).tools.map((t) => t.name)).toEqual(['list_things', 'web_search', 'web_fetch']);
        expect(findTools({ query: 'web internet' }, tools).tools.map((t) => t.name)).not.toContain('web_search');
        expect(findTools({ query: 'web internet' }, tools, { runtime: true }).tools.map((t) => t.name)).toContain('web_search');
    });

    test('manifeste : R4, sensible, auto par exception explicite, texte de tiers enveloppé web', () => {
        const entries = buildVersionedManifest(tools, { forRuntime: true }).tools.filter((t) => t.domain === 'web');
        for (const e of entries) {
            expect(e).toMatchObject({ risk: 'R4', sensitive: true, defaultPolicy: 'auto', sensitiveAutoAllowed: true, untrusted: 'web', category: 'client', runtime: 'yes' });
        }
    });

    test('pendingToolCall : `guard` chiffré admis pour un outil web seulement', () => {
        const base = { id: 'call_1', name: 'web_search', args: gcm1('{}'), category: 'client', mutating: false, interactive: false };
        expect(encryptedPendingToolCallSchema.safeParse({ ...base, guard: gcm1('g') }).success).toBe(true);
        expect(encryptedPendingToolCallSchema.safeParse({ ...base, guard: 'clair' }).success).toBe(false);
        expect(encryptedPendingToolCallSchema.safeParse({ ...base, name: 'create_task', guard: gcm1('g') }).success).toBe(false);
        expect(encryptedPendingToolCallSchema.safeParse(base).success).toBe(true);
    });
});


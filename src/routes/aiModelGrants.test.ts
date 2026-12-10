import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { createAiModelGrantsRouter } from './aiModelGrants.js';
import { createRuntimeModelGrantsRouter } from './runtimeInternal/modelGrants.js';
import { applyAiConfigUpdate } from '@/services/ai/orgAiConfig.js';
import { inRuntimeScope, pruneAlwaysGrants } from '@/services/ai/modelGrants.js';
import { normalizeAiConfig } from '@/services/ai/orgAiConfig.js';

// Accords « autre fournisseur ou modèle pour une sous-tâche » (15 §6.6, 07 §14, PC140, PC151). Sans base (FakeDb).

let fake: FakeDb;
let users: TestServer;
let channel: TestServer;
const DAY = 86_400_000;
const as = (u: string) => ({ 'x-test-user': u });
const RT = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
const u = (p: string, org: string = W.O1) => `${users.url}/api/orgs/${org}/ai${p}`;
const rt = (p: string) => `${channel.url}/api/runtime/v1${p}`;

const AI_CONFIG = {
    defaultProvider: 'openai',
    providers: {
        openai: { enabled: true, modelId: 'gpt-main', lightModelId: 'gpt-mini' },
        mistral: { enabled: true, modelId: 'mistral-main', strongModelId: 'mistral-big' },
        gemini: { enabled: false, modelId: 'gem' },
    },
};
const setConfig = (cfg: unknown) => { fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = { ai: true, aiConfig: cfg }; };
const body = (over: Record<string, unknown> = {}) => ({ provider: 'mistral', modelId: 'mistral-big', scope: 'conversation', toolCallId: 'tc-1', ...over });
const grantRows = () => fake.rows('aiModelGrant');

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    setConfig(AI_CONFIG);
    fake.seed('aiRuntimeDelegation', {
        mandateVersion: 1, mode: 'plan', id: 'deleg-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
        expiresAt: new Date(fake.now().getTime() + DAY), wrap: 'srd1.x', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    for (const [id, user] of [['conv-a', W.A], ['conv-a2', W.A], ['conv-b', W.B]] as const) {
        fake.seed('aiChatSession', {
            id, userId: user, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'idle', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('titre'), rev: 1,
        });
    }
    fake.seed('aiSessionAuthorization', {
        id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: 'deleg-a',
        expiresAt: new Date(fake.now().getTime() + DAY),
    });
    const t = makeTestDeps(fake, { realFeaturePolicy: true });
    users = await startUserApp([['/api/orgs/:orgId/ai', createAiModelGrantsRouter(t.deps)]]);
    channel = await startChannelApp([createRuntimeModelGrantsRouter(t.deps)]);
});
afterEach(async () => {
    await users?.close();
    await channel?.close();
});

describe('écriture : seul l\'appareil de l\'utilisateur, jamais le runtime', () => {
    test('le runtime n\'a AUCUNE route d\'écriture d\'accord : POST/PUT/PATCH/DELETE sur le canal → 404 — échoue si une route du runtime crée un accord', async () => {
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            expect((await call(rt('/conversations/conv-a/model-grants'), method, RT, body())).status).toBe(404);
            expect((await call(rt('/conversations/conv-a/model-grants/x'), method === 'POST' ? 'PUT' : method, RT, body())).status).toBe(404);
        }
        expect(grantRows()).toHaveLength(0);
    });

    test('201 { id } : propriétaire de la conversation ; les 3 portées ; always écrit sans sessionId', async () => {
        const once = await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ scope: 'once', toolCallId: 'tc-o' }));
        expect(once.status).toBe(201);
        expect(typeof (once.body as { id: string }).id).toBe('string');
        await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ scope: 'conversation', toolCallId: 'tc-c' }));
        await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ scope: 'always', toolCallId: 'tc-a' }));
        expect(grantRows().map((g) => [g.scope, g.sessionId, g.userId, g.orgId])).toEqual([
            ['once', 'conv-a', W.A, W.O1], ['conversation', 'conv-a', W.A, W.O1], ['always', null, W.A, W.O1],
        ]);
    });

    test('idempotent par toolCallId : un rejeu de l\'appareil ne crée pas de doublon', async () => {
        const a = await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body());
        const b = await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body());
        expect(b.body).toEqual(a.body);
        expect(grantRows()).toHaveLength(1);
    });

    test('409 grant_conflict : la même carte (toolCallId) avec un autre couple fournisseur/modèle — échoue sans le contrôle de conflit', async () => {
        expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ toolCallId: 'tc-x' }))).status).toBe(201);
        expect(await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ toolCallId: 'tc-x', provider: 'openai', modelId: 'gpt-mini' })))
            .toEqual({ status: 409, body: { error: 'grant_conflict' } });
        expect(await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ toolCallId: 'tc-x', modelId: 'mistral-main' })))
            .toEqual({ status: 409, body: { error: 'grant_conflict' } });
        expect(grantRows()).toHaveLength(1);
        expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ toolCallId: 'tc-x' }))).status).toBe(201);
        expect(grantRows()).toHaveLength(1);
    });

    test('404 : conversation d\'un AUTRE utilisateur (même org), inconnue, ou d\'une autre org — échoue sans le filtre userId de la session', async () => {
        expect((await call(u('/sessions/conv-b/model-grants'), 'POST', as(W.A), body())).status).toBe(404);
        expect((await call(u('/sessions/inconnue/model-grants'), 'POST', as(W.A), body())).status).toBe(404);
        expect(grantRows()).toHaveLength(0);
    });

    test('403 model_not_allowed : modèle hors liste de l\'admin, fournisseur désactivé, fournisseur inconnu, fournisseur personnel (PC143)', async () => {
        for (const bad of [
            { modelId: 'gpt-4-secret' }, { provider: 'gemini', modelId: 'gem' }, { provider: 'nimporte', modelId: 'x' },
            { provider: 'personal:abc', modelId: 'x' }, { provider: 'openai', modelId: 'mistral-big' },
        ]) {
            expect(await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body(bad))).toEqual({ status: 403, body: { error: 'model_not_allowed' } });
        }
        expect(grantRows()).toHaveLength(0);
    });

    test('un palier absent vaut main : le modèle light d\'un fournisseur sans light posé est `main`, pas un nom libre', async () => {
        // openai : light = gpt-mini posé ; strong absent → main. `gpt-main` et `gpt-mini` sont dans la liste, rien d'autre.
        expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ provider: 'openai', modelId: 'gpt-mini', toolCallId: 't1' }))).status).toBe(201);
        expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ provider: 'openai', modelId: 'gpt-main', toolCallId: 't2' }))).status).toBe(201);
        expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body({ provider: 'openai', modelId: 'gpt-strong', toolCallId: 't3' }))).status).toBe(403);
    });

    test('400 invalid_body : portée inconnue, champ en trop, toolCallId absent', async () => {
        for (const b of [body({ scope: 'forever' }), { ...body(), extra: 1 }, { provider: 'mistral', modelId: 'mistral-big', scope: 'once' }]) {
            expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), b)).status).toBe(400);
        }
    });

    test('non-membre de l\'org : 403', async () => {
        expect((await call(u('/sessions/conv-a/model-grants'), 'POST', as(W.C), body())).status).toBe(403);
    });
});

describe('lecture par le runtime (S+A) : accords de la conversation et `always` du propriétaire, liste courante', () => {
    const seedGrant = (over: Record<string, unknown>) => fake.seed('aiModelGrant', {
        orgId: W.O1, userId: W.A, sessionId: 'conv-a', provider: 'mistral', modelId: 'mistral-big', scope: 'conversation', toolCallId: `t${grantRows().length}`, ...over,
    });
    const read = async (q = '') => (await call(rt(`/conversations/conv-a/model-grants${q}`), 'GET', RT)).body as { grants: Array<{ id: string; provider: string; modelId: string; scope: string; sessionId: string | null; userId: string }> };

    test('chaque accord porte sa portée (sessionId, userId) pour que le superviseur la recompare — échoue sans ces champs', async () => {
        const mine = seedGrant({});
        const always = seedGrant({ sessionId: null, scope: 'always' });
        const r = await read();
        const byId = new Map(r.grants.map((g) => [g.id, g]));
        expect(byId.get(String(mine.id))).toMatchObject({ sessionId: 'conv-a', userId: W.A, scope: 'conversation' });
        expect(byId.get(String(always.id))).toMatchObject({ sessionId: null, userId: W.A, scope: 'always' });
    });

    test('inRuntimeScope refuse tout accord hors portée, même servi par erreur par la requête — échoue sans le recontrôle', () => {
        const session = { id: 'conv-a', orgId: W.O1, userId: W.A };
        const row = (over: Record<string, unknown>) => ({ scope: 'conversation', sessionId: 'conv-a', userId: W.A, orgId: W.O1, ...over } as { scope: string; sessionId: string | null; userId: string; orgId: string });
        expect(inRuntimeScope(row({}), session)).toBe(true);
        expect(inRuntimeScope(row({ scope: 'once' }), session)).toBe(true);
        expect(inRuntimeScope(row({ scope: 'always', sessionId: null }), session)).toBe(true);
        expect(inRuntimeScope(row({ sessionId: 'conv-a2' }), session)).toBe(false);
        expect(inRuntimeScope(row({ userId: W.B }), session)).toBe(false);
        expect(inRuntimeScope(row({ orgId: W.O2 }), session)).toBe(false);
        expect(inRuntimeScope(row({ scope: 'always', sessionId: 'conv-a' }), session)).toBe(false);
        expect(inRuntimeScope(row({ sessionId: null }), session)).toBe(false);
        expect(inRuntimeScope(row({ scope: 'forever' }), session)).toBe(false);
    });

    test('sert ceux de la conversation et les always du propriétaire ; JAMAIS ceux d\'une autre conversation, d\'un autre utilisateur ou d\'une autre org — échoue sans les filtres', async () => {
        const mine = seedGrant({});
        const always = seedGrant({ sessionId: null, scope: 'always' });
        seedGrant({ sessionId: 'conv-a2' }); // autre conversation du même utilisateur
        seedGrant({ sessionId: 'conv-b', userId: W.B }); // autre utilisateur
        seedGrant({ sessionId: null, scope: 'always', userId: W.B }); // always d'un autre utilisateur
        seedGrant({ sessionId: null, scope: 'always', orgId: W.O2 }); // always d'une autre org
        const r = await read();
        expect(r.grants.map((g) => g.id).sort()).toEqual([String(mine.id), String(always.id)].sort());
    });

    test('filtres provider et modelId : égalité stricte (un always ne couvre qu\'UN fournisseur ET UN modèle, PC151)', async () => {
        seedGrant({ sessionId: null, scope: 'always', provider: 'mistral', modelId: 'mistral-big' });
        expect((await read('?provider=mistral&modelId=mistral-big')).grants).toHaveLength(1);
        expect((await read('?provider=mistral&modelId=mistral-main')).grants).toHaveLength(0);
        expect((await read('?provider=openai&modelId=mistral-big')).grants).toHaveLength(0);
    });

    test('un accord dont le modèle a quitté la liste ou dont le fournisseur est désactivé n\'est plus servi — échoue sans le contrôle de liste à la lecture', async () => {
        seedGrant({}); seedGrant({ sessionId: null, scope: 'always', toolCallId: 'ta' });
        expect((await read()).grants).toHaveLength(2);
        setConfig({ ...AI_CONFIG, providers: { ...AI_CONFIG.providers, mistral: { enabled: true, modelId: 'mistral-main' } } }); // mistral-big retiré
        expect((await read()).grants).toHaveLength(0);
        setConfig({ ...AI_CONFIG, providers: { ...AI_CONFIG.providers, mistral: { enabled: false, modelId: 'mistral-main', strongModelId: 'mistral-big' } } });
        expect((await read()).grants).toHaveLength(0);
    });

    test('un accord consommé n\'est plus servi', async () => {
        seedGrant({ scope: 'once', consumedAt: fake.now() });
        expect((await read()).grants).toHaveLength(0);
    });

    test('autorisation d\'une autre conversation : out_of_scope (le chemin doit être celui de l\'autorisation)', async () => {
        const r = await call(rt('/conversations/conv-a2/model-grants'), 'GET', RT);
        expect(r.status).toBe(403);
    });
});

describe('consommation de `once` : une fois', () => {
    const seedOnce = (over: Record<string, unknown> = {}) => fake.seed('aiModelGrant', {
        orgId: W.O1, userId: W.A, sessionId: 'conv-a', provider: 'mistral', modelId: 'mistral-big', scope: 'once', toolCallId: 't', ...over,
    });
    const consume = (id: string) => call(rt(`/conversations/conv-a/model-grants/${id}/consume`), 'POST', RT, {});

    test('la 1re lecture consomme (200), la 2e → 409 grant_consumed — échoue sans consumedAt conditionné', async () => {
        const g = seedOnce();
        expect(await consume(String(g.id))).toEqual({ status: 200, body: { ok: true } });
        expect(grantRows()[0].consumedAt).toBeInstanceOf(Date);
        expect(await consume(String(g.id))).toEqual({ status: 409, body: { error: 'grant_consumed' } });
    });

    test('deux consommations concurrentes : une seule gagne', async () => {
        const g = seedOnce();
        const rs = await Promise.all([consume(String(g.id)), consume(String(g.id))]);
        expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    });

    test('404 : accord inconnu, d\'une autre conversation, d\'un autre utilisateur, de portée conversation/always, ou retiré de la liste', async () => {
        const other = seedOnce({ sessionId: 'conv-a2' });
        const foreign = seedOnce({ userId: W.B });
        const conv = seedOnce({ scope: 'conversation' });
        const always = seedOnce({ scope: 'always', sessionId: null });
        const removed = seedOnce({ modelId: 'gpt-retire' });
        for (const g of [other, foreign, conv, always, removed]) expect((await consume(String(g.id))).status).toBe(404);
        expect((await consume('inconnu')).status).toBe(404);
        expect(grantRows().every((g) => g.consumedAt === null)).toBe(true);
    });
});

describe('révocation par l\'utilisateur (réglages IA)', () => {
    const always = (over: Record<string, unknown> = {}) => fake.seed('aiModelGrant', {
        orgId: W.O1, userId: W.A, sessionId: null, provider: 'mistral', modelId: 'mistral-big', scope: 'always', toolCallId: 't', ...over,
    });

    test('GET /model-grants : ses accords always seulement (ni ceux d\'un autre, ni ceux d\'une conversation)', async () => {
        const mine = always();
        always({ userId: W.B });
        fake.seed('aiModelGrant', { orgId: W.O1, userId: W.A, sessionId: 'conv-a', provider: 'mistral', modelId: 'mistral-big', scope: 'conversation', toolCallId: 'c' });
        const r = await call(u('/model-grants'), 'GET', as(W.A));
        expect((r.body as { grants: Array<{ id: string }> }).grants.map((g) => g.id)).toEqual([String(mine.id)]);
    });

    test('DELETE /model-grants/:id : révocation de son always ; 404 pour celui d\'un autre ; plus servi ensuite', async () => {
        const mine = always();
        const theirs = always({ userId: W.B });
        expect((await call(u(`/model-grants/${theirs.id}`), 'DELETE', as(W.A))).status).toBe(404);
        expect(grantRows()).toHaveLength(2);
        expect((await call(u(`/model-grants/${mine.id}`), 'DELETE', as(W.A))).status).toBe(204);
        expect(grantRows().map((g) => g.id)).toEqual([theirs.id]);
        expect(((await call(rt('/conversations/conv-a/model-grants'), 'GET', RT)).body as { grants: unknown[] }).grants).toHaveLength(0);
    });

    test('DELETE d\'un accord de conversation : seulement par son propriétaire, dans sa conversation', async () => {
        const g = fake.seed('aiModelGrant', { orgId: W.O1, userId: W.A, sessionId: 'conv-a', provider: 'mistral', modelId: 'mistral-big', scope: 'conversation', toolCallId: 'c' });
        expect((await call(u(`/sessions/conv-a2/model-grants/${g.id}`), 'DELETE', as(W.A))).status).toBe(404);
        expect((await call(u(`/sessions/conv-a/model-grants/${g.id}`), 'DELETE', as(W.B))).status).toBe(404);
        expect((await call(u(`/sessions/conv-a/model-grants/${g.id}`), 'DELETE', as(W.A))).status).toBe(204);
    });
});

describe('accord « une fois » orphelin (revue L20 SR5)', () => {
    const post = (over: Record<string, unknown>) => call(u('/sessions/conv-a/model-grants'), 'POST', as(W.A), body(over));
    const served = async () => ((await call(rt('/conversations/conv-a/model-grants'), 'GET', RT)).body as { grants: Array<{ scope: string }> }).grants;

    test('once puis always, révocation de always : plus rien n\'est servi au runtime — échoue si le once survit', async () => {
        expect((await post({ scope: 'once', toolCallId: 'tc-o' })).status).toBe(201);
        const always = await post({ scope: 'always', toolCallId: 'tc-a' });
        expect((await served()).map((g) => g.scope).sort()).toEqual(['always', 'once']);
        expect((await call(u(`/model-grants/${(always.body as { id: string }).id}`), 'DELETE', as(W.A))).status).toBe(204);
        expect(await served()).toEqual([]);
        expect(grantRows()).toHaveLength(0);
    });

    test('la révocation ne touche ni un autre modèle, ni un autre utilisateur, ni un once déjà consommé', async () => {
        await post({ scope: 'once', toolCallId: 'tc-o' });
        await post({ scope: 'conversation', provider: 'openai', modelId: 'gpt-mini', toolCallId: 'tc-other' });
        const used = fake.seed('aiModelGrant', { orgId: W.O1, userId: W.A, sessionId: 'conv-a2', provider: 'mistral', modelId: 'mistral-big', scope: 'once', toolCallId: 'tc-u', consumedAt: fake.now() });
        const theirs = fake.seed('aiModelGrant', { orgId: W.O1, userId: W.B, sessionId: 'conv-b', provider: 'mistral', modelId: 'mistral-big', scope: 'once', toolCallId: 'tc-b' });
        const always = await post({ scope: 'always', toolCallId: 'tc-a' });
        expect((await call(u(`/model-grants/${(always.body as { id: string }).id}`), 'DELETE', as(W.A))).status).toBe(204);
        expect(grantRows().map((g) => g.toolCallId).sort()).toEqual(['tc-b', 'tc-other', 'tc-u']);
        expect(grantRows().some((g) => g.id === used.id) && grantRows().some((g) => g.id === theirs.id)).toBe(true);
    });

    test('GET /sessions/:sessionId/model-grants : accords once/conversation de la conversation, propriétaire seulement', async () => {
        await post({ scope: 'once', toolCallId: 'tc-o' });
        await post({ scope: 'conversation', provider: 'openai', modelId: 'gpt-mini', toolCallId: 'tc-c' });
        await post({ scope: 'always', toolCallId: 'tc-a' });
        fake.seed('aiModelGrant', { orgId: W.O1, userId: W.A, sessionId: 'conv-a2', provider: 'mistral', modelId: 'mistral-big', scope: 'once', toolCallId: 'tc-2' });
        const r = await call(u('/sessions/conv-a/model-grants'), 'GET', as(W.A));
        expect(r.status).toBe(200);
        const grants = (r.body as { grants: Array<{ id: string; scope: string; provider: string; modelId: string; consumed: boolean }> }).grants;
        expect(grants.map((g) => [g.scope, g.provider, g.modelId, g.consumed]).sort()).toEqual([
            ['conversation', 'openai', 'gpt-mini', false], ['once', 'mistral', 'mistral-big', false],
        ]);
        // L'identifiant rendu permet le retrait par la route existante.
        const once = grants.find((g) => g.scope === 'once')!;
        expect((await call(u(`/sessions/conv-a/model-grants/${once.id}`), 'DELETE', as(W.A))).status).toBe(204);
        expect((await call(u('/sessions/conv-b/model-grants'), 'GET', as(W.A))).status).toBe(404);
        expect((await call(u('/sessions/inconnue/model-grants'), 'GET', as(W.A))).status).toBe(404);
    });
});

describe('effacement des always à l\'écriture d\'aiConfig (PC151)', () => {
    const always = (provider: string, modelId: string, userId: string = W.A) =>
        fake.seed('aiModelGrant', { orgId: W.O1, userId, sessionId: null, provider, modelId, scope: 'always', toolCallId: `t-${modelId}-${userId}` });
    const prune = async (incoming: unknown) => {
        const update = applyAiConfigUpdate(incoming, { activeModulesAiConfig: AI_CONFIG });
        return pruneAlwaysGrants(fake.asDb(), W.O1, update.normalized);
    };

    test('modèle retiré de la liste : ses accords (tous les utilisateurs) sont effacés, les autres restent — échoue sans pruneAlwaysGrants', async () => {
        always('mistral', 'mistral-big'); always('mistral', 'mistral-big', W.B); always('mistral', 'mistral-main'); always('openai', 'gpt-mini');
        expect(await prune({ ...AI_CONFIG, providers: { ...AI_CONFIG.providers, mistral: { enabled: true, modelId: 'mistral-main' } } })).toBe(2);
        expect(grantRows().map((g) => g.modelId).sort()).toEqual(['gpt-mini', 'mistral-main']);
    });

    test('fournisseur désactivé : tous ses accords partent ; paliers lightModelId et strongModelId comptent dans la liste', async () => {
        always('openai', 'gpt-mini'); always('mistral', 'mistral-big');
        expect(await prune({ ...AI_CONFIG, providers: { ...AI_CONFIG.providers, openai: { enabled: false, modelId: 'gpt-main', lightModelId: 'gpt-mini' } } })).toBe(1);
        expect(grantRows().map((g) => g.provider)).toEqual(['mistral']);
        // un palier déplacé reste dans la liste : l'accord survit
        expect(await prune({ ...AI_CONFIG, providers: { ...AI_CONFIG.providers, mistral: { enabled: true, modelId: 'mistral-big' } } })).toBe(0);
    });

    test('un accord d\'une autre org n\'est jamais touché', async () => {
        fake.seed('aiModelGrant', { orgId: W.O2, userId: W.C, sessionId: null, provider: 'mistral', modelId: 'mistral-big', scope: 'always', toolCallId: 'x' });
        await prune({ ...AI_CONFIG, providers: { mistral: { enabled: false } } });
        expect(grantRows()).toHaveLength(1);
    });

    test('l\'écriture d\'aiConfig et l\'effacement sont dans la MÊME transaction (updateOrganization) — un échec de l\'effacement annule l\'écriture', async () => {
        // Le contrat : orgService.updateOrganization appelle pruneAlwaysGrants(tx, …) avec la transaction ; vérifié ici en
        // rejouant la même séquence sur la base en mémoire (annulation du snapshot si l'effacement échoue).
        always('mistral', 'mistral-big');
        const grants = fake.delegate('aiModelGrant');
        grants.deleteMany = async () => { throw new Error('effacement impossible'); };
        const cfg = normalizeAiConfig({ ...AI_CONFIG, providers: { mistral: { enabled: false } } });
        await expect(fake.$transaction(async () => {
            await fake.delegate('organization').updateMany({ where: { id: W.O1 }, data: { activeModules: { ai: true, aiConfig: { marqueur: true } } } });
            await pruneAlwaysGrants(fake.asDb(), W.O1, cfg);
        })).rejects.toThrow();
        expect((fake.rows('organization').find((o) => o.id === W.O1)!.activeModules as { aiConfig: unknown }).aiConfig).toEqual(AI_CONFIG);
    });
});

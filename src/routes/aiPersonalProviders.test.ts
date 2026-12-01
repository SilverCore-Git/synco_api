import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { PERSONAL_PROVIDER_WARNING_VERSION } from '@/services/aiRuntime/featurePolicyContract.js';
import { createAiFeaturePoliciesRouter } from './aiFeaturePolicies.js';
import { createAiPersonalProvidersRouter } from './aiPersonalProviders.js';
import { resolveUsable, deletePersonalProvidersOf } from '@/services/ai/personalProviders.js';

// Fournisseurs IA personnels (15 §12, 07 §13, PC138, PC143-PC145). Sans base (FakeDb). Chaque garde de sécurité a son test ;
// le commentaire « échoue sans » dit quelle protection le test verrouille.

let fake: FakeDb;
let server: TestServer;
let notified: Array<{ userId: string; state: string }>;
const as = (u: string) => ({ 'x-test-user': u });
const pp = (p = '', org: string = W.O1) => `${server.url}/api/orgs/${org}/ai/personal-providers${p}`;
const pol = (p: string) => `${server.url}/api/orgs/${W.O1}/ai/feature-policies${p}`;
const SECRET = ['sk', 'fictif', 'ne', 'jamais', 'rendre'].join('-');

const openPolicy = (mode: 'all' | 'none' = 'all') => fake.seed('aiFeaturePolicy', { orgId: W.O1, feature: 'personal_ai_providers', mode, updatedBy: W.A });
const openaiBody = (over: Record<string, unknown> = {}) => ({
    kind: 'openai', label: 'Mon OpenAI', config: { modelId: 'gpt-x', lightModelId: 'gpt-mini' }, apiKey: SECRET,
    warningVersion: PERSONAL_PROVIDER_WARNING_VERSION, ...over,
});
const customBody = (over: Record<string, unknown> = {}) => ({
    kind: 'custom', label: 'Mon serveur', config: { modelId: 'llama', endpointUrl: 'https://llm.exemple.test/v1' }, apiKey: SECRET,
    warningVersion: PERSONAL_PROVIDER_WARNING_VERSION, ...over,
});
const add = async (user: string, body: Record<string, unknown>) => call(pp(), 'POST', as(user), body);
const rowsOf = () => fake.rows('aiPersonalProvider');

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    fake.seed('user', { id: 'user-d', name: 'D', pseudo: null });
    fake.seed('orgMember', { organizationId: W.O1, userId: 'user-d', role: 'MEMBER' });
    notified = [];
    const t = makeTestDeps(fake, { realFeaturePolicy: true });
    server = await startUserApp([
        ['/api/orgs/:orgId/ai/personal-providers', createAiPersonalProvidersRouter(t.deps, async (userId, p) => { notified.push({ userId, state: p.state }); })],
        ['/api/orgs/:orgId/ai/feature-policies', createAiFeaturePoliciesRouter(t.deps)],
    ]);
});
afterEach(async () => {
    await server?.close();
});

describe('politique personal_ai_providers : fermée par défaut (PC146)', () => {
    test('POST refusé sans politique (403 feature_not_allowed), rien d\'écrit — échoue sans le contrôle de politique', async () => {
        expect(await add(W.B, openaiBody())).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        expect(rowsOf()).toHaveLength(0);
    });

    test('mode list : seuls les membres de la liste ; mode all : tous ; une autre org n\'ouvre rien', async () => {
        openPolicy('none');
        expect((await add(W.B, openaiBody())).status).toBe(403);
        fake.rows('aiFeaturePolicy')[0].mode = 'list';
        fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature: 'personal_ai_providers', userId: W.B });
        expect((await add(W.B, openaiBody())).status).toBe(201);
        expect((await add('user-d', openaiBody())).status).toBe(403);
        // une politique ouverte dans O2 ne vaut pas pour O1
        fake.seed('aiFeaturePolicy', { orgId: W.O2, feature: 'personal_ai_providers', mode: 'all', updatedBy: W.C });
        expect((await add(W.A, openaiBody())).status).toBe(403);
    });

    test('GET /me de la politique liste personal_ai_providers (activé = autorisé)', async () => {
        openPolicy();
        const r = await call(pol('/me'), 'GET', as(W.B));
        const f = (r.body as { features: Array<{ feature: string; allowed: boolean; enabled: boolean }> }).features.find((x) => x.feature === 'personal_ai_providers');
        expect(f).toMatchObject({ allowed: true, enabled: true });
    });
});

describe('ajout : types permis, avertissement, borne de 5', () => {
    beforeEach(() => openPolicy());

    test('201 : la clé n\'est JAMAIS renvoyée (hasApiKey seulement), ni dans la liste du membre — échoue sans le filtrage de la vue', async () => {
        const r = await add(W.B, openaiBody());
        expect(r.status).toBe(201);
        expect(JSON.stringify(r.body)).not.toContain(SECRET);
        expect(r.body).toMatchObject({ kind: 'openai', hasApiKey: true, state: 'active', config: { v: 1, modelId: 'gpt-x', lightModelId: 'gpt-mini' } });
        const list = await call(pp(), 'GET', as(W.B));
        expect(JSON.stringify(list.body)).not.toContain(SECRET);
        expect((list.body as { providers: unknown[] }).providers).toHaveLength(1);
        expect(rowsOf()[0].apiKey).toBe(SECRET); // stockée (chiffrée par la couche Prisma), jamais rendue
    });

    test('400 warning_outdated : avertissement non accepté ou périmé', async () => {
        expect(await add(W.B, openaiBody({ warningVersion: 0 }))).toEqual({ status: 400, body: { error: 'warning_outdated' } });
        expect(await add(W.B, openaiBody({ warningVersion: PERSONAL_PROVIDER_WARNING_VERSION + 1 }))).toEqual({ status: 400, body: { error: 'warning_outdated' } });
        expect(rowsOf()).toHaveLength(0);
    });

    test('403 personal_provider_kind : type retiré par l\'admin (aiConfig.personalProviders.allowedKinds)', async () => {
        fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = { ai: true, aiConfig: { personalProviders: { allowedKinds: ['custom'] } } };
        expect(await add(W.B, openaiBody())).toEqual({ status: 403, body: { error: 'personal_provider_kind' } });
        expect((await add(W.B, customBody())).status).toBe(201);
    });

    test('409 personal_provider_limit au 6e ; la borne est par membre ET par org', async () => {
        for (let i = 0; i < 5; i++) expect((await add(W.B, openaiBody({ label: `p${i}` }))).status).toBe(201);
        expect(await add(W.B, openaiBody())).toEqual({ status: 409, body: { error: 'personal_provider_limit' } });
        expect((await add('user-d', openaiBody())).status).toBe(201);
    });

    test('400 invalid_body : type inconnu (local), libellé vide ou trop long, modèle absent, clé absente en cloud, adresse custom invalide, passerelle sans HTTPS', async () => {
        for (const body of [
            openaiBody({ kind: 'local' }), openaiBody({ label: '' }), openaiBody({ label: 'x'.repeat(61) }), openaiBody({ config: {} }),
            openaiBody({ apiKey: null }), customBody({ config: { modelId: 'm' } }), customBody({ config: { modelId: 'm', endpointUrl: 'ftp://x' } }),
            { kind: 'gateway', label: 'g', config: { modelId: 'm', gatewayUrl: 'http://passerelle.test' }, warningVersion: 1 },
            { ...openaiBody(), extra: 1 },
        ]) {
            expect((await add(W.B, body)).status).toBe(400);
        }
        expect(rowsOf()).toHaveLength(0);
    });

    test('un type cloud ne garde pas d\'adresse du membre (pas de SSRF) : endpointUrl est ignorée', async () => {
        const r = await add(W.B, openaiBody({ config: { modelId: 'm', endpointUrl: 'http://169.254.169.254/' } }));
        expect(r.status).toBe(201);
        expect(JSON.parse(String(rowsOf()[0].config))).toEqual({ v: 1, modelId: 'm' });
    });
});

describe('isolation : un membre n\'atteint que ses lignes, dans son org', () => {
    beforeEach(async () => {
        openPolicy();
        expect((await add(W.B, customBody())).status).toBe(201);
    });
    const id = () => String(rowsOf()[0].id);

    test('PATCH, DELETE et secret d\'une ligne d\'un autre membre : 404 — échoue sans le filtre userId', async () => {
        expect((await call(pp(`/${id()}`), 'PATCH', as('user-d'), { label: 'pirate' })).status).toBe(404);
        expect((await call(pp(`/${id()}/secret`), 'GET', as('user-d'))).status).toBe(404);
        expect((await call(pp(`/${id()}`), 'DELETE', as('user-d'))).status).toBe(404);
        expect(rowsOf()[0].label).toBe('Mon serveur');
    });

    test('la ligne d\'une autre org n\'est ni listée, ni servie', async () => {
        fake.seed('aiPersonalProvider', { orgId: W.O2, userId: W.A, kind: 'custom', label: 'ailleurs', config: '{"modelId":"m"}', apiKey: SECRET, warningVersion: 1 });
        const mine = await call(pp('', W.O1), 'GET', as(W.A));
        expect((mine.body as { providers: unknown[] }).providers).toHaveLength(0);
        const other = rowsOf().find((r) => r.orgId === W.O2)!;
        expect((await call(pp(`/${other.id}/secret`, W.O2), 'GET', as(W.B))).status).toBe(403); // B n'est pas membre de O2
        await expect(resolveUsable(fake.asDb(), W.O1, W.A, String(other.id), fake.now())).rejects.toMatchObject({ code: 'not_found' });
    });

    test('secret : le propriétaire lit sa clé custom, Cache-Control: no-store', async () => {
        const res = await fetch(pp(`/${id()}/secret`), { headers: as(W.B) });
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ apiKey: SECRET });
    });

    test('secret : 404 pour un type cloud (la clé d\'un fournisseur cloud ne sort jamais du serveur)', async () => {
        const r = await add(W.B, openaiBody());
        expect((await call(pp(`/${(r.body as { id: string }).id}/secret`), 'GET', as(W.B))).status).toBe(404);
    });

    test('PATCH : apiKey null retire la clé d\'un custom ; refus pour un type cloud', async () => {
        expect((await call(pp(`/${id()}`), 'PATCH', as(W.B), { apiKey: null })).body).toMatchObject({ hasApiKey: false });
        const cloud = (await add(W.B, openaiBody())).body as { id: string };
        expect((await call(pp(`/${cloud.id}`), 'PATCH', as(W.B), { apiKey: null })).status).toBe(400);
    });
});

describe('administration : liste sans clé, blocage et déblocage (PC145)', () => {
    let lineId: string;
    beforeEach(async () => {
        openPolicy();
        lineId = String(((await add(W.B, customBody())).body as { id: string }).id);
        await add('user-d', openaiBody());
    });

    test('un membre ordinaire reçoit 403 sur /admin, block et unblock — échoue sans le contrôle ORG_AI', async () => {
        expect(await call(pp('/admin'), 'GET', as(W.B))).toEqual({ status: 403, body: { error: 'forbidden' } });
        expect((await call(pp(`/${lineId}/block`), 'POST', as(W.B))).status).toBe(403);
        expect((await call(pp(`/${lineId}/unblock`), 'POST', as(W.B))).status).toBe(403);
        expect(rowsOf().find((r) => r.id === lineId)!.blockedAt).toBeNull();
        expect(rowsOf().find((r) => r.id === lineId)!.apiKey).toBe(SECRET);
    });

    test('un admin d\'une autre org n\'a aucun droit ici', async () => {
        // A est propriétaire de O1 mais simple membre de O2 : sans droit sur les lignes de O2
        fake.seed('aiPersonalProvider', { orgId: W.O2, userId: W.C, kind: 'custom', label: 'o2', config: '{"modelId":"m"}', apiKey: SECRET, warningVersion: 1 });
        const other = rowsOf().find((r) => r.orgId === W.O2)!;
        expect((await call(pp(`/${other.id}/block`, W.O2), 'POST', as(W.A))).status).toBe(403);
        expect((await call(pp('/admin', W.O2), 'GET', as(W.A))).status).toBe(403);
        expect(other.blockedAt).toBeNull();
    });

    test('liste d\'admin : membre, type, libellé, hôte, modèles, état ; JAMAIS la clé ni de date d\'usage — échoue sans le filtrage de la vue admin', async () => {
        const r = await call(pp('/admin'), 'GET', as(W.A));
        expect(r.status).toBe(200);
        const text = JSON.stringify(r.body);
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain('apiKey');
        expect(text).not.toMatch(/lastUsed|usedAt/);
        const items = (r.body as { items: Array<Record<string, unknown>> }).items;
        expect(items.find((i) => i.id === lineId)).toMatchObject({ userId: W.B, kind: 'custom', label: 'Mon serveur', host: 'llm.exemple.test', models: ['llama'], state: 'active' });
    });

    test('pagination de 50 par page par curseur ; filtres membre et type', async () => {
        for (let i = 0; i < 60; i++) fake.seed('aiPersonalProvider', { orgId: W.O1, userId: `u${i % 30}`, kind: 'openai', label: 'l', config: '{"modelId":"m"}', apiKey: null, warningVersion: 1 });
        const p1 = (await call(pp('/admin'), 'GET', as(W.A))).body as { items: Array<{ id: string }>; next: string | null };
        expect(p1.items).toHaveLength(50);
        expect(p1.next).toBe(p1.items[49].id);
        const p2 = (await call(pp(`/admin?cursor=${p1.next}`), 'GET', as(W.A))).body as { items: unknown[]; next: string | null };
        expect(p2.items).toHaveLength(12);
        expect(p2.next).toBeNull();
        const byMember = (await call(pp(`/admin?memberId=${W.B}`), 'GET', as(W.A))).body as { items: unknown[] };
        expect(byMember.items).toHaveLength(1);
        expect(((await call(pp('/admin?kind=gateway'), 'GET', as(W.A))).body as { items: unknown[] }).items).toHaveLength(0);
        expect((await call(pp('/admin?kind=nimporte'), 'GET', as(W.A))).status).toBe(400);
    });

    test('blocage : clé effacée dans la même écriture que blockedAt (PC145), journal provider_blocked, membre informé — échoue sans l\'effacement', async () => {
        expect((await call(pp(`/${lineId}/block`), 'POST', as(W.A))).status).toBe(204);
        const row = rowsOf().find((r) => r.id === lineId)!;
        expect(row.blockedAt).toBeInstanceOf(Date);
        expect(row.blockedBy).toBe(W.A);
        expect(row.apiKey).toBeNull();
        expect(fake.rows('aiFeaturePolicyEvent').filter((e) => e.type === 'provider_blocked')).toMatchObject([{ feature: 'personal_ai_providers', actorId: W.A, userId: W.B }]);
        expect(notified).toEqual([{ userId: W.B, state: 'blocked' }]);
    });

    test('blocage atomique : si le journal échoue, la clé n\'est pas effacée (même transaction)', async () => {
        const events = fake.delegate('aiFeaturePolicyEvent');
        const original = events.create.bind(events);
        events.create = async () => { throw new Error('journal indisponible'); };
        expect((await call(pp(`/${lineId}/block`), 'POST', as(W.A))).status).toBe(500);
        events.create = original;
        const row = rowsOf().find((r) => r.id === lineId)!;
        expect(row.blockedAt).toBeNull();
        expect(row.apiKey).toBe(SECRET);
    });

    test('ligne bloquée : usage refusé, secret refusé, PATCH refusé, le membre voit state blocked et peut supprimer', async () => {
        await call(pp(`/${lineId}/block`), 'POST', as(W.A));
        expect(await call(pp(`/${lineId}/secret`), 'GET', as(W.B))).toEqual({ status: 403, body: { error: 'personal_provider_blocked' } });
        expect(await call(pp(`/${lineId}`), 'PATCH', as(W.B), { label: 'x' })).toEqual({ status: 403, body: { error: 'personal_provider_blocked' } });
        const mine = (await call(pp(), 'GET', as(W.B))).body as { providers: Array<{ state: string; hasApiKey: boolean }> };
        expect(mine.providers[0]).toMatchObject({ state: 'blocked', hasApiKey: false });
        expect((await call(pp(`/${lineId}`), 'DELETE', as(W.B))).status).toBe(204);
    });

    test('un tour server (type cloud) s\'arrête à l\'appel suivant : resolveUsable refuse une ligne bloquée', async () => {
        const cloud = rowsOf().find((r) => r.kind === 'openai')!;
        await expect(resolveUsable(fake.asDb(), W.O1, 'user-d', String(cloud.id), fake.now())).resolves.toMatchObject({ kind: 'openai', apiKey: SECRET });
        await call(pp(`/${cloud.id}/block`), 'POST', as(W.A));
        await expect(resolveUsable(fake.asDb(), W.O1, 'user-d', String(cloud.id), fake.now())).rejects.toMatchObject({ code: 'personal_provider_blocked' });
    });

    test('déblocage : la ligne redevient active mais SANS clé (ressaisie par le membre) ; journal provider_unblocked', async () => {
        await call(pp(`/${lineId}/block`), 'POST', as(W.A));
        expect((await call(pp(`/${lineId}/unblock`), 'POST', as(W.A))).status).toBe(204);
        const row = rowsOf().find((r) => r.id === lineId)!;
        expect(row.blockedAt).toBeNull();
        expect(row.apiKey).toBeNull();
        expect(fake.rows('aiFeaturePolicyEvent').map((e) => e.type)).toContain('provider_unblocked');
        const cloud = rowsOf().find((r) => r.kind === 'openai')!;
        await call(pp(`/${cloud.id}/block`), 'POST', as(W.A));
        await call(pp(`/${cloud.id}/unblock`), 'POST', as(W.A));
        await expect(resolveUsable(fake.asDb(), W.O1, 'user-d', String(cloud.id), fake.now())).rejects.toMatchObject({ code: 'invalid_body' }); // pas de clé : inutilisable
        expect((await call(pp(`/${cloud.id}`), 'PATCH', as('user-d'), { apiKey: 'nouvelle' })).status).toBe(200);
        await expect(resolveUsable(fake.asDb(), W.O1, 'user-d', String(cloud.id), fake.now())).resolves.toMatchObject({ apiKey: 'nouvelle' });
    });

    test('404 : bloquer une ligne inconnue ou d\'une autre org', async () => {
        expect((await call(pp('/inconnue/block'), 'POST', as(W.A))).status).toBe(404);
    });
});

describe('retrait de l\'autorisation : clés effacées tout de suite (PC145)', () => {
    beforeEach(async () => {
        openPolicy();
        await add(W.B, customBody());
        await add('user-d', openaiBody());
    });

    test('all → none : toutes les lignes retirées, apiKey effacée dans la même transaction, état withdrawn, usage refusé — échoue sans withdrawPersonalProviders', async () => {
        expect((await call(pol('/personal_ai_providers'), 'PUT', as(W.A), { mode: 'none' })).body).toMatchObject({ mode: 'none', revoked: 2 });
        for (const r of rowsOf()) {
            expect(r.apiKey).toBeNull();
            expect(r.withdrawnAt).toBeInstanceOf(Date);
        }
        const mine = (await call(pp(), 'GET', as(W.B))).body as { providers: Array<{ state: string }> };
        expect(mine.providers[0].state).toBe('withdrawn');
        const cloud = rowsOf().find((r) => r.kind === 'openai')!;
        await expect(resolveUsable(fake.asDb(), W.O1, 'user-d', String(cloud.id), fake.now())).rejects.toBeTruthy();
    });

    test('all → list : seuls les membres HORS liste perdent leurs lignes ; retrait d\'un membre de la liste : ses lignes seulement', async () => {
        await call(pol('/personal_ai_providers'), 'PUT', as(W.A), { mode: 'list', userIds: [W.B] });
        expect(rowsOf().find((r) => r.userId === W.B)!.withdrawnAt).toBeNull();
        expect(rowsOf().find((r) => r.userId === W.B)!.apiKey).toBe(SECRET);
        expect(rowsOf().find((r) => r.userId === 'user-d')!.apiKey).toBeNull();
        await call(pol('/personal_ai_providers/members/remove'), 'POST', as(W.A), { userIds: [W.B] });
        expect(rowsOf().find((r) => r.userId === W.B)!.apiKey).toBeNull();
    });

    test('GET de la politique annonce le nombre de fournisseurs en service avant le retrait', async () => {
        const r = await call(pol(''), 'GET', as(W.A));
        const p = (r.body as { policies: Array<{ feature: string; enabledCount: number }> }).policies.find((x) => x.feature === 'personal_ai_providers');
        expect(p?.enabledCount).toBe(2);
    });
});

describe('usage (régime server) : resolveUsable et effacement', () => {
    beforeEach(() => openPolicy());

    test('custom et gateway ne sont jamais servis par l\'API (personal_provider_client_only) : le navigateur appelle lui-même', async () => {
        const id = String(((await add(W.B, customBody())).body as { id: string }).id);
        await expect(resolveUsable(fake.asDb(), W.O1, W.B, id, fake.now())).rejects.toMatchObject({ code: 'personal_provider_client_only' });
    });

    test('politique fermée après coup : l\'usage est refusé même si la ligne n\'a pas été marquée (contrôle à chaque usage)', async () => {
        const id = String(((await add(W.B, openaiBody())).body as { id: string }).id);
        fake.rows('aiFeaturePolicy')[0].mode = 'none';
        await expect(resolveUsable(fake.asDb(), W.O1, W.B, id, fake.now())).rejects.toMatchObject({ code: 'feature_not_allowed' });
    });

    test('avertissement d\'une version plus ancienne : refusé jusqu\'à ré-acceptation', async () => {
        const id = String(((await add(W.B, openaiBody())).body as { id: string }).id);
        fake.rows('aiPersonalProvider')[0].warningVersion = 0;
        await expect(resolveUsable(fake.asDb(), W.O1, W.B, id, fake.now())).rejects.toMatchObject({ code: 'warning_outdated' });
    });

    test('départ de l\'org et suppression du compte : lignes et accords effacés (deletePersonalProvidersOf)', async () => {
        await add(W.B, openaiBody());
        fake.seed('aiModelGrant', { orgId: W.O1, userId: W.B, scope: 'always', provider: 'openai', modelId: 'm', toolCallId: 't' });
        fake.seed('aiModelGrant', { orgId: W.O2, userId: W.B, scope: 'always', provider: 'openai', modelId: 'm', toolCallId: 't' });
        fake.seed('aiPersonalProvider', { orgId: W.O2, userId: W.B, kind: 'openai', label: 'o2', config: '{"modelId":"m"}', apiKey: 'k', warningVersion: 1 });
        await deletePersonalProvidersOf(fake.asDb(), W.O1, W.B);
        expect(rowsOf().map((r) => r.orgId)).toEqual([W.O2]);
        expect(fake.rows('aiModelGrant').map((r) => r.orgId)).toEqual([W.O2]);
        await deletePersonalProvidersOf(fake.asDb(), undefined, W.B);
        expect(rowsOf()).toHaveLength(0);
        expect(fake.rows('aiModelGrant')).toHaveLength(0);
    });
});

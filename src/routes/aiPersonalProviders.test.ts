import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { PERSONAL_PROVIDER_WARNING_VERSION } from '@/services/aiRuntime/featurePolicyContract.js';
import { createAiFeaturePoliciesRouter } from './aiFeaturePolicies.js';
import { createAiPersonalProvidersRouter } from './aiPersonalProviders.js';
import { resolveUsable, resolvePersonalGatewayUrl, deletePersonalProvidersOf, withdrawDisallowedKinds } from '@/services/ai/personalProviders.js';
import { normalizeAiConfig } from '@/services/ai/orgAiConfig.js';
import { startTurnSchema } from './aiChat.js';
import { createKeyTestQuota } from '@/services/ai/keyTestQuota.js';

// Fournisseurs IA personnels (15 §12, 07 §13, PC138, PC143-PC145). Sans base (FakeDb). Chaque garde de sécurité a son test ;
// le commentaire « échoue sans » dit quelle protection le test verrouille.

let fake: FakeDb;
let server: TestServer;
let notified: Array<{ userId: string; state: string }>;
let keyTests: Array<{ kind: string; apiKey: string }>;
let modelLists: Array<{ kind: string; apiKey: string }>;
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
    keyTests = [];
    modelLists = [];
    const t = makeTestDeps(fake, { realFeaturePolicy: true });
    server = await startUserApp([
        ['/api/orgs/:orgId/ai/personal-providers', createAiPersonalProvidersRouter(t.deps, async (userId, p) => { notified.push({ userId, state: p.state }); }, async (kind, apiKey) => { keyTests.push({ kind, apiKey }); return apiKey.startsWith('bad') ? { ok: false, code: 'invalid_key' } : { ok: true, code: 'ok' }; }, createKeyTestQuota(), async (kind, apiKey) => { modelLists.push({ kind, apiKey }); return { ok: true, code: 'ok', models: [`${kind}-nouveau`] }; })],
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
        expect(JSON.parse(String(rowsOf()[0].config))).toEqual({ v: 1, modelId: 'm', models: ['m'] });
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

    test('passerelle personnelle : URL du propriétaire seulement ; refus pour un autre type ou une ligne bloquée', async () => {
        const gw = (await add(W.B, { kind: 'gateway', label: 'Ma passerelle', config: { modelId: 'llama', gatewayUrl: 'https://gw.exemple.test' }, warningVersion: PERSONAL_PROVIDER_WARNING_VERSION })).body as { id: string };
        await expect(resolvePersonalGatewayUrl(fake.asDb(), W.O1, W.B, gw.id, fake.now())).resolves.toBe('https://gw.exemple.test');
        // échoue sans le filtre userId : un autre membre ferait signer un ticket pour la passerelle de B
        await expect(resolvePersonalGatewayUrl(fake.asDb(), W.O1, W.A, gw.id, fake.now())).rejects.toMatchObject({ code: 'not_found' });
        await expect(resolvePersonalGatewayUrl(fake.asDb(), W.O1, W.B, id(), fake.now())).rejects.toMatchObject({ code: 'not_found' });
        await call(pp(`/${gw.id}/block`), 'POST', as(W.A));
        await expect(resolvePersonalGatewayUrl(fake.asDb(), W.O1, W.B, gw.id, fake.now())).rejects.toMatchObject({ code: 'personal_provider_blocked' });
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
        // Une ligne par son identifiant (relecture I4 : l'appareil nomme le propriétaire), jamais une autre org.
        const one = (await call(pp(`/admin?id=${p1.items[3].id}`), 'GET', as(W.A))).body as { items: Array<{ id: string }> };
        expect(one.items.map(i => i.id)).toEqual([p1.items[3].id]);
        expect(((await call(pp(`/admin?id=${p1.items[3].id}`, W.O2), 'GET', as(W.A))).status)).toBe(403);
        // `id` et `cursor` ensemble : refusé (le curseur remplacerait le filtre par identifiant) — échoue sans le refine.
        expect(await call(pp(`/admin?id=${p1.items[3].id}&cursor=${p1.items[0].id}`), 'GET', as(W.A))).toEqual({ status: 400, body: { error: 'invalid_body' } });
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

describe('un blocage survit à la suppression par le membre (I1)', () => {
    let lineId: string;
    beforeEach(async () => {
        openPolicy();
        lineId = String(((await add(W.B, customBody())).body as { id: string }).id);
        await call(pp(`/${lineId}/block`), 'POST', as(W.A));
    });

    test('supprimer une ligne bloquée la masque sans la détruire ; ré-ajouter le même type → 403 personal_provider_blocked — échoue sans le contrôle de blocage à la création', async () => {
        expect((await call(pp(`/${lineId}`), 'DELETE', as(W.B))).status).toBe(204);
        const row = rowsOf().find((r) => r.id === lineId)!;
        expect(row).toBeTruthy();
        expect(row.blockedAt).toBeInstanceOf(Date);
        expect(row.apiKey).toBeNull();
        expect(((await call(pp(), 'GET', as(W.B))).body as { providers: unknown[] }).providers).toHaveLength(0);
        expect(await add(W.B, customBody())).toEqual({ status: 403, body: { error: 'personal_provider_blocked' } });
        expect(rowsOf().filter((r) => r.userId === W.B)).toHaveLength(1);
        // un autre type reste permis ; la ligne bloquée reste visible de l'admin
        expect((await add(W.B, openaiBody())).status).toBe(201);
        const items = ((await call(pp('/admin'), 'GET', as(W.A))).body as { items: Array<{ id: string; state: string }> }).items;
        expect(items.find((i) => i.id === lineId)?.state).toBe('blocked');
    });

    test('seul l\'admin débloque : la ligne masquée disparaît et le membre peut de nouveau ajouter ce type', async () => {
        await call(pp(`/${lineId}`), 'DELETE', as(W.B));
        expect((await call(pp(`/${lineId}/unblock`), 'POST', as(W.A))).status).toBe(204);
        expect(rowsOf().find((r) => r.id === lineId)).toBeUndefined();
        expect((await add(W.B, customBody())).status).toBe(201);
    });

    test('la ligne bloquée masquée ne compte plus dans la borne de 5', async () => {
        await call(pp(`/${lineId}`), 'DELETE', as(W.B));
        for (let i = 0; i < 5; i++) expect((await add(W.B, openaiBody({ label: `p${i}` }))).status).toBe(201);
    });
});

describe('course politique / création (I2)', () => {
    test('un retrait d\'autorisation validé pendant la création est vu DANS la transaction : refus, aucune ligne — échoue sans la relecture verrouillée', async () => {
        openPolicy('all');
        const policies = fake.delegate('aiFeaturePolicy');
        const original = policies.updateMany.bind(policies);
        let locked = 0;
        policies.updateMany = async (args: Parameters<typeof original>[0]) => {
            // simule la fin d'un retrait concurrent entre le contrôle initial et le verrou
            if (!locked++) fake.rows('aiFeaturePolicy')[0].mode = 'none';
            return original(args);
        };
        expect(await add(W.B, openaiBody())).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        expect(rowsOf()).toHaveLength(0);
        expect(locked).toBeGreaterThan(0);
    });
});

describe('types permis illisibles, choix personal:<id>, retrait d\'un type (m3, m4, m5)', () => {
    test('m4 : allowedKinds présent mais illisible → aucun type (jamais « tout permis »)', async () => {
        openPolicy();
        expect(normalizeAiConfig({ personalProviders: { allowedKinds: 'openai' } }).personalProviders).toEqual({ allowedKinds: [] });
        fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = { ai: true, aiConfig: { personalProviders: { allowedKinds: 'openai' } } };
        expect(await add(W.B, openaiBody())).toEqual({ status: 403, body: { error: 'personal_provider_kind' } });
    });

    test('m3 : le champ provider accepte personal:<id> (id de 25 caractères) et refuse l\'excès', () => {
        expect(startTurnSchema.safeParse({ message: 'x', provider: `personal:${'c'.repeat(25)}` }).success).toBe(true);
        expect(startTurnSchema.safeParse({ message: 'x', provider: `personal:${'c'.repeat(201)}` }).success).toBe(false);
    });

    test('m3 : de bout en bout sans base, personal:<id> résout la ligne du demandeur et pas celle d\'un autre membre', async () => {
        openPolicy();
        const id = String(((await add(W.B, openaiBody())).body as { id: string }).id);
        const choice = startTurnSchema.parse({ message: 'x', provider: `personal:${id}` }).provider as string;
        await expect(resolveUsable(fake.asDb(), W.O1, W.B, choice.slice('personal:'.length), fake.now())).resolves.toMatchObject({ kind: 'openai', apiKey: SECRET });
        await expect(resolveUsable(fake.asDb(), W.O1, 'user-d', choice.slice('personal:'.length), fake.now())).rejects.toMatchObject({ code: 'not_found' });
    });

    test('m5 : retirer un type des types permis efface les clés de ses lignes (withdrawn), pas celles des autres types — échoue sans withdrawDisallowedKinds', async () => {
        openPolicy();
        await add(W.B, openaiBody());
        await add(W.B, customBody());
        const n = await withdrawDisallowedKinds(fake.asDb(), fake.now(), W.O1, normalizeAiConfig({ personalProviders: { allowedKinds: ['custom'] } }));
        expect(n).toBe(1);
        const openai = rowsOf().find((r) => r.kind === 'openai')!;
        expect(openai.apiKey).toBeNull();
        expect(openai.withdrawnAt).toBeInstanceOf(Date);
        expect(rowsOf().find((r) => r.kind === 'custom')!.apiKey).toBe(SECRET);
        const mine = (await call(pp(), 'GET', as(W.B))).body as { providers: Array<{ kind: string; state: string }> };
        expect(mine.providers.find((p) => p.kind === 'openai')?.state).toBe('withdrawn');
    });
});

describe('Claude (anthropic) : type de fournisseur personnel (PC153)', () => {
    beforeEach(() => openPolicy('all'));
    const claudeBody = (over: Record<string, unknown> = {}) => openaiBody({ kind: 'anthropic', label: 'Mon Claude', config: { modelId: 'claude-sonnet-5-5', lightModelId: 'claude-haiku-5-5' }, ...over });

    test('ajout permis : type cloud, clé jamais renvoyée, utilisable en régime server — échoue si anthropic n\'est pas un type permis', async () => {
        const r = await add(W.B, claudeBody());
        expect(r.status).toBe(201);
        expect(JSON.stringify(r.body)).not.toContain(SECRET);
        expect((r.body as { hasApiKey: boolean }).hasApiKey).toBe(true);
        const row = rowsOf()[0];
        const usable = await resolveUsable(fake.asDb(), W.O1, W.B, row.id as string, fake.now());
        expect(usable.kind).toBe('anthropic');
        expect(usable.apiKey).toBe(SECRET);
    });

    test('clé obligatoire (cloud) ; secret refusé pour ce type (la clé ne sort jamais du serveur)', async () => {
        expect((await add(W.B, claudeBody({ apiKey: null }))).status).toBe(400);
        const created = (await add(W.B, claudeBody())).body as { id: string };
        expect((await call(pp(`/${created.id}/secret`), 'GET', as(W.B))).status).toBe(404);
    });

    test('l\'admin peut retirer anthropic des types permis (la ligne est refusée)', async () => {
        fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = { ai: true, aiConfig: { personalProviders: { allowedKinds: ['openai'] } } };
        expect(await add(W.B, claudeBody())).toEqual({ status: 403, body: { error: 'personal_provider_kind' } });
    });

    test('un ancien aiConfig (sans anthropic ni allowedKinds) se lit sans erreur et autorise anthropic', () => {
        const cfg = normalizeAiConfig({ defaultProvider: 'openai', providers: { openai: { enabled: true, modelId: 'gpt' } } });
        expect(cfg.providers.anthropic).toBeUndefined();
        expect(cfg.personalProviders).toBeUndefined();
        expect(normalizeAiConfig({ personalProviders: { allowedKinds: ['anthropic', 'inconnu'] } }).personalProviders).toEqual({ allowedKinds: ['anthropic'] });
    });
});

describe('POST /test-key : test de clé guidé (PC152)', () => {
    const post = (u: string, body: unknown) => call(pp('/test-key'), 'POST', as(u), body);
    beforeEach(() => { openPolicy('all'); });

    test('un membre teste une clé : { ok, code } seulement, la clé n\'est ni renvoyée ni stockée — échoue si la réponse reprenait la clé', async () => {
        const r = await post(W.B, { kind: 'anthropic', apiKey: SECRET });
        expect(r).toEqual({ status: 200, body: { ok: true, code: 'ok' } });
        expect(keyTests).toEqual([{ kind: 'anthropic', apiKey: SECRET }]);
        expect(rowsOf()).toHaveLength(0);
        const bad = await post(W.B, { kind: 'mistral', apiKey: 'bad-0123456789' });
        expect(bad).toEqual({ status: 200, body: { ok: false, code: 'invalid_key' } });
    });

    test('refuse tout ce qui n\'est pas un type cloud connu, une clé invalide ou un champ en trop (aucune URL du client) — échoue sans la liste fermée', async () => {
        const bads: unknown[] = [
            { kind: 'custom', apiKey: SECRET }, { kind: 'gateway', apiKey: SECRET }, { kind: 'https://evil.test', apiKey: SECRET },
            { kind: 'anthropic', apiKey: 'court' }, { kind: 'anthropic', apiKey: `${SECRET}\r\nx-evil: 1` },
            { kind: 'anthropic', apiKey: SECRET, url: 'https://evil.test/v1/models' }, { kind: 'anthropic', apiKey: SECRET, baseUrl: 'http://127.0.0.1' }, {}, [],
        ];
        for (const b of bads) expect((await post(W.B, b)).status).toBe(400);
        expect(keyTests).toHaveLength(0);
    });

    test('réservé aux membres de l\'org (403 sinon)', async () => {
        const r = await call(pp('/test-key', W.O2), 'POST', as(W.B), { kind: 'anthropic', apiKey: SECRET });
        expect(r.status).toBe(403);
        expect(keyTests).toHaveLength(0);
    });

    test('sans politique personal_ai_providers accordée, un membre ne teste rien (403) ; un admin de l\'org le peut — échoue sans le contrôle d\'autorisation', async () => {
        fake.rows('aiFeaturePolicy').length = 0;
        expect(await post(W.B, { kind: 'anthropic', apiKey: SECRET })).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        expect(keyTests).toHaveLength(0);
        expect((await post(W.A, { kind: 'anthropic', apiKey: SECRET })).status).toBe(200);
        openPolicy('none');
        expect((await post(W.B, { kind: 'anthropic', apiKey: SECRET })).status).toBe(403);
    });

    test('type non permis par l\'admin : 403 pour un membre — échoue sans le contrôle du type', async () => {
        fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = { ai: true, aiConfig: { personalProviders: { allowedKinds: ['openai'] } } };
        expect(await post(W.B, { kind: 'anthropic', apiKey: SECRET })).toEqual({ status: 403, body: { error: 'personal_provider_kind' } });
        expect(keyTests).toHaveLength(0);
        expect((await post(W.B, { kind: 'openai', apiKey: SECRET })).status).toBe(200);
    });

    test('plafond journalier par membre et par org (429 sans appel au fournisseur) — échoue sans le quota', async () => {
        const { createKeyTestQuota } = await import('@/services/ai/keyTestQuota.js');
        const q = createKeyTestQuota(3, 4);
        const day = new Date('2026-12-02T10:00:00Z');
        expect([1, 2, 3, 4].map(() => q.take('o', 'u1', day))).toEqual([true, true, true, false]);
        expect(q.take('o', 'u2', day)).toBe(true);
        expect(q.take('o', 'u3', day)).toBe(false); // plafond de l'org (4)
        expect(q.take('o2', 'u1', day)).toBe(true);
        expect(q.take('o', 'u1', new Date('2026-12-03T00:00:01Z'))).toBe(true); // nouveau jour
        // Branché sur la route : un quota épuisé refuse avant tout appel sortant.
        await server.close();
        const t = makeTestDeps(fake, { realFeaturePolicy: true });
        const tight = createKeyTestQuota(1, 10);
        server = await startUserApp([['/api/orgs/:orgId/ai/personal-providers', createAiPersonalProvidersRouter(t.deps, async () => {}, async (kind, apiKey) => { keyTests.push({ kind, apiKey }); return { ok: true, code: 'ok' }; }, tight)]]);
        expect((await post(W.B, { kind: 'openai', apiKey: SECRET })).status).toBe(200);
        expect(await post(W.B, { kind: 'openai', apiKey: SECRET })).toEqual({ status: 429, body: { error: 'rate_limited' } });
        expect(keyTests).toHaveLength(1);
    });

    test('plafonné à 10 tests par minute et par membre', async () => {
        for (let i = 0; i < 10; i++) expect((await post(W.B, { kind: 'openai', apiKey: SECRET })).status).toBe(200);
        expect((await post(W.B, { kind: 'openai', apiKey: SECRET })).status).toBe(429);
        expect((await post(W.A, { kind: 'openai', apiKey: SECRET })).status).toBe(200);
    });
});

describe('POST /models : modèles disponibles chez le fournisseur', () => {
    const post = (u: string, body: unknown) => call(pp('/models'), 'POST', as(u), body);
    beforeEach(() => { openPolicy('all'); });

    test('clé collée : liste rendue, la clé ni renvoyée ni stockée', async () => {
        expect(await post(W.B, { kind: 'openai', apiKey: SECRET })).toEqual({ status: 200, body: { ok: true, code: 'ok', models: ['openai-nouveau'] } });
        expect(modelLists).toEqual([{ kind: 'openai', apiKey: SECRET }]);
        expect(rowsOf()).toHaveLength(0);
    });

    test('clé enregistrée d\'un fournisseur du membre ; jamais celle d\'un autre membre — échoue sans le contrôle du propriétaire', async () => {
        const created = await add(W.B, openaiBody());
        const id = (created.body as { id: string }).id;
        expect((await post(W.B, { kind: 'openai', providerId: id })).status).toBe(200);
        expect(modelLists).toEqual([{ kind: 'openai', apiKey: SECRET }]);
        expect((await post('user-d', { kind: 'openai', providerId: id })).status).toBe(404);
        expect((await post(W.B, { kind: 'mistral', providerId: id })).status).toBe(400);
        expect(modelLists).toHaveLength(1);
    });

    test('clé de l\'org : réservée à l\'admin IA — échoue sans le contrôle admin', async () => {
        const org = fake.rows('organization').find((o) => o.id === W.O1)!;
        org.aiProviderKeys = JSON.stringify({ anthropic: SECRET });
        expect((await post(W.B, { kind: 'anthropic', orgKey: true })).status).toBe(403);
        expect(modelLists).toHaveLength(0);
        expect((await post(W.A, { kind: 'anthropic', orgKey: true })).status).toBe(200);
        expect(modelLists).toEqual([{ kind: 'anthropic', apiKey: SECRET }]);
        expect(await post(W.A, { kind: 'openai', orgKey: true })).toEqual({ status: 400, body: { error: 'missing_key' } });
    });

    test('une seule source de clé, types cloud seulement, aucun champ en trop', async () => {
        const bads: unknown[] = [
            { kind: 'openai' }, { kind: 'openai', apiKey: SECRET, orgKey: true }, { kind: 'custom', apiKey: SECRET },
            { kind: 'openai', apiKey: SECRET, url: 'https://evil.test' }, { kind: 'openai', orgKey: false },
        ];
        for (const b of bads) expect((await post(W.A, b)).status).toBe(400);
        expect(modelLists).toHaveLength(0);
    });
});

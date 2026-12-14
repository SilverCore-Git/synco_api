import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { WEB_ACCESS_WARNING_VERSION } from '@/services/aiRuntime/featurePolicyContract.js';
import { declareWebProvider, resetDeclaredWebProviders } from '@/services/aiRuntime/webAccessService.js';
import type { ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { apiWebToolsFor } from '@/services/ai/web/apiWebTools.js';
import { WebQuota } from '@/services/ai/web/webQuota.js';
import type { WebSearchService } from '@/services/ai/web/webSearchConfig.js';
import { buildVersionedManifest } from '@/services/ai/toolManifest.js';
import { toolRegistry } from '@/services/ai/toolRegistry.js';
import { findTools } from '@/services/ai/toolSearch.js';
import { toolsForTurn } from '@/services/ai/aiTurnRunner.js';
import { createAiWebRouter } from './aiWeb.js';
import { createAiFeaturePoliciesRouter } from './aiFeaturePolicies.js';

// Recherche web par l'API, sans runtime : politique `web_access` (fermée par défaut, ouverte par l'admin, activée par
// chacun), runtime actif prioritaire (`409 web_via_runtime`), service absent, corps strict, quotas, et outils web
// offerts au modèle hors runtime seulement à qui y a droit. Sans base (FakeDb), sans réseau.

let fake: FakeDb;
let deps: ConversationDeps;
let users: TestServer;
let service: WebSearchService | null;
let searches: unknown[];
let searchedWith: WebSearchService[];
let quota: WebQuota;

const as = (u: string) => ({ 'x-test-user': u });
const web = (p: string, org = W.O1) => `${users.url}/api/orgs/${org}/ai/web${p}`;
const pol = (p: string) => `${users.url}/api/orgs/${W.O1}/ai/feature-policies${p}`;
const SVC: WebSearchService = { provider: 'brave', baseUrl: 'https://api.search.brave.com', key: 'k', allowPrivate: false, fetchEnabled: true };

/** O1 sans runtime actif : la recherche passe par l'API. */
const dropRuntime = () => {
    for (const r of fake.rows('aiRuntime')) if (r.activeOrgId === W.O1) r.status = 'revoked';
};

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    resetDeclaredWebProviders();
    service = SVC;
    searches = [];
    searchedWith = [];
    quota = new WebQuota({ searchPerUser: 2, fetchPerUser: 5, searchPerOrg: 100, fetchPerOrg: 100 });
    const t = makeTestDeps(fake, { realFeaturePolicy: true });
    deps = t.deps;
    users = await startUserApp([
        ['/api/orgs/:orgId/ai/feature-policies', createAiFeaturePoliciesRouter(t.deps)],
        ['/api/orgs/:orgId/ai/web', createAiWebRouter({
            conversationDeps: t.deps,
            checkAiModule: async () => null,
            service: async () => service,
            quota,
            canConfigureAi: async (userId) => userId === W.A,
            search: async (s, body) => {
                searchedWith.push(s);
                searches.push(body);
                return [{ title: 'T', url: 'https://t.example', snippet: 'S' }];
            },
            fetchDeps: {
                synco: ['api.synco.one'],
                resolver: async () => '93.184.216.34',
                transport: async () => ({ status: 200, contentType: 'text/html; charset=iso-8859-1', body: Buffer.from('<p>caf\xe9</p>', 'latin1') }),
            },
        })],
    ]);
});
afterEach(async () => {
    await users?.close();
});

async function openAndOptIn(user: string = W.A) {
    expect((await call(pol('/web_access'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
    expect((await call(pol('/me/web_access/opt-in'), 'PUT', as(user), { warningVersion: WEB_ACCESS_WARNING_VERSION })).status).toBe(200);
}

describe('POST /ai/web/search', () => {
    test('fermé par défaut : 403 feature_not_allowed, rien ne part', async () => {
        dropRuntime();
        expect(await call(web('/search'), 'POST', as(W.A), { query: 'météo' })).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        expect(searches).toEqual([]);
    });

    test('ouvert par l\'admin mais pas activé par le membre : 403', async () => {
        dropRuntime();
        expect((await call(pol('/web_access'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        expect((await call(web('/search'), 'POST', as(W.A), { query: 'météo' })).status).toBe(403);
    });

    test('ouvert et activé : résultats ; lang ramenée en minuscules', async () => {
        dropRuntime();
        await openAndOptIn();
        expect(await call(web('/search'), 'POST', as(W.A), { query: 'météo', lang: 'FR' }))
            .toEqual({ status: 200, body: { results: [{ title: 'T', url: 'https://t.example', snippet: 'S' }] } });
        expect(searches).toEqual([{ query: 'météo', lang: 'fr' }]);
    });

    test('runtime actif : 409 web_via_runtime, même ouvert et activé', async () => {
        await openAndOptIn();
        expect(await call(web('/search'), 'POST', as(W.A), { query: 'météo' })).toEqual({ status: 409, body: { error: 'web_via_runtime' } });
        expect(searches).toEqual([]);
    });

    test('aucun service configuré sur l\'API : 503 web_unavailable', async () => {
        dropRuntime();
        await openAndOptIn();
        service = null;
        expect(await call(web('/search'), 'POST', as(W.A), { query: 'météo' })).toEqual({ status: 503, body: { error: 'web_unavailable' } });
    });

    test('corps strict', async () => {
        dropRuntime();
        await openAndOptIn();
        for (const b of [{}, { query: 'a' }, { query: 'x'.repeat(201) }, { query: 'ok\u0000' }, { query: 'ok', extra: 1 }, { query: 'ok', count: 11 }, { query: 'ok', lang: 'fra' }, { query: 'ok', freshness: 'hour' }]) {
            expect((await call(web('/search'), 'POST', as(W.A), b)).status).toBe(400);
        }
        expect(searches).toEqual([]);
    });

    test('quota par membre : 429 web_quota', async () => {
        dropRuntime();
        await openAndOptIn();
        expect((await call(web('/search'), 'POST', as(W.A), { query: 'q1' })).status).toBe(200);
        expect((await call(web('/search'), 'POST', as(W.A), { query: 'q2' })).status).toBe(200);
        expect(await call(web('/search'), 'POST', as(W.A), { query: 'q3' })).toEqual({ status: 429, body: { error: 'web_quota' } });
    });
});

describe('POST /ai/web/test-provider', () => {
    test('clé saisie : une recherche d\'un résultat chez le service choisi, URL fixe', async () => {
        expect(await call(web('/test-provider'), 'POST', as(W.A), { provider: 'linkup', apiKey: ' lk ' })).toEqual({ status: 200, body: { ok: true, results: 1 } });
        expect(searchedWith).toEqual([{ provider: 'linkup', baseUrl: 'https://api.linkup.so', key: 'lk', allowPrivate: false, fetchEnabled: false }]);
        expect(searches).toEqual([{ query: 'Synco', count: 1 }]);
    });

    test('sans clé saisie : celle enregistrée pour ce service', async () => {
        fake.rows('organization').find((o) => o.id === W.O1)!.webSearchKeys = JSON.stringify({ brave: 'bk' });
        expect((await call(web('/test-provider'), 'POST', as(W.A), { provider: 'brave' })).status).toBe(200);
        expect(searchedWith[0]?.key).toBe('bk');
        expect(await call(web('/test-provider'), 'POST', as(W.A), { provider: 'mojeek' })).toEqual({ status: 400, body: { error: 'web_search_key_required' } });
    });

    test('sans ORG_AI : 403, rien ne part', async () => {
        expect((await call(web('/test-provider'), 'POST', as(W.B), { provider: 'brave', apiKey: 'k' })).status).toBe(403);
        expect(searches).toEqual([]);
    });

    test('SearXNG, service inconnu ou URL fournie : 400', async () => {
        for (const b of [{ provider: 'searxng', apiKey: 'k' }, { provider: 'google', apiKey: 'k' }, { provider: 'brave', apiKey: 'k', baseUrl: 'https://evil.example' }, { provider: 'brave', apiKey: 'a\nb' }]) {
            expect((await call(web('/test-provider'), 'POST', as(W.A), b)).status).toBe(400);
        }
        expect(searches).toEqual([]);
    });
});

describe('GET /ai/web/guard-names', () => {
    test('noms des membres pour la garde, seulement avec l\'accès web', async () => {
        dropRuntime();
        expect((await call(web('/guard-names'), 'GET', as(W.A))).status).toBe(403);
        for (const u of fake.rows('user')) u.name = `Nom ${u.id}`;
        await openAndOptIn();
        const r = await call(web('/guard-names'), 'GET', as(W.A));
        expect(r.status).toBe(200);
        expect((r.body as { names: string[] }).names).toContain(`Nom ${W.A}`);
    });
});

describe('POST /ai/web/fetch', () => {
    test('page décodée selon son jeu de caractères, rendue en JSON', async () => {
        dropRuntime();
        await openAndOptIn();
        expect(await call(web('/fetch'), 'POST', as(W.A), { url: 'https://a.example/x' }))
            .toEqual({ status: 200, body: { finalUrl: 'https://a.example/x', contentType: 'text/html; charset=iso-8859-1', body: '<p>café</p>' } });
    });
    test('hôte de Synco refusé : 403 web_url_refused', async () => {
        dropRuntime();
        await openAndOptIn();
        expect(await call(web('/fetch'), 'POST', as(W.A), { url: 'https://api.synco.one/api/orgs' })).toEqual({ status: 403, body: { error: 'web_url_refused' } });
    });
    test('lecture coupée par WEB_FETCH_ENABLED=false : 503', async () => {
        dropRuntime();
        await openAndOptIn();
        service = { ...SVC, fetchEnabled: false };
        expect((await call(web('/fetch'), 'POST', as(W.A), { url: 'https://a.example/x' })).status).toBe(503);
    });
});

describe('outils web offerts hors runtime', () => {
    test('apiWebToolsFor : rien sans droit, rien avec un runtime actif, search+fetch sinon', async () => {
        // Le service lu par apiWebToolsFor est celui de l'environnement : injecté pour ce test.
        const { setApiWebSearchServiceForTests } = await import('@/services/ai/web/webSearchConfig.js');
        setApiWebSearchServiceForTests(SVC);
        try {
            expect(await apiWebToolsFor(W.O1, W.A, deps)).toEqual([]);
            await openAndOptIn();
            declareWebProvider(W.R1, 'staan');
            expect(await apiWebToolsFor(W.O1, W.A, deps)).toEqual([]);
            dropRuntime();
            expect(await apiWebToolsFor(W.O1, W.A, deps)).toEqual(['web_search', 'web_fetch']);
            setApiWebSearchServiceForTests({ ...SVC, fetchEnabled: false });
            expect(await apiWebToolsFor(W.O1, W.A, deps)).toEqual(['web_search']);
        } finally {
            setApiWebSearchServiceForTests(undefined);
        }
    });

    test('manifeste, find_tools et boucle du mode navigateur : outils web seulement s\'ils sont accordés', () => {
        const names = (webTools?: string[]) => buildVersionedManifest(toolRegistry, { webTools }).tools.map((t) => t.name);
        expect(names()).not.toContain('web_search');
        expect(names(['web_search'])).toContain('web_search');
        expect(names(['web_search'])).not.toContain('web_fetch');
        expect(buildVersionedManifest(toolRegistry).version).not.toBe(buildVersionedManifest(toolRegistry, { webTools: ['web_search'] }).version);
        expect(names(['web_search', 'web_fetch'])).not.toContain('spawn_subagent');

        const found = (webTools?: string[]) => findTools({ query: 'internet recherche', domain: 'web' }, undefined, { webTools }).tools.map((t) => t.name);
        expect(found()).not.toContain('web_search');
        expect(found(['web_search', 'web_fetch'])).toContain('web_search');

        // Mode navigateur : catalogue plus grand que le plafond, un outil non `core` est chargé par `find_tools` ; un
        // outil web déjà appelé dans la conversation n'est offert que s'il est accordé.
        expect(toolsForTurn.catalogSize(false, ['web_search', 'web_fetch']) - toolsForTurn.catalogSize(false)).toBe(2);
        const called = [{ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'web_search', arguments: '{}' }] }] as never;
        expect(toolsForTurn(false, called).map((t) => t.name)).not.toContain('web_search');
        expect(toolsForTurn(false, called, ['web_search']).map((t) => t.name)).toContain('web_search');
    });
});

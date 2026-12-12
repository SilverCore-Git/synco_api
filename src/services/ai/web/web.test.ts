import { describe, expect, test } from 'bun:test';
import { URL } from 'url';
import { readWebSearchConfig, searchBaseAllowed, privateName } from './webSearchConfig.js';
import { normalizeResults, providerRequest, yyyymmddDaysBefore, SEARCH_RESULTS_MAX_BYTES, ProviderResponseError } from './searchProviders.js';
import { checkUrl, syncoHosts, webFetch, WebFetchError, type Hop, type Transport } from './webFetch.js';
import { WebQuota } from './webQuota.js';
import { webSearch, WebSearchError, type HttpGet } from './webSearch.js';

// Recherche web par l'API : configuration, adaptateurs (mêmes règles que le proxy du superviseur), lecture de pages
// (SSRF, redirections, types, tailles), quotas. Aucun appel réseau : résolution et transport injectés.

const svc = (provider: 'staan' | 'mojeek' | 'searxng' | 'brave' | 'linkup', key: string | null = 'k') =>
    ({ provider, baseUrl: 'https://search.example.com', key, allowPrivate: false, fetchEnabled: true });

describe('configuration WEB_SEARCH_*', () => {
    test('absente : aucun service', () => {
        expect(readWebSearchConfig({})).toEqual({ ok: true, service: null });
    });
    test('valide', () => {
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'brave', WEB_SEARCH_BASE_URL: 'https://api.search.brave.com/', WEB_SEARCH_API_KEY: 'x' }))
            .toEqual({ ok: true, service: { provider: 'brave', baseUrl: 'https://api.search.brave.com', key: 'x', allowPrivate: false, fetchEnabled: true } });
    });
    test('refus : service inconnu, clé manquante, URL non https, hôte privé, port, requête, private hors searxng', () => {
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'google' }).ok).toBe(false);
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'staan', WEB_SEARCH_BASE_URL: 'https://api.staan.ai' }).ok).toBe(false);
        for (const u of ['http://api.staan.ai', 'https://localhost', 'https://10.0.0.1', 'https://api.staan.ai:8443', 'https://api.staan.ai/?a=1', 'https://u:p@api.staan.ai', 'https://search.internal']) { // check-secrets:allow (hôtes privés : cas de refus testés)
            expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'staan', WEB_SEARCH_BASE_URL: u, WEB_SEARCH_API_KEY: 'k' }).ok).toBe(false);
        }
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'brave', WEB_SEARCH_BASE_URL: 'https://a.b.c', WEB_SEARCH_API_KEY: 'k', WEB_SEARCH_ALLOW_PRIVATE_HOST: 'true' }).ok).toBe(false);
    });
    test('searxng : sans clé, instance privée seulement avec WEB_SEARCH_ALLOW_PRIVATE_HOST', () => {
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'searxng', WEB_SEARCH_BASE_URL: 'https://searx.example.org' }).ok).toBe(true);
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'searxng', WEB_SEARCH_BASE_URL: 'http://searx.lan:8080' }).ok).toBe(false); // check-secrets:allow (hôtes privés : cas de refus testés)
        expect(readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'searxng', WEB_SEARCH_BASE_URL: 'http://searx.lan:8080', WEB_SEARCH_ALLOW_PRIVATE_HOST: 'true' }).ok).toBe(true); // check-secrets:allow (hôtes privés : cas de refus testés)
    });
    test('WEB_FETCH_ENABLED=false retire la lecture seule', () => {
        const r = readWebSearchConfig({ WEB_SEARCH_PROVIDER: 'searxng', WEB_SEARCH_BASE_URL: 'https://searx.example.org', WEB_FETCH_ENABLED: 'false' });
        expect(r.ok && r.service?.fetchEnabled).toBe(false);
    });
    test('noms privés', () => {
        for (const h of ['localhost', 'foo', 'a.local', 'x.internal', 'b.lan', 'c.home.arpa', 'd.localdomain']) expect(privateName(h)).toBe(true); // check-secrets:allow (hôtes privés : cas de refus testés)
        expect(privateName('example.com')).toBe(false);
        expect(searchBaseAllowed('staan', 'https://[::1]', false)).toBe(false);
    });
});

describe('adaptateurs (provider_request du superviseur)', () => {
    const now = new Date('2026-12-12T10:00:00Z');
    test('staan : marché fr-fr, clé en Bearer, pas de fraîcheur', () => {
        const r = providerRequest(svc('staan'), { query: 'météo lyon', lang: 'fr', freshness: 'day' }, now);
        const u = new URL(r.url);
        expect(u.pathname).toBe('/search/web');
        expect(Object.fromEntries(u.searchParams)).toEqual({ q: 'météo lyon', market: 'fr-fr' });
        expect(r.headers.authorization).toBe('Bearer k');
    });
    test('mojeek : json, t, lb, since AAAAMMJJ, clé en paramètre', () => {
        const u = new URL(providerRequest(svc('mojeek'), { query: 'q1', lang: 'fr', freshness: 'week', count: 3 }, now).url);
        expect(Object.fromEntries(u.searchParams)).toEqual({ q: 'q1', fmt: 'json', t: '3', lb: 'FR', since: '20261205', api_key: 'k' });
    });
    test('searxng : sans clé', () => {
        const r = providerRequest(svc('searxng', null), { query: 'q1', lang: 'de', freshness: 'month' }, now);
        expect(Object.fromEntries(new URL(r.url).searchParams)).toEqual({ q: 'q1', format: 'json', language: 'de', time_range: 'month' });
        expect(r.headers.authorization).toBeUndefined();
    });
    test('brave : en-tête X-Subscription-Token, fraîcheur codée', () => {
        const r = providerRequest(svc('brave'), { query: 'q1', freshness: 'year' }, now);
        expect(new URL(r.url).pathname).toBe('/res/v1/web/search');
        expect(new URL(r.url).searchParams.get('freshness')).toBe('py');
        expect(r.headers['x-subscription-token']).toBe('k');
    });
    test('linkup : POST /v1/search en JSON, clé en Bearer, fraîcheur en fromDate, pas de langue', () => {
        const r = providerRequest({ ...svc('linkup'), baseUrl: 'https://api.linkup.so' }, { query: 'météo', lang: 'fr', freshness: 'week', count: 5 }, now);
        expect(r.method).toBe('POST');
        expect(r.url).toBe('https://api.linkup.so/v1/search');
        expect(r.headers.authorization).toBe('Bearer k');
        expect(JSON.parse(r.body!)).toEqual({ q: 'météo', depth: 'fast', outputType: 'searchResults', maxResults: 5, fromDate: '2026-12-05' });
    });
    test('date civile', () => {
        expect(yyyymmddDaysBefore(new Date('2026-03-01T00:00:00Z'), 1)).toBe('20260228');
    });
});

describe('normalisation des résultats', () => {
    test('brave : titre, url, extrait, âge ; URL non http écartée ; contrôles retirés', () => {
        const v = { web: { results: [
            { title: 'A\u0007b', url: 'https://a.example/x', description: 'desc', age: '2 days' },
            { title: 'mal', url: 'javascript:alert(1)', description: 'x' },
            { title: 'B', url: 'http://b.example', description: 'd2' },
        ] } };
        expect(normalizeResults('brave', v, 10)).toEqual([
            { title: 'Ab', url: 'https://a.example/x', snippet: 'desc', age: '2 days' },
            { title: 'B', url: 'http://b.example', snippet: 'd2' },
        ]);
    });
    test('linkup : texte seulement, name → title, content → snippet, publishedAt → age', () => {
        const v = { results: [
            { type: 'image', name: 'img', url: 'https://i.example/a.png' },
            { type: 'text', name: 'Titre', url: 'https://l.example/x', content: 'extrait', favicon: '', publishedAt: '2026-12-01' },
        ] };
        expect(normalizeResults('linkup', v, 10)).toEqual([{ title: 'Titre', url: 'https://l.example/x', snippet: 'extrait', age: '2026-12-01' }]);
    });
    test('mojeek : statut non OK refusé ; objet sans liste = aucun résultat ; non-objet refusé', () => {
        expect(() => normalizeResults('mojeek', { response: { status: 'ERROR' } }, 10)).toThrow(ProviderResponseError);
        expect(normalizeResults('staan', {}, 10)).toEqual([]);
        expect(() => normalizeResults('staan', [1], 10)).toThrow(ProviderResponseError);
    });
    test('count et plafond de 8 Kio', () => {
        const results = Array.from({ length: 10 }, (_, i) => ({ title: 't'.repeat(200), url: `https://x${i}.example/${'p'.repeat(1500)}`, content: 'c'.repeat(500) }));
        expect(normalizeResults('searxng', { results }, 3)).toHaveLength(3);
        const all = normalizeResults('searxng', { results }, 10);
        expect(Buffer.byteLength(JSON.stringify({ results: all }))).toBeLessThanOrEqual(SEARCH_RESULTS_MAX_BYTES);
        expect(all.length).toBeGreaterThan(0);
    });
});

describe('webSearch', () => {
    const okJson = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    test('relaie et normalise, sans suivre de redirection', async () => {
        let seen: { url: string; redirect: string } | null = null;
        const get: HttpGet = async (url, init) => {
            seen = { url, redirect: init.redirect };
            return okJson({ results: [{ title: 'T', url: 'https://t.example', content: 'S' }] });
        };
        expect(await webSearch(svc('searxng', null), { query: 'abc' }, get)).toEqual([{ title: 'T', url: 'https://t.example', snippet: 'S' }]);
        expect(seen!.redirect).toBe('error');
    });
    test('linkup : corps POST transmis', async () => {
        let init: { method: string; body?: string } | null = null;
        const get: HttpGet = async (_url, i) => {
            init = i;
            return okJson({ results: [{ type: 'text', name: 'T', url: 'https://t.example', content: 'S' }] });
        };
        expect(await webSearch(svc('linkup'), { query: 'abc' }, get)).toEqual([{ title: 'T', url: 'https://t.example', snippet: 'S' }]);
        expect(init!.method).toBe('POST');
        expect(JSON.parse(init!.body!).q).toBe('abc');
    });
    test('statut non 2xx, JSON illisible, trop gros : web_provider', async () => {
        await expect(webSearch(svc('brave'), { query: 'abc' }, async () => new Response('x', { status: 401 }))).rejects.toThrow(WebSearchError);
        await expect(webSearch(svc('brave'), { query: 'abc' }, async () => new Response('{', { status: 200 }))).rejects.toThrow(WebSearchError);
        await expect(webSearch(svc('brave'), { query: 'abc' }, async () => new Response('a'.repeat(1024 * 1024 + 1), { status: 200 }))).rejects.toThrow(WebSearchError);
    });
});

describe('webFetch : SSRF, redirections, types, tailles', () => {
    const synco = ['api.synco.one', 'synco.app'];
    const resolver = async (h: string) => (h.endsWith('.evil') ? null : '93.184.216.34');
    const page = (over: Partial<Hop> = {}): Hop => ({ status: 200, contentType: 'text/html; charset=utf-8', body: Buffer.from('<p>ok</p>'), ...over });
    const seq = (hops: Hop[], seen: string[] = []): Transport => async (url, ip) => {
        seen.push(`${url.toString()}@${ip}`);
        const h = hops.shift();
        if (!h) throw new Error('plus de saut');
        return h;
    };
    const code = async (p: Promise<unknown>) => {
        try {
            await p;
            return 'ok';
        } catch (e) {
            return e instanceof WebFetchError ? e.code : String(e);
        }
    };

    test('URL refusées sans aucune connexion', async () => {
        const seen: string[] = [];
        for (const u of ['ftp://a.example/x', 'https://a.example:8443/', 'http://a.example:8080/', 'https://u:p@a.example/', 'https://127.0.0.1/', 'https://[::1]/',
            'https://localhost/', 'https://foo/', 'https://x.internal/', 'https://api.synco.one/x', 'https://cdn.synco.app/x', 'pas une url']) { // check-secrets:allow (hôtes privés : cas de refus testés)
            expect(await code(webFetch(u, 1000, { resolver, transport: seq([page()], seen), synco }))).toBe('web_url_refused');
        }
        expect(seen).toEqual([]);
    });
    test('résolution vers une adresse privée : refus', async () => {
        expect(await code(webFetch('https://rebind.evil/', 1000, { resolver, transport: seq([page()]), synco }))).toBe('web_url_refused');
    });
    test('page lue, adresse épinglée, fragment retiré', async () => {
        const seen: string[] = [];
        const f = await webFetch('https://a.example/x?y=1#frag', 1000, { resolver, transport: seq([page()], seen), synco });
        expect(f).toEqual({ finalUrl: 'https://a.example/x?y=1', contentType: 'text/html; charset=utf-8', body: Buffer.from('<p>ok</p>') });
        expect(seen).toEqual(['https://a.example/x?y=1@93.184.216.34']);
    });
    test('redirections recontrôlées : vers un hôte Synco, vers http, au-delà de 5', async () => {
        expect(await code(webFetch('https://a.example/', 1000, { resolver, transport: seq([page({ status: 302, location: 'https://api.synco.one/' })]), synco }))).toBe('web_url_refused');
        expect(await code(webFetch('https://a.example/', 1000, { resolver, transport: seq([page({ status: 301, location: 'http://a.example/' })]), synco }))).toBe('web_url_refused');
        const loop = Array.from({ length: 6 }, (_, i) => page({ status: 307, location: `/r${i}` }));
        expect(await code(webFetch('https://a.example/', 1000, { resolver, transport: seq(loop), synco }))).toBe('web_redirect_limit');
        const f = await webFetch('https://a.example/', 1000, { resolver, transport: seq([page({ status: 302, location: '/fin' }), page()]), synco });
        expect(f.finalUrl).toBe('https://a.example/fin');
    });
    test('type, encodage, statut, taille', async () => {
        expect(await code(webFetch('https://a.example/', 1000, { resolver, transport: seq([page({ contentType: 'image/png' })]), synco }))).toBe('web_unsupported_type');
        expect(await code(webFetch('https://a.example/', 1000, { resolver, transport: seq([page({ contentEncoding: 'gzip' })]), synco }))).toBe('web_unsupported_type');
        expect(await code(webFetch('https://a.example/', 1000, { resolver, transport: seq([page({ status: 404 })]), synco }))).toBe('web_http_status');
        expect(await code(webFetch('https://a.example/', 4, { resolver, transport: seq([page()]), synco }))).toBe('web_too_large');
    });
    test('hôtes de Synco lus dans l\'environnement', () => {
        expect(syncoHosts({ API_PUBLIC_URL: 'https://api.synco.one', CDN_URL: 'https://cdn.synco.one', WEB_SYNCO_HOSTS: 'kg.synco.one, ', FRONTEND_URL: 'http://localhost:5173' }).sort())
            .toEqual(['api.synco.one', 'cdn.synco.one', 'kg.synco.one']);
        expect(() => checkUrl(new URL('https://x.kg.synco.one/'), ['kg.synco.one'])).toThrow(WebFetchError);
    });
});

describe('quotas', () => {
    test('par membre, puis par organisation, remis à zéro après une heure', () => {
        let t = 0;
        const q = new WebQuota({ searchPerUser: 2, fetchPerUser: 1, searchPerOrg: 3, fetchPerOrg: 5 }, () => t);
        expect([q.admit('search', 'o', 'a'), q.admit('search', 'o', 'a'), q.admit('search', 'o', 'a')]).toEqual([true, true, false]);
        expect([q.admit('search', 'o', 'b'), q.admit('search', 'o', 'c')]).toEqual([true, false]);
        expect([q.admit('fetch', 'o', 'a'), q.admit('fetch', 'o', 'a')]).toEqual([true, false]);
        t = 3_600_000;
        expect(q.admit('search', 'o', 'a')).toBe(true);
    });
});

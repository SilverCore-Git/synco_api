import { beforeEach, describe, expect, test } from 'bun:test';
import type { WebSearchService } from './webSearchConfig.js';
import type { HttpGet } from './webSearch.js';
import { accountStatus, braveQuotaFromHeaders, observeSearchResponse, readAccount, resetWebSearchAccounts } from './webSearchAccount.js';
import { ORG_WEB_BASE_URLS } from './orgWebSearch.js';

// État du compte relié chez le service de recherche : solde Linkup, usage Staan, quota Brave relevé sur les réponses,
// Mojeek non pris en charge, erreurs traduites, cache par org. Aucun appel réseau.

const now = new Date('2026-12-14T10:00:00Z');
const svc = (provider: WebSearchService['provider'], key = 'k'): WebSearchService => ({ provider, baseUrl: ORG_WEB_BASE_URLS[provider as 'linkup'], key, fetchEnabled: true });

function fakeGet(status: number, body: unknown, calls: Array<{ url: string; auth?: string }> = []): HttpGet {
    return async (url, init) => {
        calls.push({ url, auth: init.headers.authorization });
        return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    };
}

beforeEach(() => resetWebSearchAccounts());

describe('Brave : quota relevé sur les en-têtes', () => {
    test('deuxième valeur = fenêtre du mois', () => {
        const h = new Headers({ 'x-ratelimit-limit': '50, 2000', 'x-ratelimit-remaining': '49, 1812', 'x-ratelimit-reset': '1, 86400' });
        expect(braveQuotaFromHeaders(h, now)).toEqual({ kind: 'monthly_quota', limit: 2000, remaining: 1812, resetsAt: '2026-12-15T10:00:00.000Z', observedAt: now.toISOString() });
    });

    test('limite mensuelle 0 : facturation à l\'usage ; sans en-tête : rien', () => {
        expect(braveQuotaFromHeaders(new Headers({ 'x-ratelimit-limit': '50, 0', 'x-ratelimit-remaining': '49, 0' }), now)).toEqual({ kind: 'pay_as_you_go', observedAt: now.toISOString() });
        expect(braveQuotaFromHeaders(new Headers(), now)).toBeNull();
    });

    test('mesure gardée par org et par clé : une autre clé ne la voit pas', async () => {
        expect(await readAccount('o1', svc('brave'), now)).toMatchObject({ account: null, error: 'not_observed' });
        observeSearchResponse('o1', svc('brave'), new Headers({ 'x-ratelimit-limit': '1, 100', 'x-ratelimit-remaining': '0, 40', 'x-ratelimit-reset': '1, 60' }), now);
        expect((await readAccount('o1', svc('brave'), now)).account).toMatchObject({ kind: 'monthly_quota', limit: 100, remaining: 40 });
        expect((await readAccount('o1', svc('brave', 'autre'), now)).error).toBe('not_observed');
        expect((await readAccount('o2', svc('brave'), now)).error).toBe('not_observed');
    });
});

describe('Linkup et Staan : lecture chez le service', () => {
    test('Linkup : solde en Bearer', async () => {
        const calls: Array<{ url: string; auth?: string }> = [];
        expect((await readAccount('o1', svc('linkup', 'lk'), now, fakeGet(200, { balance: 18.42 }, calls))).account).toEqual({ kind: 'credits', balance: 18.42, currency: 'USD' });
        expect(calls).toEqual([{ url: 'https://api.linkup.so/v1/credits/balance', auth: 'Bearer lk' }]);
    });

    test('Staan : usage du mois sous /v1', async () => {
        const calls: Array<{ url: string; auth?: string }> = [];
        const r = await readAccount('o1', svc('staan'), now, fakeGet(200, { total: { web_search: 410, total: 410 } }, calls));
        expect(r.account).toEqual({ kind: 'monthly_usage', used: 410, from: '2026-12-01', to: '2026-12-14' });
        expect(calls[0]!.url).toBe('https://api.staan.ai/v1/usage?from=2026-12-01&to=2026-12-14&granularity=monthly');
    });

    test('erreurs : clé refusée, clé sans droit d\'usage (Staan), réponse illisible, réseau', async () => {
        expect((await readAccount('o1', svc('linkup'), now, fakeGet(401, {}))).error).toBe('key_rejected');
        expect((await readAccount('o1', svc('staan'), now, fakeGet(403, { error: { code: 'SCOPE_NOT_GRANTED' } }))).error).toBe('scope_not_granted');
        expect((await readAccount('o1', svc('linkup'), now, fakeGet(200, { balance: 'x' }))).error).toBe('provider_error');
        expect((await readAccount('o1', svc('linkup'), now, async () => { throw new Error('down'); })).error).toBe('unreachable');
    });

    test('Mojeek : non pris en charge, aucun appel', async () => {
        const calls: Array<{ url: string }> = [];
        expect((await readAccount('o1', svc('mojeek'), now, fakeGet(200, {}, calls))).error).toBe('unsupported');
        expect(calls).toEqual([]);
    });
});

describe('cache par org', () => {
    test('60 s sans actualisation ; « Actualiser » relit, mais pas plus d\'une fois toutes les 10 s ; nouvelle clé = relecture', async () => {
        const calls: Array<{ url: string }> = [];
        const get = fakeGet(200, { balance: 5 }, calls);
        const at = (s: number) => new Date(now.getTime() + s * 1000);
        await accountStatus('o1', svc('linkup'), false, at(0), get);
        await accountStatus('o1', svc('linkup'), false, at(30), get);
        await accountStatus('o1', svc('linkup'), true, at(5), get);
        expect(calls.length).toBe(1);
        await accountStatus('o1', svc('linkup'), true, at(15), get);
        expect(calls.length).toBe(2);
        await accountStatus('o1', svc('linkup', 'neuve'), false, at(16), get);
        expect(calls.length).toBe(3);
    });
});

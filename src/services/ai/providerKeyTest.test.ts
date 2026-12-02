import { describe, expect, test } from 'bun:test';
import { classifyKeyTestStatus, isPlausibleKey, isTestableKind, testProviderKey, TESTABLE_KINDS } from './providerKeyTest.js';

// Test de clé (PC152). Chaque garde a son test ; « échoue sans » dit quelle protection il verrouille.

const SECRET = ['sk', 'ant', 'fictif', 'ne', 'jamais', 'rendre'].join('-');

function fakeFetch(status: number, seen: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ error: { message: `votre clé ${SECRET} est invalide` } }), { status });
    }) as typeof fetch;
}

describe('testProviderKey : URL fixes', () => {
    test('une URL fixe par fournisseur, GET, redirections refusées — échoue si l\'URL dépendait du client', async () => {
        const expected: Record<string, string> = {
            anthropic: 'https://api.anthropic.com/v1/models?limit=1',
            openai: 'https://api.openai.com/v1/models',
            mistral: 'https://api.mistral.ai/v1/models',
            gemini: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
        };
        for (const kind of TESTABLE_KINDS) {
            const seen: Array<{ url: string; init: RequestInit }> = [];
            await testProviderKey(kind, SECRET, fakeFetch(200, seen));
            expect(seen).toHaveLength(1);
            expect(seen[0].url).toBe(expected[kind]);
            expect(seen[0].init.method).toBe('GET');
            expect(seen[0].init.redirect).toBe('error');
            expect(seen[0].init.body).toBeUndefined();
        }
    });

    test('Anthropic : x-api-key et anthropic-version ; Gemini : clé en en-tête, jamais dans l\'URL', async () => {
        const seen: Array<{ url: string; init: RequestInit }> = [];
        await testProviderKey('anthropic', SECRET, fakeFetch(200, seen));
        await testProviderKey('gemini', SECRET, fakeFetch(200, seen));
        const h0 = seen[0].init.headers as Record<string, string>;
        expect(h0['x-api-key']).toBe(SECRET);
        expect(h0['anthropic-version']).toBe('2023-06-01');
        expect((seen[1].init.headers as Record<string, string>)['x-goog-api-key']).toBe(SECRET);
        expect(seen[1].url).not.toContain(SECRET);
    });

    test('seuls les quatre types cloud sont testables (jamais custom ni gateway, dont l\'adresse est au membre)', () => {
        expect([...TESTABLE_KINDS].sort()).toEqual(['anthropic', 'gemini', 'mistral', 'openai']);
        for (const k of ['custom', 'gateway', 'local', 'http://exemple.test', '']) expect(isTestableKind(k)).toBe(false);
    });
});

describe('testProviderKey : résultat', () => {
    test('codes selon le statut', async () => {
        const run = async (kind: 'openai' | 'gemini', status: number) => (await testProviderKey(kind, SECRET, fakeFetch(status)));
        expect(await run('openai', 200)).toEqual({ ok: true, code: 'ok' });
        expect(await run('openai', 401)).toEqual({ ok: false, code: 'invalid_key' });
        expect(await run('openai', 403)).toEqual({ ok: false, code: 'invalid_key' });
        expect(await run('gemini', 400)).toEqual({ ok: false, code: 'invalid_key' });
        expect(classifyKeyTestStatus('openai', 400)).toBe('provider_error');
        expect(await run('openai', 429)).toEqual({ ok: false, code: 'rate_limited' });
        expect(await run('openai', 503)).toEqual({ ok: false, code: 'provider_error' });
    });

    test('coupure réseau → unreachable ; la clé ne figure jamais dans le résultat — échoue si le corps ou l\'erreur était renvoyé', async () => {
        const boom = (async () => { throw new Error(`échec avec ${SECRET}`); }) as unknown as typeof fetch;
        const r = await testProviderKey('anthropic', SECRET, boom);
        expect(r).toEqual({ ok: false, code: 'unreachable' });
        for (const status of [200, 401, 500]) {
            expect(JSON.stringify(await testProviderKey('anthropic', SECRET, fakeFetch(status)))).not.toContain(SECRET);
        }
    });
});

describe('isPlausibleKey', () => {
    test('refuse espaces, sauts de ligne (injection d\'en-tête), trop court ou trop long', () => {
        expect(isPlausibleKey(SECRET)).toBe(true);
        for (const bad of ['court', `${SECRET} x`, `${SECRET}\r\nx-evil: 1`, `${SECRET}\n`, 'é'.repeat(20), 'a'.repeat(4097), 42, null]) {
            expect(isPlausibleKey(bad)).toBe(false);
        }
    });
});

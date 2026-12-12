import { describe, expect, test } from 'bun:test';
import { cleanModelList, listProviderModels } from './providerModels.js';

const SECRET = ['sk', 'fictif', 'ne', 'jamais', 'rendre'].join('-');

function fakeFetch(status: number, body: unknown, seen: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
    return (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
}

describe('listProviderModels', () => {
    test('URL fixe, GET, redirections refusées', async () => {
        const seen: Array<{ url: string; init: RequestInit }> = [];
        await listProviderModels('anthropic', SECRET, fakeFetch(200, { data: [] }, seen));
        await listProviderModels('gemini', SECRET, fakeFetch(200, { models: [] }, seen));
        expect(seen[0].url).toBe('https://api.anthropic.com/v1/models?limit=1000');
        expect(seen[1].url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
        for (const s of seen) { expect(s.init.method).toBe('GET'); expect(s.init.redirect).toBe('error'); expect(s.url).not.toContain(SECRET); }
    });

    test('OpenAI : modèles de discussion, plus récents d\'abord', async () => {
        const r = await listProviderModels('openai', SECRET, fakeFetch(200, { data: [
            { id: 'gpt-4o', created: 100 }, { id: 'gpt-5', created: 300 }, { id: 'text-embedding-3-large', created: 400 },
            { id: 'whisper-1', created: 50 }, { id: 'o3', created: 200 },
        ] }));
        expect(r).toEqual({ ok: true, code: 'ok', models: ['gpt-5', 'o3', 'gpt-4o'] });
    });

    test('Gemini : préfixe models/ retiré, generateContent seulement', async () => {
        const r = await listProviderModels('gemini', SECRET, fakeFetch(200, { models: [
            { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        ] }));
        expect(r.models).toEqual(['gemini-2.5-pro']);
    });

    test('Mistral : completion_chat requis', async () => {
        const r = await listProviderModels('mistral', SECRET, fakeFetch(200, { data: [
            { id: 'mistral-large-latest', created: 1, capabilities: { completion_chat: true } },
            { id: 'mistral-embed', created: 2, capabilities: { completion_chat: false } },
        ] }));
        expect(r.models).toEqual(['mistral-large-latest']);
    });

    test('erreur : corps jamais lu, aucun modèle', async () => {
        expect(await listProviderModels('openai', SECRET, fakeFetch(401, { error: SECRET }))).toEqual({ ok: false, code: 'invalid_key', models: [] });
        const boom = (async () => { throw new Error('x'); }) as unknown as typeof fetch;
        expect(await listProviderModels('openai', SECRET, boom)).toEqual({ ok: false, code: 'unreachable', models: [] });
    });

    test('identifiants filtrés : ni espaces ni texte libre', () => {
        expect(cleanModelList([{ id: 'ok-1', created: 0 }, { id: 'pas bon', created: 0 }, { id: '<script>', created: 0 }, { id: 'ok-1', created: 5 }])).toEqual(['ok-1']);
    });
});

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
    lastRateLimits, monthOf, observeProviderResponse, parseDuration, parseRateLimits, providerAccountStatus, recordProviderUsage,
    resetProviderObservations, type UsageDb,
} from './providerAccount.js';
import { createAiProviderAccountRouter } from '@/routes/aiProviderAccount.js';
import { call, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';

// Compte des fournisseurs IA de l'org : limites lues dans les en-têtes (OpenAI, Anthropic, Mistral ; rien chez Gemini),
// mesure rattachée à la clé, compteur mensuel des jetons, route réservée à ORG_AI. Aucun appel réseau.

const now = new Date('2026-12-15T10:00:00Z');

/** Base en mémoire : `upsert` avec `increment`, `findMany` filtré par org, fournisseur et mois. */
function memDb(): UsageDb & { rows: any[] } {
    const rows: any[] = [];
    return {
        rows,
        aiProviderUsage: {
            async upsert({ where, create, update }: any) {
                const w = where.organizationId_provider_month;
                const r = rows.find((x) => x.organizationId === w.organizationId && x.provider === w.provider && x.month === w.month);
                if (!r) return rows.push({ ...create }), create;
                for (const [k, v] of Object.entries(update)) r[k] += (v as { increment: number }).increment;
                return r;
            },
            async findMany({ where }: any) {
                return rows.filter((x) => x.organizationId === where.organizationId && x.provider === where.provider && where.month.in.includes(x.month));
            },
        },
    };
}

beforeEach(() => resetProviderObservations());

describe('limites lues dans les en-têtes', () => {
    test('durées d\'OpenAI', () => {
        expect(parseDuration('1s')).toBe(1000);
        expect(parseDuration('6m0s')).toBe(360_000);
        expect(parseDuration('20ms')).toBe(20);
        expect(parseDuration('1h2m3.5s')).toBe(3_723_500);
        expect(parseDuration('12')).toBe(12_000);
        expect(parseDuration('bientôt')).toBeNull();
    });

    test('OpenAI : requêtes et jetons par minute, remise à zéro', () => {
        const h = new Headers({
            'x-ratelimit-limit-requests': '5000', 'x-ratelimit-remaining-requests': '4999', 'x-ratelimit-reset-requests': '12ms',
            'x-ratelimit-limit-tokens': '800000', 'x-ratelimit-remaining-tokens': '799500', 'x-ratelimit-reset-tokens': '1s',
        });
        expect(parseRateLimits('openai', h, now)).toEqual({
            observedAt: now.toISOString(),
            limits: [
                { unit: 'requests', window: 'minute', limit: 5000, remaining: 4999, resetsAt: '2026-12-15T10:00:00.012Z' },
                { unit: 'tokens', window: 'minute', limit: 800000, remaining: 799500, resetsAt: '2026-12-15T10:00:01.000Z' },
            ],
        });
    });

    test('Anthropic : reset en RFC 3339', () => {
        const h = new Headers({
            'anthropic-ratelimit-requests-limit': '50', 'anthropic-ratelimit-requests-remaining': '49', 'anthropic-ratelimit-requests-reset': '2026-12-15T10:01:00Z',
            'anthropic-ratelimit-input-tokens-limit': '30000', 'anthropic-ratelimit-input-tokens-remaining': '29000',
        });
        expect(parseRateLimits('anthropic', h, now)?.limits).toEqual([
            { unit: 'requests', window: 'minute', limit: 50, remaining: 49, resetsAt: '2026-12-15T10:01:00.000Z' },
            { unit: 'input_tokens', window: 'minute', limit: 30000, remaining: 29000 },
        ]);
    });

    test('Mistral : fenêtre dans le nom ; limite 0 (modèle hors offre) ignorée', () => {
        const h = new Headers({
            'x-ratelimit-limit-req-minute': '750', 'x-ratelimit-remaining-req-minute': '749',
            'x-ratelimit-limit-tokens-month': '1000000000', 'x-ratelimit-remaining-tokens-month': '999000000',
            'x-ratelimit-limit-tokens-minute': '0', 'x-ratelimit-remaining-tokens-minute': '0',
        });
        expect(parseRateLimits('mistral', h, now)?.limits).toEqual([
            { unit: 'requests', window: 'minute', limit: 750, remaining: 749 },
            { unit: 'tokens', window: 'month', limit: 1000000000, remaining: 999000000 },
        ]);
    });

    test('Gemini, ou aucun en-tête : rien', () => {
        expect(parseRateLimits('gemini', new Headers({ 'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': '9' }), now)).toBeNull();
        expect(parseRateLimits('openai', new Headers(), now)).toBeNull();
    });

    test('mesure par org et par fournisseur, rattachée à la clé', () => {
        observeProviderResponse('o1', 'openai', 'sk-a', new Headers({ 'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': '3' }), now);
        expect(lastRateLimits('o1', 'openai', 'sk-a')?.limits[0]?.remaining).toBe(3);
        expect(lastRateLimits('o1', 'openai', 'sk-b')).toBeNull();
        expect(lastRateLimits('o2', 'openai', 'sk-a')).toBeNull();
        expect(lastRateLimits('o1', 'mistral', 'sk-a')).toBeNull();
    });
});

describe('compteur mensuel', () => {
    test('appels et jetons cumulés par mois ; mois précédent à part ; zéros sans ligne', async () => {
        const db = memDb();
        await recordProviderUsage(db, 'o1', 'openai', { promptTokens: 1000, completionTokens: 200, totalTokens: 1200, reasoningTokens: 50 }, now);
        await recordProviderUsage(db, 'o1', 'openai', { promptTokens: 500, completionTokens: 100, totalTokens: 600 }, now);
        await recordProviderUsage(db, 'o1', 'openai', null, now);
        await recordProviderUsage(db, 'o1', 'openai', { promptTokens: 7, completionTokens: 3, totalTokens: 10 }, new Date('2026-11-30T23:00:00Z'));
        await recordProviderUsage(db, 'o2', 'openai', { promptTokens: 9, completionTokens: 9, totalTokens: 18 }, now);
        const st = await providerAccountStatus(db, 'o1', 'openai', 'sk-a', now);
        expect(st.usage).toEqual([
            { month: '2026-12', requests: 3, inputTokens: 1500, outputTokens: 300, reasoningTokens: 50 },
            { month: '2026-11', requests: 1, inputTokens: 7, outputTokens: 3, reasoningTokens: 0 },
        ]);
        expect((await providerAccountStatus(db, 'o1', 'mistral', 'k', now)).usage[0]).toEqual({ month: '2026-12', requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0 });
    });

    test('mois civils UTC', () => {
        expect(monthOf(new Date('2026-01-10T00:00:00Z'), -1)).toBe('2025-12');
    });

    test('base en erreur : jamais bloquant', async () => {
        const broken = { aiProviderUsage: { upsert: async () => { throw new Error('down'); }, findMany: async () => [] } } as UsageDb;
        await expect(recordProviderUsage(broken, 'o1', 'openai', null, now)).resolves.toBeUndefined();
    });

    test('Gemini : limites non prises en charge', async () => {
        expect(await providerAccountStatus(memDb(), 'o1', 'gemini', 'k', now)).toMatchObject({ rateLimits: null, rateLimitsUnsupported: true });
    });
});

describe('GET /ai/provider-account', () => {
    let server: TestServer;
    const db = memDb();
    beforeEach(async () => {
        observeProviderResponse('o1', 'openai', 'sk-org', new Headers({ 'x-ratelimit-limit-requests': '10', 'x-ratelimit-remaining-requests': '4' }), now);
        await recordProviderUsage(db, 'o1', 'openai', { promptTokens: 10, completionTokens: 5, totalTokens: 15 }, now);
        server = await startUserApp([['/api/orgs/:orgId/ai/provider-account', createAiProviderAccountRouter({
            db,
            canConfigureAi: async (u) => u === 'admin',
            orgKey: async () => 'sk-org',
            now: () => now,
        })]]);
    });
    afterEach(async () => {
        await server.close();
        db.rows.length = 0;
    });
    const url = (q: string) => `${server.url}/api/orgs/o1/ai/provider-account${q}`;

    test('ORG_AI : consommation et limites, jamais la clé', async () => {
        const r = await call(url('?provider=openai'), 'GET', { 'x-test-user': 'admin' });
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ provider: 'openai', usage: [{ month: '2026-12', requests: 1, inputTokens: 10, outputTokens: 5 }, { month: '2026-11', requests: 0 }], rateLimits: { limits: [{ unit: 'requests', remaining: 4 }] } });
        expect(JSON.stringify(r.body)).not.toContain('sk-org');
    });

    test('refus : sans ORG_AI (403), fournisseur inconnu ou navigateur (400)', async () => {
        expect((await call(url('?provider=openai'), 'GET', { 'x-test-user': 'membre' })).status).toBe(403);
        for (const p of ['local', 'gateway', 'custom', '']) expect((await call(url(`?provider=${p}`), 'GET', { 'x-test-user': 'admin' })).status).toBe(400);
    });
});

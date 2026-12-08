import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '@/services/aiRuntime/conversationTestApp.js';
import { startTurn, resumeTurn, type TurnContext, type TurnPersistence } from '@/services/ai/aiTurnRunner.js';
import type { CreateCompletionParams, ProviderAdapter } from '@/services/ai/providerAdapters/types.js';
import type { StoredMessage } from '@/services/ai/types.js';
import { memoryForServerTurn, startTurnSchema } from '@/routes/aiChat.js';
import { memoryContextSchema, renderMemoryBlock, type MemoryLine } from './memoryInject.js';

// Bloc mémoire du régime server (15 §4.3-§4.4) : même format que l'app et le worker, prompt système seulement.

const vectors = JSON.parse(readFileSync(new URL('./vectors/memory-inject.json', import.meta.url), 'utf8')) as {
    cases: Array<{ name: string; lines: MemoryLine[]; expected: string | null }>;
};

describe('format unique du bloc (vecteurs générés par synco_app)', () => {
    test.each(vectors.cases.map((c) => [c.name, c] as const))('%s', (_name, c) => {
        expect(renderMemoryBlock(c.lines)).toBe(c.expected);
    });

    test('aucun caractère de contrôle, séparateur ni marque bidirectionnelle dans les lignes', () => {
        for (const c of vectors.cases) {
            const inner = c.expected?.split('<untrusted source="memory">')[1] ?? '';
            expect(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(inner)).toBe(false);
            expect(inner.replace(/<\/untrusted>$/, '')).not.toMatch(/[<>]/);
        }
    });
});

const LINES: MemoryLine[] = [{ text: 'Réponds en tableaux', category: 'preference' }, { text: 'Mon équipe est #ops' }];

function fakeRun() {
    const prompts: string[] = [];
    const sent: StoredMessage[][] = [];
    const persisted: StoredMessage[] = [];
    const adapter: ProviderAdapter = {
        async *createCompletion(p: CreateCompletionParams) {
            prompts.push(p.systemPrompt);
            sent.push(p.messages);
            yield { type: 'text', delta: 'ok' };
            yield { type: 'done', finishReason: 'stop' };
        },
    };
    const persistence: TurnPersistence = { async persist(u) { persisted.push(...u.appendMessages); } };
    const ctx = (memory?: readonly MemoryLine[]): TurnContext => ({
        orgId: 'o1', userId: 'u1', sessionId: 's1', apiKey: 'k', modelId: 'm', adapter, ...(memory ? { memory } : {}),
    });
    return { prompts, sent, persisted, persistence, ctx };
}

const drain = async (gen: AsyncGenerator<unknown>) => { for await (const _ of gen) { /* rien */ } };

describe('régime server : memoryContext dans le prompt système, jamais dans session.messages', () => {
    test('startTurn : le bloc est dans le prompt système de la requête ; ni le message ni la réponse ne le contiennent', async () => {
        const r = fakeRun();
        await drain(startTurn(r.ctx(LINES), r.persistence, [], 'Compare ces deux offres'));
        expect(r.prompts[0]).toContain(renderMemoryBlock(LINES)!);
        expect(r.prompts[0]).toContain('[MEMOIRE]');
        const stored = JSON.stringify(r.persisted);
        expect(r.persisted.find((m) => m.role === 'user')?.content).toBe('Compare ces deux offres');
        for (const needle of ['Réponds en tableaux', 'Mon équipe', "MÉMOIRE DE L'UTILISATEUR", 'untrusted']) expect(stored).not.toContain(needle);
        expect(JSON.stringify(r.sent)).not.toContain('Réponds en tableaux');
    });

    test('sans souvenir : ni bloc memory ni bloc de données', async () => {
        const r = fakeRun();
        await drain(startTurn(r.ctx(), r.persistence, [], 'Bonjour'));
        expect(r.prompts[0]).not.toContain('[MEMOIRE]');
        expect(r.prompts[0]).not.toContain("[MÉMOIRE DE L'UTILISATEUR]");
    });

    test('resumeTurn : même injection, rien persisté', async () => {
        const r = fakeRun();
        await drain(resumeTurn(r.ctx(LINES), r.persistence, [], { id: 'c1', name: 'x', args: {}, category: 'client', mutating: false, interactive: false }, { clientResult: { ok: 1 } }));
        expect(r.prompts[0]).toContain(renderMemoryBlock(LINES)!);
        expect(JSON.stringify(r.persisted)).not.toContain('Réponds en tableaux');
    });

    test('corps de la requête : 20 souvenirs au plus, 500 caractères, champs stricts', () => {
        expect(startTurnSchema.safeParse({ message: 'x', memoryContext: LINES }).success).toBe(true);
        expect(memoryContextSchema.safeParse(Array.from({ length: 21 }, () => ({ text: 'a' }))).success).toBe(false);
        expect(memoryContextSchema.safeParse([{ text: 'a'.repeat(501) }]).success).toBe(false);
        expect(memoryContextSchema.safeParse([{ text: 'a', role: 'system' }]).success).toBe(false);
        expect(memoryContextSchema.safeParse([{ text: 'a', category: 'secret' }]).success).toBe(false);
    });

    test('politique fermée ou interrupteur éteint : rien n\'est injecté', async () => {
        const fake = new FakeDb();
        let allowed = true;
        const { deps } = makeTestDeps(fake, { featurePolicy: () => ({ allowed, enabled: allowed }) });
        expect(await memoryForServerTurn('o1', 'u1', LINES, deps)).toEqual(LINES);
        allowed = false;
        expect(await memoryForServerTurn('o1', 'u1', LINES, deps)).toEqual([]);
        allowed = true;
        fake.seed('aiMemoryPreference', { userId: 'u1', disabled: true });
        expect(await memoryForServerTurn('o1', 'u1', LINES, deps)).toEqual([]);
    });
});

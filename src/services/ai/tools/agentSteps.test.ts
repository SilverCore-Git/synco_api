import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { agentTools, validateSteps } from './agent.js';

// Vecteurs partagés avec le worker du runtime (`crates/worker/src/tools/agent/steps.rs`) : copie de
// `synco_ai_runtime/docs/plan/vectors/steps-cases.json` (source), comparée à l'original quand le dépôt est voisin.
const LOCAL = new URL('./steps-cases.json', import.meta.url);
const vectors = JSON.parse(readFileSync(LOCAL, 'utf8')) as { cases: Array<{ name: string; args: unknown; expect: 'ok' | 'error'; done?: number; total?: number; code?: string }> };

describe('update_steps', () => {
    test('rejoue steps-cases.json', () => {
        expect(vectors.cases.length).toBeGreaterThanOrEqual(15);
        for (const c of vectors.cases) {
            const r = validateSteps(c.args);
            if (c.expect === 'ok') expect(r, c.name).toEqual({ ok: true, summary: { done: c.done!, total: c.total! } });
            else expect(r, c.name).toEqual({ ok: false, code: c.code! });
        }
    });

    test('la copie est identique à la source du runtime quand elle est voisine', () => {
        const source = new URL('../../../../../synco_ai_runtime/docs/plan/vectors/steps-cases.json', import.meta.url);
        if (!existsSync(source)) return;
        expect(readFileSync(source, 'utf8')).toBe(readFileSync(LOCAL, 'utf8'));
    });

    const tool = agentTools.find((t) => t.name === 'update_steps')!;

    test('outil serveur de lecture, R0, auto, noyau, exécutable par le runtime', () => {
        expect(tool).toMatchObject({ category: 'server', mutating: false, risk: 'R0', defaultPolicy: 'auto', core: true, runtime: 'yes', domain: 'agent' });
    });

    test('exécution : succès avec compteurs, refus sans le texte fautif', async () => {
        const ctx = { orgId: 'o', userId: 'u', args: { steps: [{ id: 'a', title: 'x', state: 'done' }, { id: 'b', title: 'y', state: 'pending' }] } };
        expect(await tool.execute!(ctx)).toEqual({ ok: true, data: { ok: true, done: 1, total: 2 } });
        const bad = await tool.execute!({ ...ctx, args: { steps: [{ id: 'a', title: 'SECRET‮', state: 'done' }] } });
        expect(bad).toEqual({ ok: false, status: 400, error: 'invalid_steps: hidden_chars' });
        expect(JSON.stringify(bad)).not.toContain('SECRET');
    });
});

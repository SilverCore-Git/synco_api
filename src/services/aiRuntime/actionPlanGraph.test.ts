import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
    cascadeUnchecked,
    checkPlanShape,
    checkServerCall,
    finishedStatus,
    planLevels,
    readyActions,
    serverCallDigest,
    transitiveDependents,
    canonicalJson,
    type ActionState,
    type GraphAction,
    type PlanExecutor,
} from './actionPlanGraph.js';

// Rejoue les vecteurs figés par L00f (copie de synco_ai_runtime/docs/plan/vectors/action-plan.json) :
// condensats, executeCases, runCases, levelCases, cascadeCases, failureCases, categoryPlan, et la
// forme vue par l'API des validationCases.

interface VAction { n: number; kind: string; tool?: string; args: Record<string, unknown>; after?: number[]; argsRefs?: Record<string, string> }
interface VPlan { actions: VAction[] }
interface Vectors {
    plan: VPlan;
    mixedPlan: { plan: VPlan; executors: PlanExecutor[] };
    categoryPlan: {
        plan: VPlan; executors: PlanExecutor[]; expectLevels: number[]; failureOfCategory2: { expectSkipped?: number[] } & Record<string, unknown>;
    };
    planExecutors: PlanExecutor[];
    planLevels: number[];
    serverDigests: Array<{ name: string; plan: string | null; n: number | null; input: { tool: string; args: Record<string, unknown>; argsRefs?: Record<string, string> }; canonical: string; sha256Hex: string }>;
    executeCases: Array<{
        name: string; plan: string; n: number; serverDigest: string; recordedOutputs: Record<string, { id: string; spaceId?: string }>;
        call: { tool: string; args: Record<string, unknown>; argsRefs?: Record<string, string>; refs?: Record<string, string> };
        expect: string; effectiveArgs?: Record<string, unknown>;
    }>;
    levelCases: Array<{ name: string; actions: Array<{ n: number; executor: PlanExecutor; after?: number[] }>; expectLevels: number[] }>;
    cascadeCases: Array<{ name: string; actions?: Array<{ n: number; after: number[] }>; unchecked: number[]; expectSkipped: number[] }>;
    failureCases: Array<{ name: string; accepted: number[]; failedAt: number; expectStates: Record<string, string>; expectStatus: string }>;
    runCases: Array<{
        name: string; plan: string; accepted: number[]; concurrency: number; failedAt?: number[]; expiresBeforeTick?: number;
        expectTicks: Array<{ device: number[]; agent: number[] }>; expectStates: Record<string, string>; expectStatus: string;
    }>;
    validationCases: Array<{ name: string; plan: VPlan & { actions: VAction[] }; expect: string; detail?: string }>;
}

const V = JSON.parse(readFileSync(join(import.meta.dir, '../../../tests/vectors/action-plan/action-plan.json'), 'utf8')) as Vectors;

const planOf = (name: string): { actions: VAction[]; executors: PlanExecutor[] } => {
    if (name === 'mixedPlan') return { actions: V.mixedPlan.plan.actions, executors: V.mixedPlan.executors };
    return { actions: V.plan.actions, executors: V.planExecutors };
};

describe('JSON canonique et condensats (PC47)', () => {
    for (const c of V.serverDigests) {
        test(c.name, () => {
            expect(canonicalJson(c.input.argsRefs === undefined ? { tool: c.input.tool, args: c.input.args } : c.input)).toBe(c.canonical);
            expect(serverCallDigest(c.input)).toBe(c.sha256Hex);
        });
    }
    test('un décimal ou une valeur non sérialisable est refusé', () => {
        expect(() => canonicalJson({ a: 1.5 })).toThrow();
        expect(() => canonicalJson({ a: undefined })).toThrow();
        expect(() => canonicalJson({ a: 2 ** 53 })).toThrow();
    });
    test('clés triées par unités UTF-16', () => {
        expect(canonicalJson({ b: 1, a: [true, null, 'é'], '\u{1F600}': 2, 'דּ': 3 })).toBe('{"a":[true,null,"é"],"b":1,"\u{1F600}":2,"דּ":3}');
    });
});

describe('verrou des refs (executeCases, 12 §8.4)', () => {
    for (const c of V.executeCases) {
        test(c.name, () => {
            const p = planOf(c.plan);
            const action = p.actions[c.n - 1];
            const outputs = new Map(Object.entries(c.recordedOutputs).map(([k, v]) => [Number(k), v]));
            const states = new Map<number, ActionState>([...outputs.keys()].map((m) => [m, 'done']));
            const r = checkServerCall({
                expectedDigest: c.serverDigest,
                after: action.after ?? [],
                states,
                outputs,
                call: c.call,
            });
            if (c.expect === 'ok') expect(r).toEqual({ ok: true, effectiveArgs: c.effectiveArgs ?? {} });
            else expect(r).toEqual({ ok: false });
        });
    }

    const base = { expectedDigest: V.serverDigests[0].sha256Hex, after: [1] as number[] };
    const call = { tool: 'create_task', args: { title: 'Valider le budget' }, argsRefs: { description: '$1.id' }, refs: { description: 'x1' } };
    test('clé de refs déjà présente dans args : refusé (le plan ne peut pas être écrasé)', () => {
        const outputs = new Map([[1, { id: 'x1' }]]);
        const states = new Map<number, ActionState>([[1, 'done']]);
        const withArg = { ...call, args: { title: 'Valider le budget', description: 'autre' } };
        const expectedDigest = serverCallDigest({ tool: withArg.tool, args: withArg.args, argsRefs: withArg.argsRefs });
        expect(checkServerCall({ expectedDigest, after: [1], states, outputs, call: withArg })).toEqual({ ok: false });
    });
    test('action visée non done : refusé même si la sortie est enregistrée', () => {
        const outputs = new Map([[1, { id: 'x1' }]]);
        expect(checkServerCall({ ...base, states: new Map<number, ActionState>([[1, 'executing']]), outputs, call })).toEqual({ ok: false });
        expect(checkServerCall({ ...base, states: new Map<number, ActionState>([[1, 'done']]), outputs, call }).ok).toBe(true);
    });
    test('référence à une action hors de after : refusé', () => {
        const outputs = new Map([[1, { id: 'x1' }]]);
        expect(checkServerCall({ ...base, after: [], states: new Map<number, ActionState>([[1, 'done']]), outputs, call })).toEqual({ ok: false });
    });
    test('pas de condensat connu pour l’action : refusé', () => {
        expect(checkServerCall({ ...base, expectedDigest: undefined, states: new Map(), outputs: new Map(), call })).toEqual({ ok: false });
    });
    test('sorties message.* / dm.* : $m.threadId et $m.peerId sont des références valides, vérifiées contre la sortie enregistrée', () => {
        const states = new Map<number, ActionState>([[1, 'done']]);
        for (const [field, ref] of [['threadId', '$1.threadId'], ['peerId', '$1.peerId']] as const) {
            const argsRefs = { [field]: ref };
            const args = { title: 't' };
            const expectedDigest = serverCallDigest({ tool: 'x', args, argsRefs });
            const outputs = new Map([[1, { id: 'm1', threadId: 'th1', peerId: 'p1' }]]);
            const good = { tool: 'x', args, argsRefs, refs: { [field]: field === 'threadId' ? 'th1' : 'p1' } };
            expect(checkServerCall({ expectedDigest, after: [1], states, outputs, call: good }).ok).toBe(true);
            const bad = { ...good, refs: { [field]: 'autre' } };
            expect(checkServerCall({ expectedDigest, after: [1], states, outputs, call: bad })).toEqual({ ok: false });
            expect(checkServerCall({ expectedDigest, after: [1], states, outputs: new Map([[1, { id: 'm1' }]]), call: good })).toEqual({ ok: false });
        }
    });
    test('args décimaux : refusé sans lever', () => {
        expect(checkServerCall({ ...base, states: new Map(), outputs: new Map(), call: { tool: 'create_task', args: { title: 1.5 } } })).toEqual({ ok: false });
    });
});

const toGraph = (p: { actions: VAction[]; executors: PlanExecutor[] }, accepted: number[]): GraphAction[] =>
    p.actions.map((a, i) => ({ n: a.n, executor: p.executors[i], after: a.after ?? [], accepted: accepted.includes(a.n), state: 'pending' as ActionState }));

describe('niveaux, cascade, échec', () => {
    test('niveaux du plan de référence et du plan de catégories', () => {
        const p = planOf('plan');
        expect([...planLevels(p.actions.map((a) => ({ n: a.n, after: a.after ?? [] }))).values()]).toEqual(V.planLevels);
        const c = V.categoryPlan;
        expect([...planLevels(c.plan.actions.map((a) => ({ n: a.n, after: a.after ?? [] }))).values()]).toEqual(c.expectLevels);
    });
    for (const c of V.levelCases) {
        test(`niveaux : ${c.name}`, () => {
            expect([...planLevels(c.actions.map((a) => ({ n: a.n, after: a.after ?? [] }))).values()]).toEqual(c.expectLevels);
        });
    }
    for (const c of V.cascadeCases) {
        test(`cascade : ${c.name}`, () => {
            const edges = (c.actions ?? V.plan.actions).map((a) => ({ n: a.n, after: a.after ?? [] }));
            expect([...cascadeUnchecked(c.unchecked, edges)].sort((a, b) => a - b)).toEqual(c.expectSkipped);
        });
    }
    for (const c of V.failureCases) {
        test(`échec : ${c.name}`, () => {
            const actions = toGraph(planOf('plan'), c.accepted);
            const dependents = transitiveDependents([c.failedAt], actions);
            // Simulation : tout ce qui est accepté se termine, l'échec ignore ses seules dépendantes.
            for (const a of actions) {
                if (!a.accepted) a.state = 'skipped';
                else if (a.n === c.failedAt) a.state = 'failed';
                else a.state = dependents.has(a.n) ? 'skipped' : 'done';
            }
            expect(Object.fromEntries(actions.map((a) => [String(a.n), a.state] as const))).toEqual(c.expectStates as Record<string, ActionState>);
            expect(finishedStatus(actions)).toBe(c.expectStatus as 'failed');
        });
    }
});

describe('exécution parallèle simulée (runCases)', () => {
    for (const c of V.runCases) {
        test(c.name, () => {
            const actions = toGraph(planOf(c.plan), c.accepted);
            // Décochées et leurs dépendantes : ignorées dès la décision (cascade, PC37).
            const unchecked = actions.filter((a) => !a.accepted).map((a) => a.n);
            for (const n of cascadeUnchecked(unchecked, actions)) {
                const a = actions.find((x) => x.n === n);
                if (a) { a.accepted = false; a.state = 'skipped'; }
            }
            const ticks: Array<{ device: number[]; agent: number[] }> = [];
            let tick = 0;
            while (true) {
                tick++;
                if (c.expiresBeforeTick !== undefined && tick >= c.expiresBeforeTick) {
                    for (const a of actions) if (a.state === 'pending') a.state = 'skipped';
                    break;
                }
                const started = { device: [] as number[], agent: [] as number[] };
                for (const ex of ['device', 'agent'] as const) {
                    for (const a of readyActions(actions, ex).slice(0, c.concurrency)) {
                        started[ex].push(a.n);
                    }
                }
                if (!started.device.length && !started.agent.length) break;
                ticks.push(started);
                const failed: number[] = [];
                for (const n of [...started.device, ...started.agent]) {
                    const a = actions.find((x) => x.n === n)!;
                    if (c.failedAt?.includes(n)) { a.state = 'failed'; failed.push(n); } else a.state = 'done';
                }
                for (const n of transitiveDependents(failed, actions)) {
                    const a = actions.find((x) => x.n === n)!;
                    if (a.state === 'pending') a.state = 'skipped';
                }
            }
            expect(ticks).toEqual(c.expectTicks);
            expect(Object.fromEntries(actions.map((a) => [String(a.n), a.state] as const))).toEqual(c.expectStates as Record<string, ActionState>);
            const status: string | null = c.expectStatus === 'expired' ? 'expired' : finishedStatus(actions);
            expect(status).toBe(c.expectStatus);
        });
    }
});

describe('forme d’un plan reçu (validationCases vus par l’API, PC61)', () => {
    const executorOf = (a: VAction): PlanExecutor => (a.kind === 'server.call' ? 'agent' : 'device');
    // Cas dont le verdict dépend de ce que l'API voit (n, after, nombre d'actions), pas du contenu chiffré.
    const structural: Record<string, boolean> = {
        'plan de référence': true,
        '100 actions (plafond, PC61)': true,
        '101 actions (PC61 : plan_too_large)': false,
        'aucune action': false,
        'n non consécutifs (1, 2, 3, 4, 6)': false,
        'after vers une action postérieure': false,
        'after vers elle-même': false,
        "dépendance entre deux actions d’appareil (#annonces après #budget)": true,
        "action d'appareil qui dépend d'une action server.call (ordre libre, PC44)": true,
        'catégories puis salons, avec groupes (PC58)': true,
        '100 actions et exactement 2 000 dépendances (PC61)': true,
        '2 001 dépendances (PC61 : plan_too_large)': false,
    };
    for (const [name, valid] of Object.entries(structural)) {
        test(name, () => {
            const c = V.validationCases.find((x) => x.name === name);
            expect(c).toBeDefined();
            const actions = c!.plan.actions.map((a) => ({ n: a.n, executor: executorOf(a), after: a.after ?? [] }));
            const digests = c!.plan.actions.filter((a) => a.kind === 'server.call').map((a) => ({ n: a.n }));
            expect(checkPlanShape(actions.length, actions, digests)).toBe(valid);
        });
    }
    test('condensat hors plage, en double ou d’une action d’appareil : refusé', () => {
        const actions = [{ n: 1, executor: 'device' as const, after: [] }, { n: 2, executor: 'agent' as const, after: [1] }];
        expect(checkPlanShape(2, actions, [{ n: 2 }])).toBe(true);
        expect(checkPlanShape(2, actions, [{ n: 3 }])).toBe(false);
        expect(checkPlanShape(2, actions, [{ n: 2 }, { n: 2 }])).toBe(false);
        expect(checkPlanShape(2, actions, [{ n: 1 }])).toBe(false);
        expect(checkPlanShape(3, actions, [])).toBe(false);
        expect(checkPlanShape(2, [{ n: 1, executor: 'device', after: [] }, { n: 2, executor: 'device', after: [1, 1] }], [])).toBe(false);
    });
});

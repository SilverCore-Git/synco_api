import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, type Row } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld } from './conversationFixtures.js';
import { makeCtx } from './conversationResult.js';
import type { ConversationDeps } from './conversationDeps.js';
import { AGENT_ACTION_STALE_MS, expireActionPlans, interruptActionPlans, purgeClosedPlanLinks } from './actionPlanMaintenance.js';
import { runAiRuntimeMaintenance } from './runtimeMaintenance.js';

// Passes de maintenance des plans (07 §9 passes 7, 8, 10 ; 12 §7.1, §8.5 ; PC56, PC62) — FakeDb : les tables des plans
// n'existent pas encore en base (prisma db push à faire).

let fake: FakeDb;
let deps: ConversationDeps;
let recorded: Recorded;
const HOUR = 3_600_000;
const SES = 's1';

interface A { executor: 'device' | 'agent'; after?: number[]; state?: string; output?: Record<string, string> | null }

function seedSession(status: string, id = SES): void {
    fake.seed('aiChatSession', { id, userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status, statusChangedAt: fake.now() });
    fake.seed('aiSessionAuthorization', { id: `auth-${id}`, sessionId: id, activeSessionId: id, userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: 'd', expiresAt: new Date(fake.now().getTime() + 86_400_000) });
}

function seedPlan(id: string, status: string, actions: A[], o: { expiresInMs?: number; sessionId?: string; claim?: { deviceId: string; expiresInMs: number } } = {}): void {
    fake.seed('aiActionPlan', {
        id, sessionId: o.sessionId ?? SES, userId: W.A, orgId: W.O1, toolCallId: 'c', status, actionCount: actions.length,
        createdAt: fake.now(), expiresAt: new Date(fake.now().getTime() + (o.expiresInMs ?? HOUR)),
        decidedAt: status === 'proposed' ? null : fake.now(),
        claimDeviceId: o.claim?.deviceId ?? null, claimPhase: o.claim ? 1 : null,
        claimExpiresAt: o.claim ? new Date(fake.now().getTime() + o.claim.expiresInMs) : null,
    });
    actions.forEach((a, i) => fake.seed('aiActionPlanAction', {
        planId: id, n: i + 1, executor: a.executor, after: a.after ?? [], accepted: status !== 'proposed', state: a.state ?? 'pending', output: a.output ?? null,
    }));
}

const plan = (id: string): Row => fake.rows('aiActionPlan').find((p) => p.id === id)!;
const states = (id: string): string[] => fake.rows('aiActionPlanAction').filter((a) => a.planId === id).sort((a, b) => Number(a.n) - Number(b.n)).map((a) => String(a.state));
const session = (id = SES): Row => fake.rows('aiChatSession').find((s) => s.id === id)!;

beforeEach(() => {
    fake = new FakeDb();
    seedWorld(fake);
    ({ deps, recorded } = makeTestDeps(fake));
    fake.seed('aiRuntimeDelegation', {
        id: 'd', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + 90 * 86_400_000),
        wrap: 'srd1.x', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
});

describe('expireActionPlans (PC62, 12 §7.1)', () => {
    test('plan jamais décidé : expired, actions skipped, la conversation suit confirmation_timeout (failed) + push', async () => {
        seedSession('awaiting_confirmation');
        seedPlan('p', 'proposed', [{ executor: 'device' }, { executor: 'agent', after: [1] }]);
        expect(await expireActionPlans(await makeCtx(deps))).toBe(0);
        fake.advance(HOUR + 1);
        expect(await expireActionPlans(await makeCtx(deps))).toBe(1);
        expect(plan('p').status).toBe('expired');
        expect(states('p')).toEqual(['skipped', 'skipped']);
        expect(session()).toMatchObject({ status: 'failed', lastErrorCode: 'confirmation_timeout' });
        expect(recorded.pushes.map((p) => p.type)).toEqual(['AI_FAILED']);
        // Idempotent.
        expect(await expireActionPlans(await makeCtx(deps))).toBe(0);
    });

    test('plan accepté qui attendait l’appareil : pending skipped, plan expired, conversation queued, runtime réveillé (bilan)', async () => {
        seedSession('awaiting_confirmation');
        seedPlan('p', 'accepted', [{ executor: 'device' }, { executor: 'agent' }, { executor: 'device', after: [1] }]);
        fake.advance(HOUR + 1);
        await expireActionPlans(await makeCtx(deps));
        expect(plan('p').status).toBe('expired');
        expect(states('p')).toEqual(['skipped', 'skipped', 'skipped']);
        expect(session().status).toBe('queued');
        expect(recorded.notifications.map((n) => n.event)).toContainEqual(expect.objectContaining({ type: 'conversation.wake', sessionId: SES, reason: 'decision' }));
    });

    test('une action encore executing va à son terme : le plan n’est pas clos, aucune action ne démarre', async () => {
        seedSession('awaiting_confirmation');
        seedPlan('p', 'executing', [{ executor: 'device', state: 'executing' }, { executor: 'device', after: [1] }, { executor: 'agent' }], { claim: { deviceId: 'd1', expiresInMs: 2 * HOUR } });
        fake.advance(HOUR + 1);
        await expireActionPlans(await makeCtx(deps));
        expect(plan('p').status).toBe('executing');
        expect(states('p')).toEqual(['executing', 'skipped', 'skipped']);
        expect(session().status).toBe('awaiting_confirmation');
    });

    test('plans non échus, terminaux ou rejetés : intacts', async () => {
        seedSession('awaiting_confirmation');
        seedPlan('p1', 'accepted', [{ executor: 'device' }]);
        seedPlan('p2', 'done', [{ executor: 'device', state: 'done' }], { expiresInMs: -1000, sessionId: 's2' });
        await expireActionPlans(await makeCtx(deps));
        expect(plan('p1').status).toBe('accepted');
        expect(plan('p2').status).toBe('done');
    });

    test('borné : au plus `batch` plans par passe', async () => {
        seedSession('awaiting_confirmation');
        for (let i = 0; i < 5; i++) seedPlan(`p${i}`, 'accepted', [{ executor: 'device' }], { sessionId: `x${i}` });
        fake.advance(HOUR + 1);
        expect(await expireActionPlans(await makeCtx(deps), 2)).toBe(2);
        expect(await expireActionPlans(await makeCtx(deps), 2)).toBe(2);
        expect(await expireActionPlans(await makeCtx(deps), 2)).toBe(1);
    });
});

describe('failTimedOutWaits et plan accepté (07 §9 passe 5)', () => {
    test('conversation en attente d’un plan ACCEPTÉ : jamais failed par confirmationTimeoutSecs ; plan proposé : failed', async () => {
        seedSession('awaiting_confirmation', 'acc');
        seedSession('awaiting_confirmation', 'prop');
        seedPlan('pa', 'accepted', [{ executor: 'device' }], { sessionId: 'acc', expiresInMs: 30 * 86_400_000 });
        seedPlan('pp', 'proposed', [{ executor: 'device' }], { sessionId: 'prop', expiresInMs: 30 * 86_400_000 });
        fake.advance(8 * 86_400_000);
        await runAiRuntimeMaintenance(deps);
        expect(session('acc').status).toBe('awaiting_confirmation');
        expect(session('prop')).toMatchObject({ status: 'failed', lastErrorCode: 'confirmation_timeout' });
        // La passe des plans clôt la ligne du plan proposé dont la conversation a échoué.
        fake.advance(30 * 86_400_000);
        await runAiRuntimeMaintenance(deps);
        expect(plan('pp').status).toBe('expired');
        expect(plan('pa').status).toBe('expired');
        expect(session('acc').status).toBe('queued');
    });
});

describe('interruptActionPlans (07 §9 passe 8)', () => {
    test('claim expiré : actions d’appareil executing → unknown_outcome, dépendantes skipped, claim libéré, le reste disponible', async () => {
        seedSession('awaiting_confirmation');
        seedPlan('p', 'executing', [{ executor: 'device', state: 'executing' }, { executor: 'agent', after: [1] }, { executor: 'device' }], { claim: { deviceId: 'd1', expiresInMs: 1000 } });
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(0);
        fake.advance(1001);
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(1);
        expect(states('p')).toEqual(['unknown_outcome', 'skipped', 'pending']);
        expect(plan('p')).toMatchObject({ status: 'executing', claimDeviceId: null, claimPhase: null, claimExpiresAt: null });
    });

    test('plus rien en attente après l’interruption : plan interrupted, conversation queued pour la clôture', async () => {
        seedSession('awaiting_confirmation');
        seedPlan('p', 'executing', [{ executor: 'device', state: 'executing', output: { id: 'x' } }], { claim: { deviceId: 'd1', expiresInMs: 1000 } });
        fake.advance(1001);
        await interruptActionPlans(await makeCtx(deps));
        expect(plan('p').status).toBe('interrupted');
        expect(session().status).toBe('queued');
        expect(fake.rows('aiActionPlanAction')[0].output).toBeNull(); // PC56 : lien purgé à la clôture
    });

    test('appel d’agent resté executing trop longtemps : unknown_outcome, jamais relancé', async () => {
        seedSession('running');
        seedPlan('p', 'executing', [{ executor: 'agent', state: 'executing' }, { executor: 'device', after: [1] }]);
        fake.advance(AGENT_ACTION_STALE_MS - 1);
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(0);
        fake.advance(2);
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(1);
        expect(states('p')).toEqual(['unknown_outcome', 'skipped']);
        expect(plan('p').status).toBe('interrupted');
    });
});

describe('action d\'appareil executing d\'un plan stopped (revue L03g, point 8)', () => {
    test('passe unknown_outcome après le délai des actions d\'agent, dépendantes skipped ; avant le délai et plan non stopped : intact', async () => {
        seedSession('running');
        seedPlan('p', 'stopped', [{ executor: 'device', state: 'executing', output: { id: 'x' } }, { executor: 'agent', after: [1], state: 'skipped' }]);
        seedSession('running', 's2');
        seedPlan('live', 'executing', [{ executor: 'device', state: 'executing' }], { sessionId: 's2', claim: { deviceId: 'd1', expiresInMs: 10 * HOUR } });
        fake.advance(AGENT_ACTION_STALE_MS - 1);
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(0);
        fake.advance(2);
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(1);
        expect(states('p')).toEqual(['unknown_outcome', 'skipped']);
        expect(states('live')).toEqual(['executing']);
        expect(plan('p').status).toBe('stopped');
        expect(fake.rows('aiActionPlanAction').find((a) => a.planId === 'p' && a.n === 1)!.output).toBeNull();
        expect(await interruptActionPlans(await makeCtx(deps))).toBe(0);
    });
});

describe('purgeClosedPlanLinks (PC56, rattrapage borné)', () => {
    test('output non nul d’un plan terminal → null ; plan en cours : intact', async () => {
        seedPlan('closed', 'failed', [{ executor: 'device', state: 'done', output: { id: 'a' } }, { executor: 'agent', state: 'done', output: { id: 'b' } }]);
        seedPlan('stopped', 'stopped', [{ executor: 'device', state: 'done', output: { id: 'c' } }], { sessionId: 's2' });
        seedPlan('live', 'executing', [{ executor: 'device', state: 'done', output: { id: 'd' } }], { sessionId: 's3' });
        expect(await purgeClosedPlanLinks(await makeCtx(deps))).toBe(3);
        expect(fake.rows('aiActionPlanAction').map((a) => a.output)).toEqual([null, null, null, { id: 'd' }]);
        expect(await purgeClosedPlanLinks(await makeCtx(deps))).toBe(0);
    });

    test('borné : au plus batchSize × maxBatches lignes lues par passe', async () => {
        for (let i = 0; i < 6; i++) seedPlan(`c${i}`, 'done', [{ executor: 'device', state: 'done', output: { id: `o${i}` } }], { sessionId: `x${i}` });
        expect(await purgeClosedPlanLinks(await makeCtx(deps), { batchSize: 2, maxBatches: 1 })).toBe(2);
        expect(fake.rows('aiActionPlanAction').filter((a) => a.output !== null)).toHaveLength(4);
        expect(await purgeClosedPlanLinks(await makeCtx(deps), { batchSize: 2, maxBatches: 5 })).toBe(4);
    });

    test('la maintenance périodique n\'appelle plus la passe (le moteur de purge la lance, R1)', async () => {
        seedPlan('closed', 'done', [{ executor: 'device', state: 'done', output: { id: 'a' } }]);
        await runAiRuntimeMaintenance(deps);
        expect(fake.rows('aiActionPlanAction')[0].output).not.toBeNull();
        await purgeClosedPlanLinks(await makeCtx(deps));
        expect(fake.rows('aiActionPlanAction')[0].output).toBeNull();
    });
});

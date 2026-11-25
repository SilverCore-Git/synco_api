import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { canonicalJson } from '@/services/aiRuntime/actionPlanGraph.js';
import { declarationTargetDigest, type TextDeclaration } from '@/services/aiRuntime/textDeclaration.js';
import { purgeClosedPlanLinks } from '@/services/aiRuntime/actionPlanMaintenance.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { createAiRuntimeSessionsRouter } from './aiRuntimeSessions.js';

// L15f (12 §10.7, §12.1 ; PC94, PC99) : `textDeclarations` de la décision, rangés dans
// AiActionPlanAction.textDeclaration, servis dans la PlanView, effacés à la clôture. Sur la FakeDb.

let fake: FakeDb;
let users: TestServer;
let deps: ReturnType<typeof makeTestDeps>['deps'];
const SES = 'conv-a';
const PLAN = 'plan-1';
const DAY = 86_400_000;
const T1 = 'cm3threadexample000000001';
const M1 = 'cm3messageexample00000001';

const decl = (o: Partial<TextDeclaration> & Pick<TextDeclaration, 'n' | 'kind' | 'target'>): TextDeclaration =>
    ({ orgId: W.O1, userId: W.A, planId: PLAN, textCommit: 'c'.repeat(64), ...o });
/** Segment `td1:` ; la signature n'est jamais vérifiée par l'API (lecteurs seulement). */
const td = (d: TextDeclaration, sig = 1) => `td1:${Buffer.from(canonicalJson({ v: 1, ...d }), 'utf8').toString('base64url')}:${Buffer.alloc(64, sig).toString('base64url')}`;

const D1 = decl({ n: 1, kind: 'message.send', target: { threadId: T1 } });
const D2 = decl({ n: 2, kind: 'message.edit', target: { messageId: M1 } });

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const exp = new Date(fake.now().getTime() + DAY);
    fake.seed('aiChatSession', {
        id: SES, userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'awaiting_confirmation', encryptionScheme: 'conv-gcm1-v1',
        messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1, leaseHolder: W.R1, leaseEpoch: 1, leaseExpiresAt: exp,
    });
    fake.seed('aiActionPlan', {
        id: PLAN, sessionId: SES, userId: W.A, orgId: W.O1, toolCallId: 'call_7', authId: 'auth-a', runtimeId: W.R1, status: 'proposed',
        actionCount: 3, serverDigests: { '1': declarationTargetDigest(D1), '2': declarationTargetDigest(D2) }, devicePhases: 0, agentPhases: 0,
        createdAt: fake.now(), expiresAt: exp, decidedAt: null, claimDeviceId: null, claimPhase: null, claimExpiresAt: null,
    });
    [['agent'], ['agent'], ['device']].forEach(([executor], i) => fake.seed('aiActionPlanAction', {
        planId: PLAN, n: i + 1, executor, after: [], accepted: false, state: 'pending', output: null, textDeclaration: null,
    }));
    const t = makeTestDeps(fake, { tools: [], featurePolicy: allowAutonomy, policy: { toolPolicy: {} } });
    deps = t.deps;
    users = await startUserApp([['/api/orgs/:orgId/ai/sessions/:sessionId', createAiRuntimeSessionsRouter(t.deps)]]);
});
afterEach(async () => { await users.close(); });

const U = (p: string) => `${users.url}/api/orgs/${W.O1}/ai/sessions/${SES}${p}`;
const asA = { 'x-test-user': W.A };
const action = (n: number): Row => fake.rows('aiActionPlanAction').find((a) => a.n === n)!;
const digests = [{ n: 1, sha256Hex: declarationTargetDigest(D1) }, { n: 2, sha256Hex: declarationTargetDigest(D2) }];
const accept = (textDeclarations?: unknown, accepted = [1, 2, 3]) =>
    call(U(`/plans/${PLAN}/decision`), 'POST', asA, { decision: 'accept', accepted, serverDigests: digests.filter((d) => accepted.includes(d.n)), ...(textDeclarations !== undefined ? { textDeclarations } : {}) });

describe('textDeclarations à la décision (PC94)', () => {
    test('déclarations cohérentes : rangées telles quelles, servies dans la PlanView', async () => {
        const r = await accept([{ n: 1, value: td(D1) }, { n: 2, value: td(D2) }]);
        expect(r.status).toBe(200);
        expect(action(1).textDeclaration).toBe(td(D1));
        expect(action(2).textDeclaration).toBe(td(D2));
        expect(action(3).textDeclaration).toBeNull();
        const v = (await call(U(`/plans/${PLAN}`), 'GET', asA)).body as { actions: Array<{ n: number; textDeclaration: string | null }> };
        expect(v.actions.map((a) => a.textDeclaration)).toEqual([td(D1), td(D2), null]);
    });

    test('aucune déclaration : acceptée (le runtime ne pourra pas exécuter)', async () => {
        expect((await accept()).status).toBe(200);
        expect(action(1).textDeclaration).toBeNull();
    });

    test('invalid_body : action d’appareil, non acceptée, doublon, segment illisible ; rien n’est écrit', async () => {
        const d3 = decl({ n: 3, kind: 'message.send', target: { threadId: T1 } });
        for (const body of [[{ n: 3, value: td(d3) }], [{ n: 1, value: td(D1) }, { n: 1, value: td(D1) }], [{ n: 1, value: 'td1:xx' }]]) {
            expect((await accept(body)).body).toEqual({ error: 'invalid_body' });
        }
        expect((await accept([{ n: 2, value: td(D2) }], [1, 3])).body).toEqual({ error: 'invalid_body' });
        expect(fake.rows('aiActionPlan')[0]!.status).toBe('proposed');
        expect(action(1).textDeclaration).toBeNull();
    });

    test('plan_digest_mismatch : autre cible, autre utilisateur, autre plan, autre n', async () => {
        for (const d of [
            decl({ n: 1, kind: 'message.send', target: { threadId: 'cm3threadexample000000002' } }),
            { ...D1, userId: W.B },
            { ...D1, planId: 'plan-2' },
            { ...D2, n: 1 },
        ]) {
            expect((await accept([{ n: 1, value: td(d) }])).body).toEqual({ error: 'plan_digest_mismatch' });
        }
        expect(fake.rows('aiActionPlan')[0]!.status).toBe('proposed');
    });

    test('reject : textDeclarations refusé', async () => {
        const r = await call(U(`/plans/${PLAN}/decision`), 'POST', asA, { decision: 'reject', textDeclarations: [] });
        expect(r.body).toEqual({ error: 'invalid_body' });
    });

    test('clôture : effacée avec output, absente de la PlanView ; rattrapage purgeClosedPlanLinks', async () => {
        await accept([{ n: 1, value: td(D1) }]);
        // Plan clos par un chemin qui n'aurait pas purgé : le rattrapage efface la déclaration.
        fake.rows('aiActionPlan')[0]!.status = 'done';
        const v = (await call(U(`/plans/${PLAN}`), 'GET', asA)).body as { actions: Array<{ textDeclaration: string | null }> };
        expect(v.actions.every((a) => a.textDeclaration === null)).toBe(true);
        expect(await purgeClosedPlanLinks(await makeCtx(deps))).toBe(1);
        expect(action(1).textDeclaration).toBeNull();
    });
});

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { PLAN_SUMMARY_PENDING_LIMIT } from '@/services/aiRuntime/planSummary.js';
import { createAiRuntimePlansSummaryRouter } from './aiRuntimePlansSummary.js';

// GET /api/orgs/:orgId/ai/plans/summary (L13b). FakeDb : les tables de plans ne sont pas encore en base.

let fake: FakeDb;
let users: TestServer;
const DAY = 86_400_000;
const asA: Record<string, string> = { 'x-test-user': W.A };
const url = (org: string = W.O1) => `${users.url}/api/orgs/${org}/ai/plans/summary`;

function seed(id: string, o: { userId?: string; orgId?: string; status?: string; expiresInMs?: number; actionCount?: number; sessionId?: string } = {}): void {
    fake.seed('aiActionPlan', {
        id, sessionId: o.sessionId ?? 'conv-a', userId: o.userId ?? W.A, orgId: o.orgId ?? W.O1, toolCallId: 'c', authId: 'a', runtimeId: W.R1,
        status: o.status ?? 'proposed', actionCount: o.actionCount ?? 2, serverDigests: {}, devicePhases: 0, agentPhases: 0, agentResults: {},
        createdAt: fake.now(), expiresAt: new Date(fake.now().getTime() + (o.expiresInMs ?? DAY)),
    });
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const t = makeTestDeps(fake, {});
    users = await startUserApp([['/api/orgs/:orgId/ai/plans', createAiRuntimePlansSummaryRouter(t.deps)]]);
});
afterEach(async () => { await users.close(); });

describe('GET /ai/plans/summary', () => {
    test('compte les plans à valider et en cours, et liste les plans en attente sans contenu', async () => {
        seed('p1', { expiresInMs: 2 * DAY, actionCount: 3 });
        seed('p2', { expiresInMs: DAY, sessionId: 'conv-b' });
        seed('p3', { status: 'accepted' });
        seed('p4', { status: 'executing' });
        seed('p5', { status: 'done' });
        const r = await call(url(), 'GET', asA);
        expect(r.status).toBe(200);
        const b = r.body as { toValidate: number; inProgress: number; pending: Array<Record<string, unknown>> };
        expect(b.toValidate).toBe(2);
        expect(b.inProgress).toBe(2);
        expect(b.pending.map((p) => p.id)).toEqual(['p2', 'p1']);
        expect(Object.keys(b.pending[0]!).sort()).toEqual(['actionCount', 'conversationId', 'expiresAt', 'id']);
        expect(b.pending[1]).toMatchObject({ conversationId: 'conv-a', actionCount: 3 });
        expect(JSON.stringify(b)).not.toContain('serverDigests');
    });

    test("ignore les plans d'un autre utilisateur, d'une autre org, et les plans échus", async () => {
        seed('mine');
        seed('other-user', { userId: W.B });
        seed('other-org', { orgId: W.O2 });
        seed('expired', { expiresInMs: -1000 });
        const b = (await call(url(), 'GET', asA)).body as { toValidate: number; pending: Array<{ id: string }> };
        expect(b.toValidate).toBe(1);
        expect(b.pending.map((p) => p.id)).toEqual(['mine']);
    });

    test('aucun plan : zéros et liste vide ; la liste est bornée', async () => {
        const empty = (await call(url(), 'GET', asA)).body;
        expect(empty).toEqual({ toValidate: 0, inProgress: 0, pending: [] });
        for (let i = 0; i < PLAN_SUMMARY_PENDING_LIMIT + 5; i++) seed(`p${i}`);
        const b = (await call(url(), 'GET', asA)).body as { toValidate: number; pending: unknown[] };
        expect(b.toValidate).toBe(PLAN_SUMMARY_PENDING_LIMIT + 5);
        expect(b.pending.length).toBe(PLAN_SUMMARY_PENDING_LIMIT);
    });
});

import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld } from './conversationFixtures.js';
import { WAIT_TIMEOUT_MS, purgeConsumedInbox, purgeOldSessionEvents, purgeOldThreadEnvelopeEvents, runAiRuntimeMaintenance } from './runtimeMaintenance.js';
import { makeCtx } from './conversationResult.js';
import type { ConversationDeps } from './conversationDeps.js';
import { readOrgRuntimePolicy } from './runtimePolicy.js';

// Tâche périodique (07 §9, 08 §2, 09 §3) — sans base.

let fake: FakeDb;
let deps: ConversationDeps;
let recorded: Recorded;

beforeEach(() => {
    fake = new FakeDb();
    seedWorld(fake);
    ({ deps, recorded } = makeTestDeps(fake));
});

describe('maintenance du mode runtime', () => {
    test('délégation expirée : expired, autorisation révoquée, conversation en local, runtime notifié', async () => {
        fake.seed('aiRuntimeDelegation', {
            id: 'd-exp', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
            expiresAt: new Date(fake.now().getTime() + 1000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
            status: 'active', activeKey: `${W.A}:${W.R1}`,
        });
        fake.seed('aiChatSession', { id: 's1', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', leaseEpoch: 2 });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-1', sessionId: 's1', activeSessionId: 's1', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: 'd-exp',
            expiresAt: new Date(fake.now().getTime() + 1000),
        });
        await runAiRuntimeMaintenance(deps);
        expect(fake.rows('aiRuntimeDelegation')[0].status).toBe('active');
        fake.advance(2000);
        await runAiRuntimeMaintenance(deps);
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ status: 'expired', activeKey: null });
        expect(fake.rows('aiSessionAuthorization')[0]).toMatchObject({ activeSessionId: null, revokedReason: 'delegation_expired' });
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ regime: 'client', status: 'idle', lastErrorCode: 'revoked', leaseEpoch: 3 });
        expect(recorded.notifications.map((n) => n.event.type)).toEqual(['conversation.revoked', 'delegation.revoked']);
    });

    test('attentes trop longues → failed avec le bon code, push AI_FAILED', async () => {
        const old = new Date(fake.now().getTime() - WAIT_TIMEOUT_MS - 1);
        fake.seed('aiChatSession', { id: 'c', userId: W.A, orgId: W.O1, regime: 'runtime', status: 'awaiting_confirmation', statusChangedAt: old });
        fake.seed('aiChatSession', { id: 'k', userId: W.A, orgId: W.O1, regime: 'runtime', status: 'awaiting_key', awaitingKey: 'thread:t', statusChangedAt: old });
        fake.seed('aiChatSession', { id: 'fresh', userId: W.A, orgId: W.O1, regime: 'runtime', status: 'awaiting_user', statusChangedAt: fake.now() });
        fake.seed('aiChatSession', { id: 'server', userId: W.A, orgId: W.O1, status: 'awaiting_confirmation', statusChangedAt: old });
        await runAiRuntimeMaintenance(deps);
        const s = (id: string) => fake.rows('aiChatSession').find((r) => r.id === id)!;
        expect(s('c')).toMatchObject({ status: 'failed', lastErrorCode: 'confirmation_timeout' });
        expect(s('k')).toMatchObject({ status: 'failed', lastErrorCode: 'key_timeout', awaitingKey: null });
        expect(s('fresh').status).toBe('awaiting_user');
        // régime server (D7) : jamais touché
        expect(s('server').status).toBe('awaiting_confirmation');
        expect(recorded.pushes.map((p) => p.type)).toEqual(['AI_FAILED', 'AI_FAILED']);
    });

    test('éléments de boîte consommés depuis plus de 7 jours purgés', async () => {
        fake.seed('aiChatInboxItem', { id: 'old', sessionId: 's', kind: 'message', payload: '{}', source: 'api', consumedAt: new Date(fake.now().getTime() - 8 * 86_400_000) });
        fake.seed('aiChatInboxItem', { id: 'recent', sessionId: 's', kind: 'message', payload: '{}', source: 'api', consumedAt: fake.now() });
        fake.seed('aiChatInboxItem', { id: 'pending', sessionId: 's', kind: 'message', payload: '{}', source: 'api' });
        await purgeConsumedInbox(await makeCtx(deps));
        expect(fake.rows('aiChatInboxItem').map((i) => i.id)).toEqual(['recent', 'pending']);
    });

    test('Q20 : évènements du journal de plus de 90 jours purgés, les plus récents conservés', async () => {
        const DAY = 86_400_000;
        fake.seed('aiChatSessionEvent', { id: 'e-old', sessionId: 's', type: 'status', actor: 'api', createdAt: new Date(fake.now().getTime() - 90 * DAY - 1) });
        fake.seed('aiChatSessionEvent', { id: 'e-edge', sessionId: 's', type: 'lease_lost', actor: 'runtime', createdAt: new Date(fake.now().getTime() - 90 * DAY) });
        fake.seed('aiChatSessionEvent', { id: 'e-new', sessionId: 's', type: 'status', actor: 'api', createdAt: fake.now() });
        await purgeOldSessionEvents(await makeCtx(deps));
        expect(fake.rows('aiChatSessionEvent').map((e) => e.id)).toEqual(['e-edge', 'e-new']);
    });

    test('Q20 (relecture M5) : purge bornée par lots, l’arriéré se résorbe en plusieurs passes', async () => {
        const old = new Date(fake.now().getTime() - 91 * 86_400_000);
        for (let i = 0; i < 5; i++) fake.seed('aiChatSessionEvent', { id: `old-${i}`, sessionId: 's', type: 'status', actor: 'api', createdAt: old });
        fake.seed('aiChatSessionEvent', { id: 'keep', sessionId: 's', type: 'status', actor: 'api', createdAt: fake.now() });
        const ctx = await makeCtx(deps);
        expect(await purgeOldSessionEvents(ctx, { batchSize: 2, maxBatches: 2 })).toBe(4);
        expect(fake.rows('aiChatSessionEvent').map((e) => e.id)).toEqual(['old-4', 'keep']);
        expect(await purgeOldSessionEvents(ctx, { batchSize: 2, maxBatches: 2 })).toBe(1);
        expect(fake.rows('aiChatSessionEvent').map((e) => e.id)).toEqual(['keep']);
    });

    test('PC29 : AiThreadEnvelopeEvent conservé un an — 366 j purgé, 364 j gardé', async () => {
        const DAY = 86_400_000;
        const at = (days: number) => new Date(fake.now().getTime() - days * DAY);
        const row = (id: string, createdAt: Date) => ({ id, threadId: 't', orgId: W.O1, type: 'reset', actor: 'user', actorId: W.A, keys: 1, createdAt });
        fake.seed('aiThreadEnvelopeEvent', row('x-366', at(366)));
        fake.seed('aiThreadEnvelopeEvent', row('x-364', at(364)));
        fake.seed('aiThreadEnvelopeEvent', row('x-new', at(0)));
        await purgeOldThreadEnvelopeEvents(await makeCtx(deps));
        expect(fake.rows('aiThreadEnvelopeEvent').map((e) => e.id)).toEqual(['x-364', 'x-new']);
    });

    test('PC29 : purge des enveloppes bornée par lots', async () => {
        const old = new Date(fake.now().getTime() - 400 * 86_400_000);
        for (let i = 0; i < 5; i++) fake.seed('aiThreadEnvelopeEvent', { id: `o-${i}`, threadId: 't', orgId: W.O1, type: 'repose', actor: 'runtime', keys: 1, createdAt: old });
        const ctx = await makeCtx(deps);
        expect(await purgeOldThreadEnvelopeEvents(ctx, { batchSize: 2, maxBatches: 2 })).toBe(4);
        expect(await purgeOldThreadEnvelopeEvents(ctx, { batchSize: 2, maxBatches: 2 })).toBe(1);
        expect(fake.rows('aiThreadEnvelopeEvent')).toEqual([]);
    });

    test('M1 : autorisation active vers une délégation révoquée → conversation repassée en local', async () => {
        fake.seed('aiRuntimeDelegation', {
            id: 'd-rev', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
            expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
            status: 'revoked', activeKey: null,
        });
        fake.seed('aiChatSession', { id: 's2', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'queued' });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-2', sessionId: 's2', activeSessionId: 's2', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: 'd-rev',
            expiresAt: new Date(fake.now().getTime() + 86_400_000),
        });
        await runAiRuntimeMaintenance(deps);
        expect(fake.rows('aiChatSession')[0]).toMatchObject({ regime: 'client', status: 'idle' });
        expect(fake.rows('aiSessionAuthorization')[0]).toMatchObject({ activeSessionId: null });
    });

    test("M1 : délégation active d'un ex-membre → révoquée (member_left)", async () => {
        fake.seed('aiRuntimeDelegation', {
            id: 'd-b', userId: W.B, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
            expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
            status: 'active', activeKey: `${W.B}:${W.R1}`,
        });
        fake.setTable('orgMember', fake.rows('orgMember').filter((m) => m.userId !== W.B));
        await runAiRuntimeMaintenance(deps);
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ status: 'revoked', revokedReason: 'member_left' });
    });
});

describe('Q14 a = A : délais awaiting_* réglables par l’org (09 §3, L03c)', () => {
    const HOUR = 3_600_000;
    const s = (id: string) => fake.rows('aiChatSession').find((r) => r.id === id)!;
    const setLimits = (orgId: string, limits: Record<string, unknown>) => {
        fake.rows('organization').find((o) => o.id === orgId)!.activeModules = { ai: true, aiConfig: { runtime: { enabled: true, limits } } };
    };

    beforeEach(() => {
        // Politique RÉELLEMENT lue dans activeModules.aiConfig (pas la politique fixe des tests de L03).
        deps = { ...deps, readPolicy: async (aiConfig) => readOrgRuntimePolicy(aiConfig) };
        for (const [id, orgId, status] of [['c1', W.O1, 'awaiting_confirmation'], ['u1', W.O1, 'awaiting_user'], ['k1', W.O1, 'awaiting_key'], ['c2', W.O2, 'awaiting_confirmation'], ['k2', W.O2, 'awaiting_key']] as const) {
            fake.seed('aiChatSession', {
                id, userId: W.A, orgId, regime: 'runtime', status, statusChangedAt: new Date(fake.now().getTime() - 2 * HOUR),
                ...(status === 'awaiting_key' ? { awaitingKey: 'thread:t' } : {}),
            });
        }
    });

    test('délais abaissés par l’org : appliqués à SES conversations seulement', async () => {
        setLimits(W.O1, { confirmationTimeoutSecs: 3_600, keyTimeoutSecs: 7_200 });
        await runAiRuntimeMaintenance(deps);
        expect(['c1', 'u1', 'k1', 'c2', 'k2'].map((id) => [id, s(id).status, s(id).lastErrorCode ?? null])).toEqual([
            ['c1', 'failed', 'confirmation_timeout'],
            ['u1', 'failed', 'confirmation_timeout'],
            ['k1', 'awaiting_key', null], // 2 h écoulées, délai 2 h : pas encore (comparaison stricte)
            ['c2', 'awaiting_confirmation', null],
            ['k2', 'awaiting_key', null],
        ]);
        fake.advance(1);
        await runAiRuntimeMaintenance(deps);
        expect(s('k1')).toMatchObject({ status: 'failed', lastErrorCode: 'key_timeout' });
    });

    test('abaissables seulement : une valeur au-dessus de 7 jours est ramenée à 7 jours', async () => {
        setLimits(W.O1, { confirmationTimeoutSecs: 30 * 86_400, keyTimeoutSecs: 0 });
        expect(readOrgRuntimePolicy({ runtime: { limits: { confirmationTimeoutSecs: 30 * 86_400, keyTimeoutSecs: 0 } } }).limits).toMatchObject({
            confirmationTimeoutSecs: 604_800, keyTimeoutSecs: 604_800,
        });
        fake.advance(WAIT_TIMEOUT_MS - 2 * HOUR - 1);
        await runAiRuntimeMaintenance(deps);
        expect(s('c1').status).toBe('awaiting_confirmation');
        fake.advance(2);
        await runAiRuntimeMaintenance(deps);
        expect(s('c1')).toMatchObject({ status: 'failed', lastErrorCode: 'confirmation_timeout' });
    });

    test('Q19 : plancher d’1 h à l’écriture (normalisation) — valeur plus basse ramenée à 1 h', () => {
        expect(readOrgRuntimePolicy({ runtime: { limits: { confirmationTimeoutSecs: 1, keyTimeoutSecs: 3_599 } } }).limits).toMatchObject({
            confirmationTimeoutSecs: 3_600, keyTimeoutSecs: 3_600,
        });
        expect(readOrgRuntimePolicy({ runtime: { limits: { confirmationTimeoutSecs: 3_601, keyTimeoutSecs: 7_200 } } }).limits).toMatchObject({
            confirmationTimeoutSecs: 3_601, keyTimeoutSecs: 7_200,
        });
    });

    test('Q19 : plancher d’1 h à l’application — une valeur plus basse déjà en base ne fait rien échouer avant 1 h', async () => {
        // Politique lue SANS normalisation (ancienne valeur stockée, lecteur remplacé) : 60 s.
        deps = {
            ...deps,
            readPolicy: async () => ({ ...readOrgRuntimePolicy({ runtime: { enabled: true } }), limits: { ...readOrgRuntimePolicy({}).limits, confirmationTimeoutSecs: 60, keyTimeoutSecs: 1 } }),
        };
        fake.seed('aiChatSession', { id: 'q1', userId: W.A, orgId: W.O1, regime: 'runtime', status: 'awaiting_user', statusChangedAt: new Date(fake.now().getTime() - 30 * 60_000) });
        fake.seed('aiChatSession', { id: 'q2', userId: W.A, orgId: W.O1, regime: 'runtime', status: 'awaiting_key', awaitingKey: 'thread:t', statusChangedAt: new Date(fake.now().getTime() - 30 * 60_000) });
        await runAiRuntimeMaintenance(deps);
        expect([s('q1').status, s('q2').status]).toEqual(['awaiting_user', 'awaiting_key']);
        // Les conversations en attente depuis 2 h (beforeEach) échouent : le plancher est 1 h, pas 7 jours.
        expect(s('c1')).toMatchObject({ status: 'failed', lastErrorCode: 'confirmation_timeout' });
        fake.advance(30 * 60_000 + 1);
        await runAiRuntimeMaintenance(deps);
        expect([s('q1').lastErrorCode, s('q2').lastErrorCode]).toEqual(['confirmation_timeout', 'key_timeout']);
    });

    test('politique illisible : défaut de 7 jours, jamais plus long ni d’échec de la passe', async () => {
        deps = { ...deps, readPolicy: async () => { throw new Error('boom'); } };
        await runAiRuntimeMaintenance(deps);
        expect(s('c1').status).toBe('awaiting_confirmation');
    });
});

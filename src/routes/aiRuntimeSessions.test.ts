import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type Recorded, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { inboxDepositLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { createAiRuntimeSessionsRouter } from './aiRuntimeSessions.js';

// Bascule local ↔ runtime, clé de conversation, boîte de réception côté utilisateur
// (synco_ai_runtime/docs/plan/03 §6, 04 §5, 05 §6.2, 08 §2-§3) — sans base.

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;
const D1 = 'deleg-a';
const as = (u: string) => ({ 'x-test-user': u });
const base = (s: string, org: string = W.O1) => `${server.url}/api/orgs/${org}/ai/sessions/${s}`;

function switchBody(sessionId: string, overrides: Record<string, unknown> = {}) {
    return {
        runtimeId: W.R1,
        delegationId: D1,
        baseRev: 0,
        messages: [encMessage('m1'), encMessage('m2', 'assistant')],
        title: gcm1('titre'),
        convKey: { encryptedKey: 'rsa-oaep-ck', commitment: 'c', signature: 's' },
        convEntry: { kind: 'conv', ref: sessionId, version: 1, ciphertext: sre1(sessionId) },
        ...overrides,
    };
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    inboxDepositLimiter.reset();
    fake.seed('aiRuntimeDelegation', {
        id: D1, userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
        expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
        status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    fake.seed('aiChatSession', { id: 'legacy-server', userId: W.A, orgId: W.O1, messages: JSON.stringify([{ id: 'x', role: 'user', content: 'clair', createdAt: 'x' }]) });
    fake.seed('aiChatSession', { id: 'legacy-gateway', userId: W.A, orgId: W.O1, encryptionScheme: 'gateway-aes-gcm-v1' });
    fake.seed('aiChatSession', { id: 'busy-server', userId: W.A, orgId: W.O1, status: 'awaiting_confirmation' });
    fake.seed('aiChatSession', { id: 'odd-scheme', userId: W.A, orgId: W.O1, encryptionScheme: 'something-else' });
    fake.seed('aiChatSession', { id: 'conv-b', userId: W.B, orgId: W.O1 });
    const t = makeTestDeps(fake);
    recorded = t.recorded;
    server = await startUserApp([['/api/orgs/:orgId/ai/sessions/:sessionId', createAiRuntimeSessionsRouter(t.deps)]]);
});

afterEach(async () => {
    await server.close();
});

const session = (id: string) => fake.rows('aiChatSession').find((s) => s.id === id)!;

describe('bascule vers le runtime (04 §5)', () => {
    test.each([['legacy-server', null], ['legacy-gateway', 'gateway-aes-gcm-v1']])(
        'ancienne conversation %s : historique réécrit, CK, entrée conv, autorisation, tout en une requête',
        async (id) => {
            const r = await call(base(id) + '/switch-to-runtime', 'POST', as(W.A), switchBody(id));
            expect(r.status).toBe(200);
            const body = r.body as { authId: string; rev: number };
            expect(r.body).toMatchObject({ sessionId: id, regime: 'runtime', status: 'idle', rev: 1, runtimeId: W.R1, encryptionScheme: 'conv-gcm1-v1' });
            expect(session(id)).toMatchObject({ regime: 'runtime', runtimeId: W.R1, encryptionScheme: 'conv-gcm1-v1', rev: 1, leaseEpoch: 1 });
            expect(JSON.parse(String(session(id).messages))).toHaveLength(2);
            expect(fake.rows('aiConversationKey')).toEqual([expect.objectContaining({ sessionId: id, userId: W.A, creatorId: W.A, encryptedKey: 'rsa-oaep-ck' })]);
            expect(fake.rows('aiRuntimeDelegationEntry')).toEqual([expect.objectContaining({ delegationId: D1, kind: 'conv', ref: id })]);
            expect(fake.rows('aiSessionAuthorization')).toEqual([expect.objectContaining({ id: body.authId, activeSessionId: id, delegationId: D1 })]);
            expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'conversation.authorized', sessionId: id, userId: W.A, authId: body.authId } });
            expect(fake.rows('aiChatSessionEvent').map((e) => e.type)).toContain('switch_to_runtime');
        },
    );

    test("un membre ne peut pas basculer la conversation d'un autre", async () => {
        const r = await call(base('conv-b') + '/switch-to-runtime', 'POST', as(W.A), switchBody('conv-b'));
        expect(r).toEqual({ status: 404, body: { error: 'not_found' } });
        expect(session('conv-b').regime).toBeNull();
        expect(fake.rows('aiSessionAuthorization')).toHaveLength(0);
    });

    test("B ne peut pas utiliser la délégation de A", async () => {
        const r = await call(base('conv-b') + '/switch-to-runtime', 'POST', as(W.B), switchBody('conv-b'));
        expect(r.body).toEqual({ error: 'not_found' });
        expect(session('conv-b').regime).toBeNull();
    });

    test('tout ou rien : un échec DANS la transaction (après la bascule de la ligne) ne laisse aucune trace', async () => {
        // La pré-vérification ne voit pas de CK ; une CK concurrente apparaît au début de la
        // transaction : la création de la clé échoue APRÈS l'updateMany de la conversation.
        fake.beforeTransaction = (db) => {
            db.seed('aiConversationKey', { sessionId: 'legacy-server', userId: W.A, encryptedKey: 'concurrente' });
        };
        const r = await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'));
        expect(r.status).toBe(409);
        expect(session('legacy-server')).toMatchObject({ regime: null, encryptionScheme: null, rev: 0, leaseEpoch: 0, runtimeId: null });
        expect(fake.rows('aiConversationKey').map((k) => k.encryptedKey)).toEqual(['concurrente']);
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
        expect(fake.rows('aiSessionAuthorization')).toHaveLength(0);
        expect(fake.rows('aiChatSessionEvent')).toHaveLength(0);
        expect(recorded.notifications).toHaveLength(0);
    });

    test('M1 : délégation révoquée entre la pré-vérification et la transaction → aucune autorisation créée', async () => {
        fake.beforeTransaction = (db) => {
            Object.assign(db.rows('aiRuntimeDelegation')[0], { status: 'revoked', activeKey: null });
        };
        const r = await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'));
        expect(r.body).toEqual({ error: 'delegation_revoked' });
        expect(session('legacy-server').regime).toBeNull();
        expect(fake.rows('aiSessionAuthorization')).toHaveLength(0);
    });

    test('refus : régime server en attente, schéma inconnu, déjà runtime, clair dans l’historique, mauvais ref', async () => {
        expect((await call(base('busy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('busy-server'))).body).toEqual({ error: 'session_busy' });
        expect((await call(base('odd-scheme') + '/switch-to-runtime', 'POST', as(W.A), switchBody('odd-scheme'))).body).toEqual({ error: 'encryption_scheme_conflict' });
        const plain = switchBody('legacy-server', { messages: [{ id: 'x', role: 'user', content: 'clair', createdAt: 'x' }] });
        expect((await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), plain)).body).toEqual({ error: 'invalid_body' });
        expect((await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-gateway'))).body).toEqual({ error: 'invalid_body' });
        await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'));
        expect((await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server', { baseRev: 1 }))).body).toEqual({ error: 'already_runtime' });
    });

    test('délégation révoquée ou expirée, runtime d’une autre org', async () => {
        expect((await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server', { runtimeId: W.R2 }))).body).toEqual({ error: 'runtime_unavailable' });
        fake.rows('aiRuntimeDelegation')[0].expiresAt = new Date(fake.now().getTime() - 1);
        expect((await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'))).body).toEqual({ error: 'delegation_expired' });
        Object.assign(fake.rows('aiRuntimeDelegation')[0], { status: 'revoked' });
        expect((await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'))).body).toEqual({ error: 'delegation_revoked' });
    });

    test('retour en local puis de nouveau au runtime : CK conservée, schéma jamais régressé', async () => {
        await call(base('legacy-gateway') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-gateway'));
        const back = await call(base('legacy-gateway') + '/switch-to-local', 'POST', as(W.A));
        expect(back.body).toEqual({ sessionId: 'legacy-gateway', regime: 'client', status: 'idle' });
        expect(session('legacy-gateway')).toMatchObject({ regime: 'client', runtimeId: null, encryptionScheme: 'conv-gcm1-v1', leaseEpoch: 2 });
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
        expect(fake.rows('aiSessionAuthorization')[0]).toMatchObject({ activeSessionId: null, revokedReason: 'switched_to_local' });
        expect(recorded.notifications.map((n) => n.event.type)).toContain('conversation.revoked');
        // retour : pas de nouvelle convKey nécessaire
        const again = await call(base('legacy-gateway') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-gateway', { baseRev: 1, convKey: undefined }));
        expect(again.status).toBe(200);
        expect(fake.rows('aiConversationKey')).toHaveLength(1);
        expect(fake.rows('aiSessionAuthorization').filter((a) => a.activeSessionId)).toHaveLength(1);
        expect((await call(base('legacy-server') + '/switch-to-local', 'POST', as(W.A))).body).toEqual({ error: 'not_runtime' });
    });
});

describe('clé de conversation (03 §6.2)', () => {
    test('propriétaire seulement', async () => {
        await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'));
        const r = await call(base('legacy-server') + '/key', 'GET', as(W.A));
        expect(r.body).toEqual({ encryptedKey: 'rsa-oaep-ck', version: 1, creatorId: W.A, commitment: 'c', signature: 's', envelopeCtxVersion: null });
        expect((await call(base('legacy-server') + '/key', 'GET', as(W.B))).status).toBe(404);
    });
});

describe('boîte de réception par l’API (05 §6.2, 08 §2)', () => {
    beforeEach(async () => {
        await call(base('legacy-server') + '/switch-to-runtime', 'POST', as(W.A), switchBody('legacy-server'));
    });
    const msg = (id: string) => ({ t: 'message', id, content: gcm1(id), createdAt: '2026-11-18T10:00:00Z' });

    test('message : idle → queued, réveil du runtime, idempotent', async () => {
        const r = await call(base('legacy-server') + '/inbox', 'POST', as(W.A), msg('u1'));
        expect(r).toEqual({ status: 201, body: { id: 'u1', status: 'queued' } });
        const authId = String(fake.rows('aiSessionAuthorization')[0].id);
        expect(recorded.notifications).toContainEqual({ runtimeId: W.R1, event: { type: 'conversation.wake', sessionId: 'legacy-server', authId, reason: 'inbox' } });
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.A), msg('u1'))).status).toBe(200);
        expect(fake.rows('aiChatInboxItem')).toHaveLength(1);
    });

    test('décisions selon l’état : confirm sur awaiting_confirmation, cancel sur queued', async () => {
        session('legacy-server').status = 'awaiting_confirmation';
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.A), { t: 'confirm', toolCallId: 'call_1', decision: 'accept' })).body)
            .toEqual({ id: 'confirm:call_1', status: 'queued' });
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.A), { t: 'answer', toolCallId: 'call_2', value: gcm1('v') })).body)
            .toEqual({ id: 'answer:call_2', status: 'queued' });
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.A), { t: 'cancel', id: 'k1' })).body)
            .toEqual({ id: 'cancel:k1', status: 'cancelled' });
    });

    test('un autre membre ne dépose rien ; conversation locale refusée ; clair refusé', async () => {
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.B), msg('x'))).status).toBe(404);
        expect((await call(base('legacy-gateway') + '/inbox', 'POST', as(W.A), msg('x'))).body).toEqual({ error: 'not_runtime' });
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.A), { t: 'message', id: 'x', content: 'clair', createdAt: 'x' })).body)
            .toEqual({ error: 'invalid_body' });
    });

    test('au plus 100 éléments non consommés', async () => {
        for (let i = 0; i < 100; i++) fake.seed('aiChatInboxItem', { id: `i${i}`, sessionId: 'legacy-server', kind: 'message', payload: '{}', source: 'api' });
        expect((await call(base('legacy-server') + '/inbox', 'POST', as(W.A), msg('trop'))).body).toEqual({ error: 'inbox_full' });
    });
});

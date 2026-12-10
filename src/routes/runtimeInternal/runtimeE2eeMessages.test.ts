import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, call, makeTestDeps, startChannelApp, type Recorded, type TestDepsOptions, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { checkTargetedCall, type TargetedCall } from '@/services/aiRuntime/actionPlanExec.js';
import type { ActionRow } from '@/services/aiRuntime/actionPlanState.js';
import { targetDigest } from '@/services/aiRuntime/textDeclaration.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// Canal du runtime, messages et membres écrits en mode autonome (04 §4.3, compléments de L00i ; 12 §4.2, §4.3,
// §8.4 point 6, §10.7 ; L15-rt). Services du socket remplacés par un enregistreur (conversationTestApp.ts) ; tout le
// reste (porte d'outil, autonomie, portée, verrou du plan, td) est le VRAI code des routes.

const VECTORS = join(import.meta.dir, '../../../tests/vectors/action-plan');
const planKinds = JSON.parse(readFileSync(join(VECTORS, 'plan-kinds.json'), 'utf8'));
const textDecl = JSON.parse(readFileSync(join(VECTORS, 'text-declaration.json'), 'utf8'));

const DA = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const DB_ = 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e';
const DAY = 86_400_000;
const TD: string = textDecl.declarationCases[0].segment;
const TD_OTHER: string = textDecl.declarationCases[1].segment;
/** Déclarations de `message.edit` (salon fixé, puis message venu par `argsRefs`). */
const TD_EDIT: string = textDecl.declarationCases[2].segment;
const TD_EDIT_REFS: string = textDecl.declarationCases[3].segment;
const CMID = '5f1e2d3c-4b5a-4968-8776-655443322110';
const ivOf = (o: { author?: string; rev?: number; td?: string | null; cmid?: string } = {}) => {
    const base = `m3.AAECAwQFBgcICQoL.${o.cmid ?? CMID}.${o.author ?? `rt1:${DA}`}.c2lnbmF0dXJl.${o.rev ?? 0}`;
    const td = o.td === undefined ? TD : o.td;
    return td ? `${base}.${td}` : base;
};

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;

async function start(options: TestDepsOptions = {}): Promise<void> {
    const t = makeTestDeps(fake, { featurePolicy: allowAutonomy, ...options });
    recorded = t.recorded;
    server = await startChannelApp([createRuntimeConversationsRouter(t.deps), createRuntimeE2eeRouter(t.deps)]);
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const exp = new Date(fake.now().getTime() + DAY);
    for (const [id, userId, mode] of [[DA, W.A, 'auto'], [DB_, W.B, 'plan']] as const) {
        fake.seed('aiRuntimeDelegation', {
            mandateVersion: 2, mode, id, userId, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: exp,
            wrap: `srd1.${id}.x`, mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${userId}:${W.R1}`,
        });
    }
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'thread', ref: W.T1, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'thread', ref: W.T3, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    for (const [id, userId, delegationId, authId] of [['conv-a', W.A, DA, 'auth-a'], ['conv-b', W.B, DB_, 'auth-b']] as const) {
        fake.seed('aiChatSession', {
            id, userId, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
        });
        fake.seed('aiSessionAuthorization', { id: authId, sessionId: id, activeSessionId: id, userId, orgId: W.O1, runtimeId: W.R1, delegationId, expiresAt: exp });
    }
    await start();
});

afterEach(async () => {
    await server.close();
});

const url = (p: string) => `${server.url}/api/runtime/v1${p}`;
const headers = (authId: string) => ({ 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': authId });
const A = headers('auth-a');

async function lease(sessionId = 'conv-a', h = A): Promise<number> {
    const r = await call(url(`/conversations/${sessionId}/lease`), 'POST', h, {});
    return (r.body as { leaseEpoch: number }).leaseEpoch;
}

interface SeedAction { n: number; digest?: string; td?: string | null; after?: number[]; state?: string; output?: unknown; executor?: string }

function seedPlan(actions: SeedAction[], sessionId = 'conv-a', authId = 'auth-a', userId: string = W.A): void {
    const digests: Record<string, string> = {};
    for (const a of actions) if (a.digest) digests[String(a.n)] = a.digest;
    fake.seed('aiActionPlan', {
        id: 'plan-1', sessionId, userId, orgId: W.O1, toolCallId: 'call_7', authId, runtimeId: W.R1, status: 'accepted', actionCount: actions.length,
        serverDigests: digests, devicePhases: 0, agentPhases: 0, createdAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY), decidedAt: fake.now(),
    });
    for (const a of actions) {
        fake.seed('aiActionPlanAction', {
            planId: 'plan-1', n: a.n, executor: a.executor ?? 'agent', after: a.after ?? [], accepted: true, state: a.state ?? 'pending',
            output: a.output ?? null, textDeclaration: a.td === undefined ? TD : a.td,
        });
    }
}

const action = (n: number) => fake.rows('aiActionPlanAction').find((a) => a.n === n)!;
const plan = (n = 1) => ({ planId: 'plan-1', n });
const SEND_DIGEST = targetDigest('message.send', { threadId: W.T1 });

function sendBody(epoch: number, extra: Record<string, unknown> = {}) {
    return { leaseEpoch: epoch, content: 'Y2hpZmZyZQ==', iv: ivOf(), plan: plan(), target: { threadId: W.T1 }, ...extra };
}

describe('POST /e2ee/threads/:threadId/messages — message m3 rt1: d’une action de plan', () => {
    test('cible et déclaration conformes : écrit par le service du socket, action done, sortie { id, threadId }', async () => {
        // Une action d'appareil encore à faire garde le plan ouvert (les sorties s'effacent à la clôture, PC56).
        seedPlan([{ n: 1, digest: SEND_DIGEST }, { n: 2, executor: 'device', td: null }]);
        const epoch = await lease();
        const r = await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch, { references: [{ type: 'user', id: W.B }] }));
        expect(r.status).toBe(201);
        const out = r.body as { id: string; threadId: string };
        expect(out.threadId).toBe(W.T1);
        expect(recorded.messageWrites).toHaveLength(1);
        expect(recorded.messageWrites[0]).toMatchObject({ op: 'send', userId: W.A, input: { threadId: W.T1, iv: ivOf(), references: [{ type: 'user', id: W.B }] } });
        expect(action(1).state).toBe('done');
        expect(action(1).output).toEqual({ id: out.id, threadId: W.T1 });
        expect(fake.rows('aiActionPlan')[0].status).toBe('executing');
    });

    test('une seule exécution par (planId, n) : rejeu et appels concurrents refusés, un seul message', async () => {
        seedPlan([{ n: 1, digest: SEND_DIGEST }, { n: 2, executor: 'device', td: null }]);
        const epoch = await lease();
        const [a, b] = await Promise.all([
            call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch)),
            call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch)),
        ]);
        expect([a.status, b.status].sort()).toEqual([201, 409]);
        const again = await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch));
        expect(again.status).toBe(409);
        expect(again.body).toEqual({ error: 'action_state_conflict' });
        expect(recorded.messageWrites).toHaveLength(1);
    });

    test('verrou de cible (12 §8.4 point 6) : autre salon, réponse ajoutée, cible annoncée fausse → 403, rien n’est écrit', async () => {
        seedPlan([{ n: 1, digest: SEND_DIGEST }]);
        fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'thread', ref: W.T2, version: 1, ciphertext: sre1(), writtenBy: 'client' });
        const epoch = await lease();
        const replyTo = String(fake.rows('message').find((m) => m.threadId === W.T1)!.id);
        const cases: Array<[string, Record<string, unknown>]> = [
            // Salon de la route différent de la cible acceptée.
            [`/e2ee/threads/${W.T2}/messages`, sendBody(epoch)],
            // Réponse ajoutée par le runtime.
            [`/e2ee/threads/${W.T1}/messages`, sendBody(epoch, { replyToId: replyTo })],
            // Cible annoncée qui n'est pas celle du condensat.
            [`/e2ee/threads/${W.T2}/messages`, sendBody(epoch, { target: { threadId: W.T2 } })],
            // `refs` sans `argsRefs`.
            [`/e2ee/threads/${W.T1}/messages`, sendBody(epoch, { refs: { replyTo } })],
        ];
        for (const [path, body] of cases) {
            const r = await call(url(path), 'POST', A, body);
            expect(r.body).toEqual({ error: 'action_not_accepted' });
        }
        expect(recorded.messageWrites).toHaveLength(0);
        expect(action(1).state).toBe('pending');
    });

    test('déclaration du texte (12 §10.7) : absente ou différente → 403 ; auteur non rt1: de l’autorisation → 400', async () => {
        seedPlan([{ n: 1, digest: SEND_DIGEST }]);
        const epoch = await lease();
        const post = (iv: string) => call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch, { iv }));
        expect((await post(ivOf({ td: null }))).body).toEqual({ error: 'action_not_accepted' });
        expect((await post(ivOf({ td: TD_OTHER }))).body).toEqual({ error: 'action_not_accepted' });
        expect((await post(ivOf({ author: 'ai', td: null }))).body).toEqual({ error: 'invalid_body' });
        expect((await post(ivOf({ author: `rt1:${DB_}` }))).body).toEqual({ error: 'invalid_body' });
        expect((await post('m2.AAECAwQFBgcICQoL.c1.c2ln')).body).toEqual({ error: 'invalid_body' });
        // Aucune déclaration rangée pour l'action : même un td bien formé est refusé.
        fake.rows('aiActionPlanAction')[0].textDeclaration = null;
        expect((await post(ivOf())).body).toEqual({ error: 'action_not_accepted' });
        expect(recorded.messageWrites).toHaveLength(0);
        expect(action(1).state).toBe('pending');
    });

    test('M6 : action dont la déclaration rangée est d’un autre kind (message.edit) → 403 ; envoi en révision ≠ 0 → 400', async () => {
        // Condensat d'envoi, mais déclaration rangée d'une modification, recopiée telle quelle dans l'iv.
        seedPlan([{ n: 1, digest: SEND_DIGEST, td: TD_EDIT }]);
        const epoch = await lease();
        const post = (iv: string) => call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch, { iv }));
        expect((await post(ivOf({ td: TD_EDIT }))).body).toEqual({ error: 'action_not_accepted' });
        action(1).textDeclaration = TD;
        expect((await post(ivOf({ rev: 1 }))).body).toEqual({ error: 'invalid_body' });
        expect(recorded.messageWrites).toHaveLength(0);
        expect(action(1).state).toBe('pending');
    });

    test('portée et mode : hors délégation, autre org, plan absent, délégation plan, outil refusé, bail', async () => {
        seedPlan([{ n: 1, digest: SEND_DIGEST }]);
        const epoch = await lease();
        expect((await call(url(`/e2ee/threads/${W.T2}/messages`), 'POST', A, sendBody(epoch, { target: { threadId: W.T2 } }))).body).toEqual({ error: 'key_not_delegated' });
        expect((await call(url(`/e2ee/threads/${W.T3}/messages`), 'POST', A, sendBody(epoch, { target: { threadId: W.T3 } }))).body).toEqual({ error: 'out_of_scope' });
        const { plan: _p, ...noPlan } = sendBody(epoch);
        expect((await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, noPlan)).body).toEqual({ error: 'invalid_body' });
        expect((await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch + 1))).body).toEqual({ error: 'lease_conflict' });
        fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!.mode = 'plan';
        expect((await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch))).body).toEqual({ error: 'autonomy_required' });
        fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!.mode = 'auto';
        await server.close();
        await start({ policy: { toolPolicy: { send_message: 'deny' } } });
        expect((await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch))).body).toEqual({ error: 'tool_denied_by_policy' });
        expect(recorded.messageWrites).toHaveLength(0);
        expect(action(1).state).toBe('pending');
    });

    test('refus du service du socket (écriture interdite) : 403, action failed', async () => {
        await server.close();
        await start({ writeFailureStatus: 403 });
        seedPlan([{ n: 1, digest: SEND_DIGEST }]);
        const epoch = await lease();
        expect((await call(url(`/e2ee/threads/${W.T1}/messages`), 'POST', A, sendBody(epoch))).body).toEqual({ error: 'forbidden' });
        expect(action(1).state).toBe('failed');
    });
});

describe('PATCH /e2ee/messages/:messageId — révision rt1: d’un message de l’agent autonome', () => {
    const seedAgentMessage = (iv = ivOf(), senderId: string = W.A) =>
        String(fake.seed('message', { threadId: W.T1, senderId, content: 'x', nonce: 'n', iv, replyToId: null, edited: false }).id);
    const editBody = (epoch: number, target: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
        ({ leaseEpoch: epoch, content: 'djI=', iv: ivOf({ rev: 1, td: TD_EDIT }), plan: plan(), target, ...extra });

    test('même clientMsgId, rev + 1, td rangé : modifié, action done', async () => {
        const id = seedAgentMessage();
        seedPlan([{ n: 1, digest: targetDigest('message.edit', { messageId: id }), td: TD_EDIT }]);
        const epoch = await lease();
        const r = await call(url(`/e2ee/messages/${id}`), 'PATCH', A, editBody(epoch, { messageId: id }));
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ id, threadId: W.T1 });
        expect(fake.rows('message').find((m) => m.id === id)!.iv).toBe(ivOf({ rev: 1, td: TD_EDIT }));
        expect(action(1).state).toBe('done');
    });

    test('message écrit à la main, ou par une autre délégation : 409 not_agent_message, action failed', async () => {
        const human = seedAgentMessage('m2.AAECAwQFBgcICQoL.c1.c2ln');
        seedPlan([{ n: 1, digest: targetDigest('message.edit', { messageId: human }), td: TD_EDIT }]);
        const epoch = await lease();
        expect((await call(url(`/e2ee/messages/${human}`), 'PATCH', A, editBody(epoch, { messageId: human }))).body).toEqual({ error: 'not_agent_message' });
        expect(action(1).state).toBe('failed');
        expect(recorded.messageWrites).toHaveLength(0);
    });

    test('rev non consécutive ou autre clientMsgId : refusé, rien n’est écrit', async () => {
        const id = seedAgentMessage();
        seedPlan([{ n: 1, digest: targetDigest('message.edit', { messageId: id }), td: TD_EDIT }]);
        const epoch = await lease();
        expect((await call(url(`/e2ee/messages/${id}`), 'PATCH', A, editBody(epoch, { messageId: id }, { iv: ivOf({ rev: 2, td: TD_EDIT }) }))).body).toEqual({ error: 'invalid_body' });
        expect(recorded.messageWrites).toHaveLength(0);
    });

    test('M6 : action de modification dont la déclaration rangée est un message.send → 403, rien n’est écrit', async () => {
        const id = seedAgentMessage();
        seedPlan([{ n: 1, digest: targetDigest('message.edit', { messageId: id }), td: TD }]);
        const epoch = await lease();
        expect((await call(url(`/e2ee/messages/${id}`), 'PATCH', A, editBody(epoch, { messageId: id }, { iv: ivOf({ rev: 1 }) }))).body)
            .toEqual({ error: 'action_not_accepted' });
        expect(recorded.messageWrites).toHaveLength(0);
        expect(action(1).state).toBe('pending');
    });

    test('M1 : révision concurrente écrite entre la lecture et l’écriture → rev_conflict, la première reste, action failed', async () => {
        const id = seedAgentMessage();
        seedPlan([{ n: 1, digest: targetDigest('message.edit', { messageId: id }), td: TD_EDIT }]);
        const concurrent = ivOf({ rev: 1, cmid: CMID, td: TD_EDIT }).replace('AAECAwQFBgcICQoL', 'CwoJCAcGBQQDAgEA');
        await server.close();
        await start({ beforeEdit: (input) => { fake.rows('message').find((m) => m.id === input.id)!.iv = concurrent; } });
        const epoch = await lease();
        expect((await call(url(`/e2ee/messages/${id}`), 'PATCH', A, editBody(epoch, { messageId: id }))).body).toEqual({ error: 'rev_conflict' });
        expect(fake.rows('message').find((m) => m.id === id)!.iv).toBe(concurrent);
        expect(recorded.messageWrites[0]!.input.expectedIv).toBe(ivOf());
        expect(action(1).state).toBe('failed');
    });

    test('M4 : message d’un salon de l’org sans accès → out_of_scope, comme un message inconnu (aucun oracle)', async () => {
        const hidden = String(fake.rows('message').find((m) => m.threadId === W.TP)!.id);
        seedPlan([{ n: 1, digest: targetDigest('message.edit', { messageId: hidden }), td: TD_EDIT }]);
        const epoch = await lease();
        const patch = (id: string) => call(url(`/e2ee/messages/${id}`), 'PATCH', A, editBody(epoch, { messageId: id }));
        const unknown = await patch('cm3inconnu000000000000001');
        const noAccess = await patch(hidden);
        expect(noAccess.status).toBe(unknown.status);
        expect(noAccess.body).toEqual(unknown.body);
        expect(noAccess.body).toEqual({ error: 'out_of_scope' });
        expect(recorded.messageWrites).toHaveLength(0);
    });

    test('message venu par argsRefs : refs = sortie enregistrée, sinon 403', async () => {
        const id = seedAgentMessage();
        const refsDigest = targetDigest('message.edit', {}, { messageId: '$1.id' });
        seedPlan([
            { n: 1, digest: SEND_DIGEST, state: 'done', output: { id, threadId: W.T1 } },
            { n: 2, digest: refsDigest, after: [1], td: TD_EDIT_REFS },
        ]);
        const epoch = await lease();
        const body = (refs: Record<string, string>) => ({ ...editBody(epoch, {}, { iv: ivOf({ rev: 1, td: TD_EDIT_REFS }) }), plan: plan(2), argsRefs: { messageId: '$1.id' }, refs });
        const other = seedAgentMessage();
        expect((await call(url(`/e2ee/messages/${other}`), 'PATCH', A, body({ messageId: other }))).body).toEqual({ error: 'action_not_accepted' });
        expect((await call(url(`/e2ee/messages/${id}`), 'PATCH', A, body({ messageId: id }))).status).toBe(200);
        expect(action(2).state).toBe('done');
    });
});

describe('POST /e2ee/threads/:threadId/members — accès à un salon, clés scellées par le worker', () => {
    const USERS = [W.B, W.C].sort();
    const members = [{ userId: W.C, encryptedKey: 'k-c' }, { userId: W.B, encryptedKey: 'k-b' }];
    const own = () => fake.rows('threadKey').find((k) => k.threadId === W.T1 && k.userId === W.A)!;
    async function seedAdd(): Promise<{ leaseEpoch: number; members: typeof members; plan: { planId: string; n: number }; target: Record<string, unknown> }> {
        seedPlan([{ n: 1, digest: targetDigest('thread.add_members', { threadId: W.T1, userIds: USERS }), td: null }, { n: 2, executor: 'device', td: null }]);
        return { leaseEpoch: await lease(), members, plan: plan(), target: { threadId: W.T1, userIds: USERS } };
    }

    test('membres égaux à la cible (ensemble) : enveloppe FC4 COMPLÈTE recopiée, creatorId d’un AUTRE créateur compris (PC109)', async () => {
        Object.assign(own(), { creatorId: W.C, commitment: 'Y29tbWl0', signature: 'c2lnbg==' });
        const body = await seedAdd();
        // Membre ajouté en plus par le runtime : refusé.
        const extra = { ...body, members: [...members, { userId: W.A, encryptedKey: 'k-a' }] };
        expect((await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, extra)).body).toEqual({ error: 'action_not_accepted' });
        const r = await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, body);
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ threadId: W.T1, added: 2 });
        // La signature reste attribuée à son vrai créateur, jamais à l'utilisateur.
        expect(recorded.memberAdds[0]!.input.keys).toEqual([
            { userId: W.C, encryptedKey: 'k-c', creatorId: W.C, commitment: 'Y29tbWl0', signature: 'c2lnbg==' },
            { userId: W.B, encryptedKey: 'k-b', creatorId: W.C, commitment: 'Y29tbWl0', signature: 'c2lnbg==' },
        ]);
        expect(action(1).output).toEqual({ threadId: W.T1 });
        // `commitment` / `signature` / `creatorId` venus du runtime : champs inconnus.
        for (const forged of [{ commitment: 'x' }, { creatorId: W.A }]) {
            const b = { ...body, members: [{ userId: W.B, encryptedKey: 'k', ...forged }] };
            expect((await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, b)).body).toEqual({ error: 'invalid_body' });
        }
    });

    test('ThreadKey de l’utilisateur signée par rt1:<d> (salon créé par le runtime) : creatorId rt1 et envelopeDelegationId recopiés', async () => {
        Object.assign(own(), { creatorId: `rt1:${DA}`, commitment: 'Y29tbWl0', signature: 'c2lnbg==', envelopeDelegationId: DA });
        const r = await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, await seedAdd());
        expect(r.status).toBe(200);
        const envelope = { creatorId: `rt1:${DA}`, commitment: 'Y29tbWl0', signature: 'c2lnbg==', envelopeDelegationId: DA };
        expect(recorded.memberAdds[0]!.input.keys).toEqual([
            { userId: W.C, encryptedKey: 'k-c', ...envelope },
            { userId: W.B, encryptedKey: 'k-b', ...envelope },
        ]);
    });

    test('sans enveloppe : clés sans enveloppe (creatorId laissé au service)', async () => {
        const r = await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, await seedAdd());
        expect(r.status).toBe(200);
        expect(recorded.memberAdds[0]!.input.keys).toEqual(members);
    });

    test('enveloppe réinitialisée (envelopeResetAt) : envelope_not_set, rien n’est ajouté, action failed', async () => {
        Object.assign(own(), { creatorId: `rt1:${DA}`, commitment: null, signature: null, envelopeResetAt: fake.now(), envelopeResetBy: W.B });
        expect((await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, await seedAdd())).body).toEqual({ error: 'envelope_not_set' });
        expect(recorded.memberAdds).toHaveLength(0);
        expect(action(1).state).toBe('failed');
    });

    test('enveloppe réinitialisée puis reposée (PC110) : recopiée normalement', async () => {
        Object.assign(own(), { creatorId: `rt1:${DA}`, commitment: 'Y29tbWl0', signature: 'c2lnbg==', envelopeDelegationId: DA, envelopeResetAt: fake.now(), envelopeResetBy: W.B });
        const r = await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, await seedAdd());
        expect(r.status).toBe(200);
        const envelope = { creatorId: `rt1:${DA}`, commitment: 'Y29tbWl0', signature: 'c2lnbg==', envelopeDelegationId: DA };
        expect(recorded.memberAdds[0]!.input.keys).toEqual(members.map((m) => ({ ...m, ...envelope })));
    });

    test('enveloppe signée sans créateur connu : envelope_not_set, rien n’est ajouté', async () => {
        Object.assign(own(), { creatorId: null, commitment: 'Y29tbWl0', signature: 'c2lnbg==', envelopeResetAt: null, envelopeResetBy: null });
        expect((await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, await seedAdd())).body).toEqual({ error: 'envelope_not_set' });
        expect(recorded.memberAdds).toHaveLength(0);
    });

    test('M6 : une action ciblée qui porte une déclaration de texte n’est pas un thread.add_members', async () => {
        const body = await seedAdd();
        action(1).textDeclaration = TD;
        expect((await call(url(`/e2ee/threads/${W.T1}/members`), 'POST', A, body)).body).toEqual({ error: 'action_not_accepted' });
        expect(recorded.memberAdds).toHaveLength(0);
        expect(action(1).state).toBe('pending');
    });
});

describe('Lectures W (catalogue §5.1)', () => {
    test('GET /e2ee/messages/:id : message, réponses bornées, authoredByRuntime ; hors org → out_of_scope', async () => {
        const agent = String(fake.seed('message', { threadId: W.T1, senderId: W.A, content: 'x', nonce: 'n', iv: ivOf(), replyToId: null, edited: false }).id);
        fake.advance(1);
        for (let i = 0; i < 3; i++) {
            fake.seed('message', { threadId: W.T1, senderId: W.B, content: `r${i}`, nonce: 'n', iv: null, replyToId: agent, edited: false });
            fake.advance(1);
        }
        await lease();
        const r = await call(url(`/e2ee/messages/${agent}?limit=2`), 'GET', A);
        expect(r.status).toBe(200);
        const body = r.body as { message: { id: string }; replies: Array<{ content: string }>; authoredByRuntime: boolean };
        expect(body.message.id).toBe(agent);
        expect(body.replies.map((x) => x.content)).toEqual(['r0', 'r1']);
        expect(body.authoredByRuntime).toBe(true);
        const human = String(fake.rows('message').find((m) => m.threadId === W.T1 && m.senderId === W.B && m.replyToId === null)!.id);
        expect(((await call(url(`/e2ee/messages/${human}`), 'GET', A)).body as { authoredByRuntime: boolean }).authoredByRuntime).toBe(false);
        const foreign = String(fake.rows('message').find((m) => m.threadId === W.T3)!.id);
        expect((await call(url(`/e2ee/messages/${foreign}`), 'GET', A)).body).toEqual({ error: 'out_of_scope' });
        expect((await call(url(`/e2ee/messages/${agent}?limit=51`), 'GET', A)).body).toEqual({ error: 'invalid_body' });
    });

    test('M4 : GET d’un message d’un salon de l’org sans accès → out_of_scope, comme un message inconnu', async () => {
        await lease();
        const hidden = String(fake.rows('message').find((m) => m.threadId === W.TP)!.id);
        const noAccess = await call(url(`/e2ee/messages/${hidden}`), 'GET', A);
        const unknown = await call(url('/e2ee/messages/cm3inconnu000000000000001'), 'GET', A);
        expect({ status: noAccess.status, body: noAccess.body }).toEqual({ status: unknown.status, body: unknown.body });
        expect(noAccess.body).toEqual({ error: 'out_of_scope' });
    });

    test('GET /e2ee/threads/:id/messages?after= : les suivants, dans l’ordre ; before et after exclusifs', async () => {
        await lease();
        const ids = fake.rows('message').filter((m) => m.threadId === W.T1).map((m) => String(m.id));
        const r = await call(url(`/e2ee/threads/${W.T1}/messages?after=${ids[0]}&limit=1`), 'GET', A);
        expect((r.body as { messages: Array<{ id: string }> }).messages.map((m) => m.id)).toEqual([ids[1]]);
        expect((await call(url(`/e2ee/threads/${W.T1}/messages?after=${ids[0]}&before=${ids[2]}`), 'GET', A)).body).toEqual({ error: 'invalid_body' });
    });
});

describe('vecteurs plan-kinds.json (targetDigests, targetLockCases)', () => {
    test('condensats de cible identiques à la crate et à l’app', () => {
        for (const c of planKinds.targetDigests) expect(targetDigest(c.input.kind, c.input.target, c.input.argsRefs)).toBe(c.sha256Hex);
    });
    test('verrou de cible rejoué par checkTargetedCall', () => {
        for (const c of planKinds.targetLockCases) {
            const outputs: Record<string, unknown> = c.recordedOutputs ?? {};
            const actions = Object.entries(outputs).map(([n, output]) => ({ n: Number(n), state: 'done', output } as unknown as ActionRow));
            const call: TargetedCall = { kind: c.call.kind, target: c.call.target, argsRefs: c.call.argsRefs, refs: c.call.refs, routeTarget: c.routeTarget };
            const after = Object.keys(outputs).map(Number);
            expect(checkTargetedCall(c.digest, call, actions, after) ? 'ok' : 'action_not_accepted').toBe(c.expect);
        }
    });
});

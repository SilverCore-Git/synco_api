import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync, sign, type KeyObject } from 'crypto';
import { rt1EnvelopeBytes } from '@/services/aiRuntime/conversationE2ee.js';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, call, makeTestDeps, startChannelApp, startUserApp, type Recorded, type TestDepsOptions, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { defaultAiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';
import { createAiRuntimeAdminRouter } from '../aiRuntimeAdmin.js';
import { W, encMessage, gcm1, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { createRuntimeDelegationsRouter } from './delegations.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// Canal interne, écritures E2EE pour le compte de l'utilisateur (04 §4.3, L03b) :
// POST /e2ee/threads (outil create_thread) et POST /e2ee/cdn/uploads (outil create_file).
// Second verrou PERMISSIF (conversationTestApp.ts) : chaque refus vient de la logique de la route.
// Le service de création de salon est le VRAI (threadCreationService, celui de routes/threads.ts) ;
// celui d'envoi CDN est remplacé par un enregistreur (il exige base et CDN : testé par
// src/cdn/cdnTransfers.test.ts en recette).

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;
let orgCategory: string;
let spaceCategory: string;
const DA = 'deleg-a';
const DB_ = 'deleg-b';
const DAY = 86_400_000;

async function start(options: TestDepsOptions = {}): Promise<void> {
    const t = makeTestDeps(fake, { featurePolicy: allowAutonomy, policy: { toolPolicy: { create_thread: 'auto', create_file: 'auto' } }, ...options });
    recorded = t.recorded;
    server = await startChannelApp([
        createRuntimeDelegationsRouter(t.deps),
        createRuntimeConversationsRouter(t.deps),
        createRuntimeE2eeRouter(t.deps),
    ]);
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const exp = new Date(fake.now().getTime() + DAY);
    for (const [id, userId] of [[DA, W.A], [DB_, W.B]] as const) {
        fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
            id, userId, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: exp, wrap: `srd1.${id}.x`,
            mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${userId}:${W.R1}`,
        });
    }
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'space', ref: W.S1, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    for (const [id, userId, delegationId, authId] of [['conv-a', W.A, DA, 'auth-a'], ['conv-b', W.B, DB_, 'auth-b']] as const) {
        fake.seed('aiChatSession', {
            id, userId, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
        });
        fake.seed('aiSessionAuthorization', {
            id: authId, sessionId: id, activeSessionId: id, userId, orgId: W.O1, runtimeId: W.R1, delegationId, expiresAt: exp,
        });
    }
    orgCategory = String(fake.seed('category', { organizationId: W.O1 }).id);
    spaceCategory = String(fake.seed('category', { workspaceId: W.S1 }).id);
    fake.seed('category', { organizationId: W.O2 });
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

const COMMITMENT = Buffer.alloc(32, 7).toString('base64');
const SIGNATURE = Buffer.alloc(64, 9).toString('base64');

function threadBody(leaseEpoch: number, extra: Record<string, unknown> = {}) {
    return {
        leaseEpoch, name: 'Projets', type: 'text', index: 0, categoryId: orgCategory,
        keys: [{ userId: W.A, encryptedKey: 'sealed-a' }, { userId: W.B, encryptedKey: 'sealed-b' }],
        commitment: COMMITMENT, signature: SIGNATURE, ...extra,
    };
}

describe('POST /e2ee/threads — salon créé pour l’utilisateur (03 §10)', () => {
    test("salon de l'org : propriétaire = utilisateur de l'autorisation, clés rt1:<délégation>, évènement émis", async () => {
        const epoch = await lease();
        const r = await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch));
        expect(r.status).toBe(201);
        const thread = r.body as { id: string; ownerId: string; membersId: string[]; workspaceId?: string };
        expect(thread).toMatchObject({ ownerId: W.A, membersId: [W.A, W.B], name: 'Projets' });
        const keys = fake.rows('threadKey').filter((k) => k.threadId === thread.id);
        expect(keys.map((k) => [k.userId, k.creatorId, k.commitment, k.signature])).toEqual([
            [W.A, `rt1:${DA}`, COMMITMENT, SIGNATURE],
            [W.B, `rt1:${DA}`, COMMITMENT, SIGNATURE],
        ]);
        expect(recorded.threadEvents).toEqual([{ rooms: [`org:${W.O1}`], orgId: W.O1, threadId: thread.id }]);

        // Puis le runtime ajoute l'entrée de la clé qu'il a créée à la délégation (règle L03, 03 §10).
        const entry = { entries: [{ kind: 'thread', ref: thread.id, version: 1, ciphertext: sre1(thread.id) }] };
        expect((await call(url(`/delegations/${DA}/entries`), 'POST', A, entry)).status).toBe(201);
        // …mais pas à la délégation d'un autre utilisateur, même avec l'autorisation de celui-ci.
        expect((await call(url(`/delegations/${DB_}/entries`), 'POST', headers('auth-b'), entry)).body).toEqual({ error: 'forbidden' });
    });

    test("salon d'un espace de l'org dont l'utilisateur est membre", async () => {
        const epoch = await lease();
        const r = await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { spaceId: W.S1, categoryId: spaceCategory }));
        expect(r.status).toBe(201);
        expect((r.body as { workspaceId: string }).workspaceId).toBe(W.S1);
    });

    test('creatorId jamais lu du corps : tout champ inconnu est refusé', async () => {
        const epoch = await lease();
        for (const extra of [{ creatorId: W.B }, { ownerId: W.B }, { userId: W.B }, { orgId: W.O2 }]) {
            expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, extra))).body).toEqual({ error: 'invalid_body' });
        }
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
    });

    test('enveloppe rt1 : commitment et signature au format attendu, ensemble ou pas du tout', async () => {
        const epoch = await lease();
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { signature: undefined }))).body).toEqual({ error: 'invalid_body' });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { commitment: 'abc' }))).body).toEqual({ error: 'invalid_body' });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { commitment: undefined, signature: undefined }))).status).toBe(201);
    });

    test("espace d'une autre org ou inconnu → out_of_scope ; espace sans l'utilisateur → forbidden (même service que HTTP)", async () => {
        const epoch = await lease();
        fake.seed('workSpace', { id: 'space-o2', orgId: W.O2, membersId: [W.A] });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { spaceId: 'space-o2' }))).body).toEqual({ error: 'out_of_scope' });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { spaceId: 'nope' }))).body).toEqual({ error: 'out_of_scope' });
        const b = await lease('conv-b', headers('auth-b'));
        expect((await call(url('/e2ee/threads'), 'POST', headers('auth-b'), threadBody(b, { spaceId: W.S1, categoryId: spaceCategory }))).body)
            .toEqual({ error: 'forbidden' });
    });

    test("droits de l'utilisateur : salon privé sans THREAD_CREATE_PRIVATE → forbidden ; destinataire hors org → invalid_body", async () => {
        const b = await lease('conv-b', headers('auth-b'));
        expect((await call(url('/e2ee/threads'), 'POST', headers('auth-b'), threadBody(b, { isPrivate: true, accessMembersId: [W.B] }))).body)
            .toEqual({ error: 'forbidden' });
        const epoch = await lease();
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { keys: [{ userId: W.C, encryptedKey: 'x' }] }))).body)
            .toEqual({ error: 'invalid_body' });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { categoryId: 'cnotacategory0000000000000' }))).body)
            .toEqual({ error: 'not_found' });
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
    });

    test('bail exigé : sans bail, epoch périmé ou bail expiré → lease_conflict, rien créé', async () => {
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(0))).body).toEqual({ error: 'lease_conflict' });
        const epoch = await lease();
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch + 1))).body).toEqual({ error: 'lease_conflict' });
        fake.advance(61_000);
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).body).toEqual({ error: 'lease_conflict' });
        expect((await call(url('/e2ee/threads'), 'POST', A, { name: 'x' })).body).toEqual({ error: 'invalid_body' });
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
    });

    test('autorisation révoquée ou expirée, délégation révoquée : bloqué avant toute écriture', async () => {
        const epoch = await lease();
        const auth = fake.rows('aiSessionAuthorization')[0];
        auth.expiresAt = new Date(fake.now().getTime() - 1);
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).body).toEqual({ error: 'auth_expired' });
        auth.expiresAt = new Date(fake.now().getTime() + DAY);
        Object.assign(fake.rows('aiRuntimeDelegation')[0], { status: 'revoked', activeKey: null });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).body).toEqual({ error: 'delegation_revoked' });
        Object.assign(auth, { revokedAt: fake.now(), activeSessionId: null });
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).body).toEqual({ error: 'auth_revoked' });
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
    });
});

describe('Q23 a (L03d) : catégorie par défaut quand categoryId est absent', () => {
    const created = () => fake.rows('thread').filter((t) => t.name === 'Projets');
    const noCategory = (extra: Record<string, unknown> = {}) => (epoch: number) => {
        const { categoryId: _c, ...body } = threadBody(epoch, extra);
        return body;
    };

    test("salon de l'org : première catégorie de l'accueil (index, puis création, puis id)", async () => {
        const epoch = await lease();
        const later = String(fake.seed('category', { organizationId: W.O1, index: 1 }).id);
        fake.seed('category', { organizationId: W.O1, index: 2 });
        expect((await call(url('/e2ee/threads'), 'POST', A, noCategory()(epoch))).status).toBe(201);
        fake.rows('category').find((c) => c.id === orgCategory)!.index = 5;
        expect((await call(url('/e2ee/threads'), 'POST', A, noCategory()(epoch))).status).toBe(201);
        expect(created().map((t) => t.categoryId)).toEqual([orgCategory, later]);
        // Un categoryId explicite reste prioritaire et contrôlé par le service HTTP.
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).status).toBe(201);
        expect(created().map((t) => t.categoryId)).toEqual([orgCategory, later, orgCategory]);
    });

    test("salon d'espace : première catégorie de l'espace VISIBLE par l'utilisateur", async () => {
        const epoch = await lease();
        fake.seed('category', { workspaceId: W.S1, index: 0, membersId: [W.B] });
        const visible = String(fake.seed('category', { workspaceId: W.S1, index: 3, membersId: [W.A] }).id);
        fake.seed('category', { workspaceId: W.S1, index: 4, membersId: [W.A] });
        const r = await call(url('/e2ee/threads'), 'POST', A, noCategory({ spaceId: W.S1 })(epoch));
        expect(r.status).toBe(201);
        expect(created().map((t) => [t.workspaceId, t.categoryId])).toEqual([[W.S1, visible]]);
    });

    test('aucune catégorie → 409 no_default_category, rien créé', async () => {
        const epoch = await lease();
        fake.setTable('category', fake.rows('category').filter((c) => c.organizationId !== W.O1));
        expect(await call(url('/e2ee/threads'), 'POST', A, noCategory()(epoch))).toEqual({ status: 409, body: { error: 'no_default_category' } });
        // Espace dont aucune catégorie n'est visible par l'utilisateur.
        expect((await call(url('/e2ee/threads'), 'POST', A, noCategory({ spaceId: W.S1 })(epoch))).body).toEqual({ error: 'no_default_category' });
        expect(created()).toHaveLength(0);
    });

    test("espace non visible → forbidden (rien appris de ses catégories) ; autre org ou inconnu → out_of_scope", async () => {
        fake.seed('category', { workspaceId: W.S1, index: 0, membersId: [W.A, W.B] });
        const b = await lease('conv-b', headers('auth-b'));
        expect((await call(url('/e2ee/threads'), 'POST', headers('auth-b'), noCategory({ spaceId: W.S1 })(b))).body).toEqual({ error: 'forbidden' });
        const epoch = await lease();
        fake.seed('workSpace', { id: 'space-o2', orgId: W.O2, membersId: [W.A] });
        fake.seed('category', { workspaceId: 'space-o2', index: 0, membersId: [W.A] });
        expect((await call(url('/e2ee/threads'), 'POST', A, noCategory({ spaceId: 'space-o2' })(epoch))).body).toEqual({ error: 'out_of_scope' });
        expect((await call(url('/e2ee/threads'), 'POST', A, noCategory({ spaceId: 'nope' })(epoch))).body).toEqual({ error: 'out_of_scope' });
        expect(created()).toHaveLength(0);
    });
});

describe('Q23 b (L03d) : GET /e2ee/members/keys?spaceId= — membres d’un espace visible du délégant', () => {
    const keys = async (q: string, h = A) => call(url(`/e2ee/members/keys${q}`), 'GET', h);

    test("membres de l'espace encore membres de l'org, avec clés RSA et de signature", async () => {
        fake.rows('workSpace').find((s) => s.id === W.S1)!.membersId = [W.A, W.B, W.C];
        expect((await keys(`?spaceId=${W.S1}`)).body).toEqual({
            members: [
                { userId: W.A, publicKey: `pk-${W.A}`, publicSignKey: `spk-${W.A}` },
                { userId: W.B, publicKey: `pk-${W.B}`, publicSignKey: `spk-${W.B}` },
            ],
        });
        // Sans spaceId : inchangé (membres de l'org).
        expect(((await keys('')).body as { members: Array<{ userId: string }> }).members.map((m) => m.userId)).toEqual([W.A, W.B]);
    });

    test('espace non visible → forbidden ; autre org ou inconnu → out_of_scope ; requête invalide → invalid_body', async () => {
        expect((await keys(`?spaceId=${W.S1}`, headers('auth-b'))).body).toEqual({ error: 'forbidden' });
        fake.seed('workSpace', { id: 'space-o2', orgId: W.O2, membersId: [W.A] });
        expect((await keys('?spaceId=space-o2')).body).toEqual({ error: 'out_of_scope' });
        expect((await keys('?spaceId=nope')).body).toEqual({ error: 'out_of_scope' });
        for (const q of ['?spaceId=a%20b', `?spaceId=${W.S1}&x=1`]) expect((await keys(q)).body).toEqual({ error: 'invalid_body' });
    });

    test('délégation révoquée ou autorisation expirée : refusé avant toute lecture', async () => {
        const auth = fake.rows('aiSessionAuthorization')[0];
        auth.expiresAt = new Date(fake.now().getTime() - 1);
        expect((await keys(`?spaceId=${W.S1}`)).body).toEqual({ error: 'auth_expired' });
        auth.expiresAt = new Date(fake.now().getTime() + DAY);
        Object.assign(fake.rows('aiRuntimeDelegation')[0], { status: 'revoked', activeKey: null });
        expect((await keys(`?spaceId=${W.S1}`)).body).toEqual({ error: 'delegation_revoked' });
    });
});

describe('politique D5 et module IA', () => {
    test('create_thread / create_file en deny → tool_denied_by_policy, rien créé ni ouvert', async () => {
        await server.close();
        await start({ policy: { toolPolicy: { create_thread: 'deny', create_file: 'deny' } } });
        const epoch = await lease();
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).body).toEqual({ error: 'tool_denied_by_policy' });
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'tool_denied_by_policy' });
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
        expect(recorded.uploads).toHaveLength(0);
    });

    test('module IA désactivé → ai_disabled', async () => {
        const epoch = await lease();
        (fake.rows('organization')[0].activeModules as Record<string, unknown>).ai = false;
        expect((await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch))).body).toEqual({ error: 'ai_disabled' });
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'ai_disabled' });
    });
});

function uploadBody(leaseEpoch: number, extra: Record<string, unknown> = {}) {
    return {
        leaseEpoch, workspaceId: W.S1, fileName: 'notes.md', size: 100, partSize: 116, mimeType: 'text/markdown',
        encryptedFileKey: 'v3:wrapped', keyVersion: 1, iv: `v2:100:${Buffer.alloc(8).toString('base64')}`, ...extra,
    };
}

describe('POST /e2ee/cdn/uploads — envoi CDN pour l’utilisateur (outil create_file)', () => {
    test("espace de l'org, accessible, clé déléguée : MÊME service que la route HTTP, au nom de l'utilisateur", async () => {
        const epoch = await lease();
        const r = await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { folderId: 'folder-1', orgId: W.O1 }));
        expect(r).toEqual({ status: 201, body: { tid: 't-1', fileId: 'f-1', cdnUrl: 'https://cdn.test', ticket: 'tk', expiresAt: 0, size: 100, partSize: 116, partCount: 1 } });
        expect(recorded.uploads).toEqual([{
            userId: W.A,
            input: {
                orgId: W.O1, workspaceId: W.S1, folderId: 'folder-1', fileName: 'notes.md', size: 100, partSize: 116, mimeType: 'text/markdown',
                encryptedFileKey: 'v3:wrapped', keyVersion: 1, iv: `v2:100:${Buffer.alloc(8).toString('base64')}`,
            },
        }]);
    });

    test("autre org (orgId ou espace) → out_of_scope ; DM, support, message, tâche : refusés", async () => {
        const epoch = await lease();
        fake.seed('workSpace', { id: 'space-o2', orgId: W.O2, membersId: [W.A] });
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { orgId: W.O2 }))).body).toEqual({ error: 'out_of_scope' });
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { workspaceId: 'space-o2' }))).body).toEqual({ error: 'out_of_scope' });
        for (const extra of [{ dmMessageId: 'dm-1' }, { supportTicketId: '0f0e0d0c-0b0a-4908-8706-050403020100' }, { messageId: 'm-1' }, { taskId: 't-1' }, { workspaceId: undefined }]) {
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, extra))).body).toEqual({ error: 'invalid_body' });
        }
        expect(recorded.uploads).toHaveLength(0);
    });

    test("espace sans l'utilisateur → forbidden ; clé de cette version absente de la délégation → key_not_delegated", async () => {
        const epoch = await lease();
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { keyVersion: 2 }))).body).toEqual({ error: 'key_not_delegated' });
        fake.rows('workSpace')[0].membersId = [];
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'forbidden' });
        expect(recorded.uploads).toHaveLength(0);
    });

    describe('verrou des plans et du mode autonome (revue L03g)', () => {
        const seedAcceptedPlan = (o: { accepted?: boolean; executor?: string } = {}) => {
            fake.seed('aiActionPlan', {
                id: 'plan-1', sessionId: 'conv-a', userId: W.A, orgId: W.O1, toolCallId: 'call_7', authId: 'auth-a', runtimeId: W.R1, status: 'accepted', actionCount: 1, serverDigests: {},
                devicePhases: 0, agentPhases: 0, createdAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY), decidedAt: fake.now(),
            });
            fake.seed('aiActionPlanAction', { planId: 'plan-1', n: 1, executor: o.executor ?? 'agent', after: [], accepted: o.accepted ?? true, state: 'pending', output: null });
        };
        const plan = { planId: 'plan-1', n: 1 };

        test('mode autonome, politique create_file à ask : plan exigé ; avec une action acceptée, l\'envoi s\'ouvre et l\'action passe done', async () => {
            await server.close();
            await start({ policy: { toolPolicy: { create_thread: 'auto' } } });
            const epoch = await lease();
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'action_not_accepted' });
            expect(recorded.uploads).toHaveLength(0);
            seedAcceptedPlan({ accepted: false });
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { plan }))).body).toEqual({ error: 'action_not_accepted' });
            expect(recorded.uploads).toHaveLength(0);
            fake.rows('aiActionPlanAction')[0].accepted = true;
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { plan }))).status).toBe(201);
            expect(recorded.uploads).toHaveLength(1);
            expect(fake.rows('aiActionPlanAction')[0].state).toBe('done');
        });

        test('mode plan (délégation non autonome) : plan exigé même si la politique est auto', async () => {
            Object.assign(fake.rows('aiRuntimeDelegation')[0], { mandateVersion: 1, mode: 'plan' });
            const epoch = await lease();
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'action_not_accepted' });
            expect(recorded.uploads).toHaveLength(0);
            seedAcceptedPlan();
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { plan }))).status).toBe(201);
        });

        test('plan d\'une autre conversation ou action d\'appareil : refusé, rien n\'est ouvert', async () => {
            Object.assign(fake.rows('aiRuntimeDelegation')[0], { mandateVersion: 1, mode: 'plan' });
            const epoch = await lease();
            seedAcceptedPlan({ executor: 'device' });
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { plan }))).body).toEqual({ error: 'plan_phase_mismatch' });
            fake.rows('aiActionPlan')[0].sessionId = 'conv-b';
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch, { plan }))).body).toEqual({ error: 'action_not_accepted' });
            expect(recorded.uploads).toHaveLength(0);
        });

        test('mode autonome non permis par la politique de l\'org : feature_not_allowed', async () => {
            await server.close();
            await start({ featurePolicy: () => ({ allowed: false, enabled: false }) });
            const epoch = await lease();
            expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'feature_not_allowed' });
            expect(recorded.uploads).toHaveLength(0);
        });
    });

    test('bail exigé ; refus métier du service (UPLOAD, quota…) → forbidden sans message', async () => {
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(0))).body).toEqual({ error: 'lease_conflict' });
        await server.close();
        await start({ uploadResult: { ok: false, status: 403 } });
        const epoch = await lease();
        expect((await call(url('/e2ee/cdn/uploads'), 'POST', A, uploadBody(epoch))).body).toEqual({ error: 'forbidden' });
    });
});

// ---------------------------------------------------------------------------
// Q11 = B (L03c) : POST /e2ee/threads/:threadId/key-envelope — enveloppe rt1 posée après la création
// ---------------------------------------------------------------------------

describe('POST /e2ee/threads/:threadId/key-envelope — enveloppe rt1 du salon créé (03 §10, Q11 = B)', () => {
    let csk: KeyObject;
    let otherKey: KeyObject;

    beforeEach(() => {
        const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        csk = pair.privateKey;
        otherKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
        const jwk = pair.publicKey.export({ format: 'jwk' });
        fake.rows('aiRuntime').find((r) => r.id === W.R1)!.cskPublicKey = `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;
    });

    const commitmentOf = (n: number) => Buffer.alloc(32, n).toString('base64');
    const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    /** Dernier caractère de données + 1 : un bit de remplissage posé, octets décodés inchangés. */
    const nonCanonical = (b64: string) => {
        const pad = b64.length - b64.replace(/=+$/, '').length;
        const i = b64.length - pad - 1;
        const out = `${b64.slice(0, i)}${B64[B64.indexOf(b64[i]) + 1]}${'='.repeat(pad)}`;
        expect(Buffer.from(out, 'base64').equals(Buffer.from(b64, 'base64'))).toBe(true);
        return out;
    };
    function envelope(threadId: string, leaseEpoch: number, opts: { n?: number; key?: KeyObject; delegationId?: string; ctx?: string; version?: number } = {}) {
        const ctx = opts.ctx ?? `thread:${threadId}`;
        const version = opts.version ?? 1;
        const commitment = commitmentOf(opts.n ?? 1);
        const bytes = rt1EnvelopeBytes(ctx, version, commitment, opts.delegationId ?? DA);
        const signature = sign('sha256', Buffer.from(bytes), { key: opts.key ?? csk, dsaEncoding: 'ieee-p1363' }).toString('base64');
        return { leaseEpoch, ctx, version, commitment, signature };
    }
    const post = (threadId: string, body: unknown, h = A) => call(url(`/e2ee/threads/${threadId}/key-envelope`), 'POST', h, body);
    const keysOf = (threadId: string) => fake.rows('threadKey').filter((k) => k.threadId === threadId).map((k) => [k.userId, k.commitment, k.signature]);

    async function createUnsigned(): Promise<{ threadId: string; epoch: number }> {
        const epoch = await lease();
        const r = await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { commitment: undefined, signature: undefined }));
        expect(r.status).toBe(201);
        return { threadId: (r.body as { id: string }).id, epoch };
    }

    test('posée une fois sur toutes les ThreadKey rt1:<délégation> ; même enveloppe → idempotent ; autre → envelope_exists', async () => {
        const { threadId, epoch } = await createUnsigned();
        expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
        const first = envelope(threadId, epoch);
        expect(await post(threadId, first)).toEqual({ status: 200, body: { threadId, updated: 2 } });
        expect(keysOf(threadId)).toEqual([[W.A, first.commitment, first.signature], [W.B, first.commitment, first.signature]]);
        expect(fake.rows('threadKey').filter((k) => k.threadId === threadId).map((k) => k.envelopeDelegationId)).toEqual([DA, DA]);
        expect(await post(threadId, first)).toEqual({ status: 200, body: { threadId, updated: 0 } });
        expect(await post(threadId, envelope(threadId, epoch, { n: 2 }))).toEqual({ status: 409, body: { error: 'envelope_exists' } });
        expect(keysOf(threadId)).toEqual([[W.A, first.commitment, first.signature], [W.B, first.commitment, first.signature]]);
    });

    test('deux poses concurrentes différentes : une seule gagne, l’autre envelope_exists', async () => {
        const { threadId, epoch } = await createUnsigned();
        const [a, b] = await Promise.all([post(threadId, envelope(threadId, epoch, { n: 3 })), post(threadId, envelope(threadId, epoch, { n: 4 }))]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        const written = new Set(fake.rows('threadKey').filter((k) => k.threadId === threadId).map((k) => k.commitment));
        expect(written.size).toBe(1);
    });

    test('enveloppe déjà posée à la création : jamais écrasée', async () => {
        const epoch = await lease();
        const r = await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch));
        const threadId = (r.body as { id: string }).id;
        expect(await post(threadId, envelope(threadId, epoch))).toEqual({ status: 409, body: { error: 'envelope_exists' } });
        expect(keysOf(threadId)).toEqual([[W.A, COMMITMENT, SIGNATURE], [W.B, COMMITMENT, SIGNATURE]]);
    });

    test('réservée à la délégation qui a créé le salon : autre utilisateur, salon d’un membre → forbidden', async () => {
        const { threadId, epoch } = await createUnsigned();
        const b = await lease('conv-b', headers('auth-b'));
        expect((await post(threadId, envelope(threadId, b, { delegationId: DB_ }), headers('auth-b'))).body).toEqual({ error: 'forbidden' });
        // Salon créé par un membre (ThreadKey sans creatorId rt1) : rien à poser.
        expect((await post(W.T1, envelope(W.T1, epoch))).body).toEqual({ error: 'forbidden' });
        expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
    });

    test('ctx / version du salon, format 32 / 64 octets, signature par la clé csk du runtime → sinon invalid_body', async () => {
        const { threadId, epoch } = await createUnsigned();
        const good = envelope(threadId, epoch);
        for (const body of [
            envelope(threadId, epoch, { ctx: `thread:${W.T1}` }),
            envelope(threadId, epoch, { ctx: `space:${W.S1}` }),
            envelope(threadId, epoch, { version: 2 }),
            envelope(threadId, epoch, { key: otherKey }),
            envelope(threadId, epoch, { delegationId: DB_ }),
            { ...good, commitment: Buffer.alloc(31, 1).toString('base64') },
            { ...good, signature: Buffer.alloc(63, 1).toString('base64') },
            { ...good, signature: undefined },
            // Base64 non canonique (bits de fin non nuls) : mêmes octets, refusé par les clients stricts.
            { ...good, signature: nonCanonical(good.signature) },
            { ...good, commitment: nonCanonical(good.commitment) },
            { ...good, creatorId: `rt1:${DB_}` },
            { ...good, leaseEpoch: undefined },
        ]) {
            expect((await post(threadId, body)).body).toEqual({ error: 'invalid_body' });
        }
        expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
    });

    test('bail exigé, salon hors org, accès perdu, politique deny : refus sans écriture', async () => {
        const { threadId, epoch } = await createUnsigned();
        expect((await post(threadId, envelope(threadId, epoch + 1))).body).toEqual({ error: 'lease_conflict' });
        expect((await post(W.T3, envelope(W.T3, epoch))).body).toEqual({ error: 'out_of_scope' });
        expect((await post('unknown-thread', envelope('unknown-thread', epoch))).body).toEqual({ error: 'out_of_scope' });
        fake.rows('thread').find((t) => t.id === threadId)!.isPrivate = true;
        fake.rows('thread').find((t) => t.id === threadId)!.membersId = [W.B];
        expect((await post(threadId, envelope(threadId, epoch))).body).toEqual({ error: 'forbidden' });
        expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
        await server.close();
        await start({ policy: { toolPolicy: { create_thread: 'deny' } } });
        expect((await post(threadId, envelope(threadId, epoch))).body).toEqual({ error: 'tool_denied_by_policy' });
    });

    // -----------------------------------------------------------------------
    // Q21 (L03d) : réinitialisation par un humain, puis nouvelle pose par le runtime créateur
    // -----------------------------------------------------------------------
    describe('Q21 : réinitialisation de l’enveloppe rt1 et nouvelle pose', () => {
        const D = 'user-d';
        const R3 = '33333333-4444-4555-8666-777777777777';
        let user: TestServer;
        let userRecorded: Recorded;

        beforeEach(async () => {
            fake.seed('user', { id: D, publicKey: 'pk-d', publicSignKey: 'spk-d' });
            fake.seed('orgMember', { organizationId: W.O1, userId: D, role: 'MEMBER' });
            const t = makeTestDeps(fake, { featurePolicy: allowAutonomy, policy: { toolPolicy: { create_thread: 'auto' } } });
            userRecorded = t.recorded;
            user = await startUserApp([['/api/orgs/:orgId/ai/runtime', createAiRuntimeAdminRouter(defaultAiRuntimeRouteDeps, t.deps)]]);
        });
        afterEach(async () => {
            await user.close();
        });

        const reset = (threadId: string, as: string, orgId: string = W.O1) =>
            call(`${user.url}/api/orgs/${orgId}/ai/runtime/threads/${threadId}/key-envelope/reset`, 'POST', { 'x-test-user': as });
        /** Route S seule : signature du runtime (en-têtes de test), AUCUNE autorisation de session. */
        const repose = (threadId: string, delegationId: string, opts: { n?: number; key?: KeyObject; runtimeId?: string; signFor?: string } = {}) => {
            const e = envelope(threadId, 0, { n: opts.n ?? 9, key: opts.key, delegationId: opts.signFor ?? delegationId });
            const { leaseEpoch: _l, ...rest } = e;
            return call(url(`/e2ee/threads/${threadId}/key-envelope/repose`), 'POST', { 'x-test-runtime': opts.runtimeId ?? W.R1, 'x-test-org': W.O1 }, { delegationId, ...rest });
        };
        const rows = (threadId: string) => fake.rows('threadKey').filter((k) => k.threadId === threadId);

        async function posed(): Promise<{ threadId: string; epoch: number; first: ReturnType<typeof envelope> }> {
            const { threadId, epoch } = await createUnsigned();
            const first = envelope(threadId, epoch);
            expect((await post(threadId, first)).status).toBe(200);
            return { threadId, epoch, first };
        }
        function renew(): void {
            Object.assign(fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!, { status: 'superseded', activeKey: null });
            fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
                id: 'deleg-a-2', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
                wrap: 'srd1.x', mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
            });
            fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!.delegationId = 'deleg-a-2';
        }

        test('admin : enveloppe retirée, journalisée, signalée ; repose par la route S, sans conversation ni bail ni D5', async () => {
            const { threadId, epoch } = await posed();
            expect(await reset(threadId, W.A)).toEqual({ status: 200, body: { threadId, reset: 2, envelopeResetAt: fake.now().toISOString() } });
            expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
            expect(rows(threadId).map((k) => [k.creatorId, k.envelopeResetBy, k.envelopeDelegationId, k.envelopeResetAt instanceof Date]))
                .toEqual([[`rt1:${DA}`, W.A, null, true], [`rt1:${DA}`, W.A, null, true]]);
            expect(userRecorded.notifications).toEqual([{ runtimeId: W.R1, event: { type: 'thread.envelope_reset', threadId, userId: W.A, delegationId: DA } }]);
            expect(await reset(threadId, W.A)).toEqual({ status: 409, body: { error: 'envelope_not_set' } });
            // Un seul chemin : la route S+A refuse les ThreadKey réinitialisées.
            expect((await post(threadId, envelope(threadId, epoch, { n: 8 }))).body).toEqual({ error: 'forbidden' });
            // Aucune conversation active, outil create_thread en deny : la repose aboutit quand même.
            Object.assign(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!, { activeSessionId: null, revokedAt: fake.now() });
            await server.close();
            await start({ policy: { toolPolicy: { create_thread: 'deny' } } });
            const { leaseEpoch: _l, ...signed } = envelope(threadId, 0, { n: 9 });
            const send = () => call(url(`/e2ee/threads/${threadId}/key-envelope/repose`), 'POST', { 'x-test-runtime': W.R1, 'x-test-org': W.O1 }, { delegationId: DA, ...signed });
            expect(await send()).toEqual({ status: 200, body: { threadId, updated: 2 } });
            expect(rows(threadId).map((k) => [k.creatorId, k.commitment, k.envelopeDelegationId])).toEqual([
                [`rt1:${DA}`, signed.commitment, DA], [`rt1:${DA}`, signed.commitment, DA],
            ]);
            expect(await send()).toEqual({ status: 200, body: { threadId, updated: 0 } }); // idempotent
            // Relecture M4 : évènements persistants, sans contenu.
            expect(fake.rows('aiThreadEnvelopeEvent').map((e) => [e.threadId, e.orgId, e.type, e.actor, e.actorId, e.delegationId, e.keys])).toEqual([
                [threadId, W.O1, 'reset', 'user', W.A, null, 2],
                [threadId, W.O1, 'repose', 'runtime', W.R1, DA, 2],
            ]);
            expect(await repose(threadId, DA, { n: 10 })).toEqual({ status: 409, body: { error: 'envelope_exists' } });
        });

        test('repose : délégation inactive ou d’un autre runtime → not_found ; mauvaise signature → invalid_body ; utilisateur sans accès → forbidden', async () => {
            const { threadId } = await posed();
            expect((await reset(threadId, W.A)).status).toBe(200);
            expect((await repose(threadId, 'deleg-inconnue')).body).toEqual({ error: 'not_found' });
            expect((await repose(threadId, DA, { key: otherKey })).body).toEqual({ error: 'invalid_body' });
            expect((await repose(threadId, DA, { signFor: DB_ })).body).toEqual({ error: 'invalid_body' });
            expect((await repose(threadId, DB_)).body).toEqual({ error: 'forbidden' }); // autre utilisateur
            expect((await repose(W.T3, DA)).body).toEqual({ error: 'out_of_scope' });
            fake.rows('thread').find((t) => t.id === threadId)!.isPrivate = true;
            fake.rows('thread').find((t) => t.id === threadId)!.membersId = [W.B];
            expect((await repose(threadId, DA)).body).toEqual({ error: 'forbidden' });
            fake.rows('thread').find((t) => t.id === threadId)!.membersId = [W.A, W.B];
            Object.assign(fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!, { status: 'revoked', activeKey: null });
            expect((await repose(threadId, DA)).body).toEqual({ error: 'not_found' });
            expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
        });

        test('mutation : une délégation du même utilisateur vers un AUTRE runtime ne repose pas', async () => {
            const { threadId } = await posed();
            expect((await reset(threadId, W.A)).status).toBe(200);
            const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
            const jwk = pair.publicKey.export({ format: 'jwk' });
            fake.seed('aiRuntime', { id: R3, orgId: W.O1, status: 'active', cskPublicKey: `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}` });
            fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
                id: 'deleg-a-r3', userId: W.A, orgId: W.O1, runtimeId: R3, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
                wrap: 'srd1.x', mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${R3}`,
            });
            expect((await repose(threadId, 'deleg-a-r3', { runtimeId: R3, key: pair.privateKey })).body).toEqual({ error: 'forbidden' });
            expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
        });

        test('mutation : une nouvelle délégation ne pose jamais sur un salon non réinitialisé', async () => {
            const { threadId } = await createUnsigned(); // ni enveloppe, ni réinitialisation
            renew();
            expect((await repose(threadId, 'deleg-a-2')).body).toEqual({ error: 'forbidden' });
            expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
        });

        test('délégation créatrice remplacée : repose par la délégation ACTIVE, creatorId inchangé (I3)', async () => {
            const { threadId } = await posed();
            renew();
            expect((await reset(threadId, W.A)).status).toBe(200);
            expect(userRecorded.notifications.map((n) => n.event)).toEqual([{ type: 'thread.envelope_reset', threadId, userId: W.A, delegationId: 'deleg-a-2' }]);
            expect((await repose(threadId, DA)).body).toEqual({ error: 'not_found' }); // remplacée
            expect((await repose(threadId, 'deleg-a-2')).status).toBe(200);
            expect(rows(threadId).map((k) => [k.creatorId, k.envelopeDelegationId])).toEqual([[`rt1:${DA}`, 'deleg-a-2'], [`rt1:${DA}`, 'deleg-a-2']]);
            const entry = { entries: [{ kind: 'thread', ref: threadId, version: 1, ciphertext: sre1(threadId) }] };
            expect((await call(url('/delegations/deleg-a-2/entries'), 'POST', A, entry)).body).toEqual({ error: 'forbidden' });
        });

        test('réinitialisation refusée d’avance si la repose est impossible (repose_unavailable)', async () => {
            const { threadId } = await posed();
            Object.assign(fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!, { status: 'revoked', activeKey: null });
            expect(await reset(threadId, W.A)).toEqual({ status: 409, body: { error: 'repose_unavailable' } });
            Object.assign(fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!, { status: 'active', activeKey: `${W.A}:${W.R1}` });
            fake.rows('aiRuntime').find((r) => r.id === W.R1)!.status = 'revoked'; // désappairé
            expect(await reset(threadId, W.A)).toEqual({ status: 409, body: { error: 'repose_unavailable' } });
            expect(rows(threadId).every((k) => k.commitment !== null && k.envelopeResetAt === null)).toBe(true);
            expect(userRecorded.notifications).toEqual([]);
            expect(fake.rows('aiThreadEnvelopeEvent')).toEqual([]);
        });

        test('relecture M3 : salon d’espace → salle de l’espace ; salon de l’org → salle de l’org', async () => {
            const { threadId, epoch } = await posed();
            expect((await reset(threadId, W.A)).status).toBe(200);
            const r = await call(url('/e2ee/threads'), 'POST', A, threadBody(epoch, { spaceId: W.S1, categoryId: spaceCategory, commitment: undefined, signature: undefined }));
            const spaceThread = (r.body as { id: string }).id;
            expect((await post(spaceThread, envelope(spaceThread, epoch))).status).toBe(200);
            expect((await reset(spaceThread, W.A)).status).toBe(200);
            expect(userRecorded.envelopeResets.map((e) => e.rooms)).toEqual([[`org:${W.O1}`], [`space:${W.S1}`]]);
        });

        test('relecture M2 : administrateur sans accès au salon privé → même refus qu’un utilisateur quelconque', async () => {
            const { threadId } = await posed();
            Object.assign(fake.rows('thread').find((t) => t.id === threadId)!, { isPrivate: true, membersId: [W.B] });
            // A est propriétaire de l'org (administrateur) mais n'a plus accès au salon.
            expect(await reset(threadId, W.A)).toEqual({ status: 403, body: { error: 'forbidden' } });
            expect(await reset(threadId, W.A)).toEqual(await reset('inconnu', W.A));
            expect(rows(threadId).every((k) => k.commitment !== null && k.envelopeResetAt === null)).toBe(true);
            expect(userRecorded.notifications).toEqual([]);
        });

        test('mutation : réinitialisation sans enveloppe présente → envelope_not_set, rien marqué', async () => {
            const { threadId } = await createUnsigned();
            expect(await reset(threadId, W.A)).toEqual({ status: 409, body: { error: 'envelope_not_set' } });
            expect(rows(threadId).map((k) => k.envelopeResetAt)).toEqual([null, null]);
            expect(userRecorded.notifications).toEqual([]);
        });

        test('mutation : la délégation créatrice d’une AUTRE org ne fait pas du délégant un ayant droit', async () => {
            fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
                id: 'deleg-b-o2', userId: W.B, orgId: W.O2, runtimeId: W.R2, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
                wrap: 'srd1.x', mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.B}:${W.R2}`,
            });
            for (const u of [W.A, W.B]) fake.seed('threadKey', { threadId: W.T1 + '-x', userId: u, encryptedKey: 'k', creatorId: 'rt1:deleg-b-o2', commitment: 'c', signature: 's' });
            fake.seed('thread', { id: W.T1 + '-x', organizationId: W.O1, membersId: [] });
            expect(await reset(W.T1 + '-x', W.B)).toEqual({ status: 403, body: { error: 'forbidden' } });
        });

        test('délégant créateur autorisé ; autre membre, non-membre, autre org, salon d’un membre : refusés', async () => {
            const b = await lease('conv-b', headers('auth-b'));
            const created = await call(url('/e2ee/threads'), 'POST', headers('auth-b'), threadBody(b, { commitment: undefined, signature: undefined }));
            const threadB = (created.body as { id: string }).id;
            expect((await post(threadB, envelope(threadB, b, { delegationId: DB_ }), headers('auth-b'))).status).toBe(200);
            expect(await reset(threadB, D)).toEqual({ status: 403, body: { error: 'forbidden' } });
            expect(await reset(threadB, W.C)).toEqual({ status: 403, body: { error: 'forbidden' } });
            // Relecture M2 : salon d'une autre org, inconnu ou inaccessible → même réponse (aucun oracle).
            expect(await reset(threadB, W.C, W.O2)).toEqual({ status: 403, body: { error: 'forbidden' } });
            expect(await reset('inconnu', W.A)).toEqual({ status: 403, body: { error: 'forbidden' } });
            expect(await reset(W.T1, W.A)).toEqual({ status: 404, body: { error: 'not_found' } }); // salon d'un membre, accessible
            const { threadId: threadA } = await posed();
            expect(await reset(threadA, W.B)).toEqual({ status: 403, body: { error: 'forbidden' } });
            fake.rows('thread').find((t) => t.id === threadB)!.isPrivate = true;
            fake.rows('thread').find((t) => t.id === threadB)!.membersId = [W.A];
            expect(await reset(threadB, W.B)).toEqual({ status: 403, body: { error: 'forbidden' } });
            fake.rows('thread').find((t) => t.id === threadB)!.membersId = [W.A, W.B];
            expect((await reset(threadB, W.B)).status).toBe(200);
            expect(userRecorded.envelopeResets[userRecorded.envelopeResets.length - 1]?.rooms).toEqual([`user:${W.A}`, `user:${W.B}`]);
        });
    });

    test('délégation révoquée entre la création et la pose → refus du contrôle métier', async () => {
        const { threadId, epoch } = await createUnsigned();
        Object.assign(fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!, { status: 'revoked', activeKey: null });
        expect((await post(threadId, envelope(threadId, epoch))).body).toEqual({ error: 'delegation_revoked' });
        expect(keysOf(threadId)).toEqual([[W.A, null, null], [W.B, null, null]]);
    });
});

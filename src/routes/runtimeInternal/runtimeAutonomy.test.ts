import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import {
    allowAutonomy, call, makeTestDeps, startChannelApp, startUserApp, type TestDepsOptions, type TestServer,
} from '@/services/aiRuntime/conversationTestApp.js';
import { W, depositBody, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { delegationDepositLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { defaultAiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';
import { createAiRuntimeDelegationsRouter } from '../aiRuntimeDelegations.js';
import { createAiRuntimeAdminRouter } from '../aiRuntimeAdmin.js';
import { createRuntimeDelegationsRouter } from './delegations.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// Mandat v2 (03 §4.1) et conditions `auto` de l'API (12 §10.4) : dépôt, vues, routes `rt1`, repose,
// réinitialisation. Aucune base : FakeDb. Les refus viennent de la logique de service (second verrou permissif).

let fake: FakeDb;
let users: TestServer;
let channel: TestServer;
const DAY = 86_400_000;
const D1 = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const D2 = 'b1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SPKI = 'ab'.repeat(32);
const depositUrl = () => `${users.url}/api/orgs/${W.O1}/ai/runtime/delegations`;
const as = (u: string) => ({ 'x-test-user': u });

async function start(options: TestDepsOptions = {}) {
    const t = makeTestDeps(fake, options);
    users = await startUserApp([
        ['/api/orgs/:orgId/ai/runtime/delegations', createAiRuntimeDelegationsRouter(t.deps)],
        ['/api/orgs/:orgId/ai/runtime', createAiRuntimeAdminRouter(defaultAiRuntimeRouteDeps, t.deps)],
    ]);
    channel = await startChannelApp([
        createRuntimeDelegationsRouter(t.deps), createRuntimeConversationsRouter(t.deps), createRuntimeE2eeRouter(t.deps),
    ]);
}

beforeEach(() => {
    fake = new FakeDb();
    seedWorld(fake);
    delegationDepositLimiter.reset();
});
afterEach(async () => {
    await users?.close();
    await channel?.close();
});

describe('dépôt d’une délégation v2 (12 §12.1)', () => {
    const v2 = (id: string, extra: Record<string, unknown> = {}) => ({
        ...depositBody(fake, id, []), mandateVersion: 2, mode: 'auto', ownerRsaSpkiHex: SPKI, ...extra,
    });

    test('mode auto sans politique : 403 feature_not_allowed, rien écrit', async () => {
        await start();
        const r = await call(depositUrl(), 'POST', as(W.A), v2(D1));
        expect(r).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test('autorisé mais non activé (ou activé sans être autorisé) : refus', async () => {
        for (const decision of [{ allowed: true, enabled: false }, { allowed: false, enabled: true }]) {
            const { allowed, enabled } = decision;
            await start({ featurePolicy: () => ({ allowed, enabled }) });
            expect((await call(depositUrl(), 'POST', as(W.A), v2(D1))).body).toEqual({ error: 'feature_not_allowed' });
            await users.close();
            await channel.close();
        }
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test('mode auto autorisé et activé : stocké, servi par la vue, par le mandat et par le canal', async () => {
        await start({ featurePolicy: allowAutonomy });
        const r = await call(depositUrl(), 'POST', as(W.A), v2(D1));
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ delegationId: D1, mandateVersion: 2, mode: 'auto' });
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ mandateVersion: 2, mode: 'auto', ownerRsaSpkiHex: SPKI });
        expect((await call(`${depositUrl()}/current`, 'GET', as(W.A))).body).toMatchObject({ delegation: { mandateVersion: 2, mode: 'auto' } });
        expect((await call(`${depositUrl()}/${D1}/mandate`, 'GET', as(W.A))).body).toMatchObject({ version: 2, mode: 'auto', ownerRsaSpkiHex: SPKI });
        const served = await call(`${channel.url}/api/runtime/v1/delegations`, 'GET', { 'x-test-runtime': W.R1, 'x-test-org': W.O1 });
        expect(served.body).toMatchObject([{ delegationId: D1, mandateVersion: 2, mode: 'auto', ownerRsaSpkiHex: SPKI }]);
    });

    test('mode plan v2 : aucune politique exigée ; v1 (sans champs) = plan, mandat servi v1', async () => {
        await start();
        expect((await call(depositUrl(), 'POST', as(W.A), v2(D1, { mode: 'plan' }))).status).toBe(201);
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ mandateVersion: 2, mode: 'plan' });
        expect((await call(depositUrl(), 'POST', as(W.A), depositBody(fake, D2, []))).status).toBe(201);
        const v1 = fake.rows('aiRuntimeDelegation').find((d) => d.id === D2)!;
        expect(v1).toMatchObject({ mandateVersion: 1, mode: 'plan', ownerRsaSpkiHex: null });
        // Échec fermé : une ligne v1 dont le mode serait corrompu en `auto` est servie `plan`, sans empreinte.
        v1.mode = 'auto';
        expect((await call(`${depositUrl()}/${D2}/mandate`, 'GET', as(W.A))).body).toMatchObject({ version: 1, mode: 'plan', ownerRsaSpkiHex: null });
        const served = (await call(`${channel.url}/api/runtime/v1/delegations`, 'GET', { 'x-test-runtime': W.R1, 'x-test-org': W.O1 })).body as Array<Record<string, unknown>>;
        expect(served[0]).toMatchObject({ mandateVersion: 1, mode: 'plan', ownerRsaSpkiHex: null });
    });

    test.each([
        ['mode sans version', { mandateVersion: undefined }],
        ['v2 sans mode', { mode: undefined }],
        ['v2 sans empreinte', { ownerRsaSpkiHex: undefined }],
        ['empreinte non hexadécimale minuscule', { ownerRsaSpkiHex: 'AB'.repeat(32) }],
        ['empreinte trop courte', { ownerRsaSpkiHex: 'ab'.repeat(31) }],
        ['mode inconnu', { mode: 'yolo' }],
        ['version 3', { mandateVersion: 3 }],
        ['v1 avec mode', { mandateVersion: 1 }],
    ])('forme invalide (%s) : 400 delegation_invalid', async (_name, extra) => {
        await start({ featurePolicy: allowAutonomy });
        const r = await call(depositUrl(), 'POST', as(W.A), v2(D1, extra));
        expect(r).toEqual({ status: 400, body: { error: 'delegation_invalid' } });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });
});

describe('conditions `auto` des routes rt1 (12 §10.4)', () => {
    const DA = 'deleg-a';
    const H = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
    const ch = (p: string) => `${channel.url}/api/runtime/v1${p}`;
    const BODY = { name: 'Projets', type: 'text', index: 0, keys: [{ userId: W.A, encryptedKey: 'sealed-a' }] };
    const COMMITMENT = Buffer.alloc(32, 7).toString('base64');
    const SIGNATURE = Buffer.alloc(64, 9).toString('base64');
    let category: string;

    function seedDelegation(mode: 'plan' | 'auto', mandateVersion = 2): void {
        held = null;
        fake.seed('aiRuntimeDelegation', {
            id: DA, userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
            wrap: 'srd1.x', mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`, mandateVersion, mode,
        });
        fake.seed('aiChatSession', {
            id: 'conv-a', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
        });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: DA,
            expiresAt: new Date(fake.now().getTime() + DAY),
        });
        category = String(fake.seed('category', { organizationId: W.O1 }).id);
    }
    let held: number | null = null;
    const epoch = async () => {
        if (held === null) held = ((await call(ch('/conversations/conv-a/lease'), 'POST', H, {})).body as { leaseEpoch: number }).leaseEpoch;
        return held;
    };
    const create = async () => call(ch('/e2ee/threads'), 'POST', H, { ...BODY, categoryId: category, leaseEpoch: await epoch() });
    const unsignedRt1Thread = () => {
        fake.seed('thread', { id: 't-rt1', organizationId: W.O1, membersId: [] });
        fake.seed('threadKey', { threadId: 't-rt1', userId: W.A, encryptedKey: 'k', creatorId: `rt1:${DA}` });
    };
    const postEnvelope = async () =>
        call(ch('/e2ee/threads/t-rt1/key-envelope'), 'POST', H, {
            leaseEpoch: await epoch(), ctx: 'thread:t-rt1', version: 1, commitment: COMMITMENT, signature: SIGNATURE,
        });
    const repose = () =>
        call(ch('/e2ee/threads/t-rt1/key-envelope/repose'), 'POST', { 'x-test-runtime': W.R1, 'x-test-org': W.O1 }, {
            delegationId: DA, ctx: 'thread:t-rt1', version: 1, commitment: COMMITMENT, signature: SIGNATURE,
        });

    test('délégation en mode plan : création, pose et repose refusées (autonomy_required), rien écrit', async () => {
        seedDelegation('plan');
        await start({ featurePolicy: allowAutonomy, policy: { toolPolicy: { create_thread: 'auto' } } });
        expect((await create()).body).toEqual({ error: 'autonomy_required' });
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
        unsignedRt1Thread();
        expect((await postEnvelope()).body).toEqual({ error: 'autonomy_required' });
        expect((await repose()).body).toEqual({ error: 'autonomy_required' });
        expect(fake.rows('threadKey').find((k) => k.threadId === 't-rt1')!.commitment).toBeNull();
    });

    test('mandat v1 dont le mode serait corrompu en auto : toujours refusé (échec fermé)', async () => {
        seedDelegation('auto', 1);
        await start({ featurePolicy: allowAutonomy, policy: { toolPolicy: { create_thread: 'auto' } } });
        expect((await create()).body).toEqual({ error: 'autonomy_required' });
    });

    test('délégation auto mais politique refusée : feature_not_allowed (création, pose, repose)', async () => {
        seedDelegation('auto');
        for (const decision of [{ allowed: false, enabled: false }, { allowed: true, enabled: false }, { allowed: false, enabled: true }]) {
            const { allowed, enabled } = decision;
            await start({ featurePolicy: () => ({ allowed, enabled }), policy: { toolPolicy: { create_thread: 'auto' } } });
            expect((await create()).body).toEqual({ error: 'feature_not_allowed' });
            if (!fake.rows('thread').some((t) => t.id === 't-rt1')) unsignedRt1Thread();
            expect((await postEnvelope()).body).toEqual({ error: 'feature_not_allowed' });
            expect((await repose()).body).toEqual({ error: 'feature_not_allowed' });
            await users.close();
            await channel.close();
        }
        expect(fake.rows('thread').filter((t) => t.name === 'Projets')).toHaveLength(0);
    });

    test('délégation auto autorisée : création et pose passent', async () => {
        seedDelegation('auto');
        await start({ featurePolicy: allowAutonomy, policy: { toolPolicy: { create_thread: 'auto' } } });
        expect((await create()).status).toBe(201);
    });

    test('le contrôle porte sur la délégation de l’AUTORISATION, pas sur une autre du même utilisateur', async () => {
        seedDelegation('plan');
        // Une autre délégation auto du même utilisateur (remplacée) n'y change rien.
        fake.seed('aiRuntimeDelegation', {
            id: 'deleg-old', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
            wrap: 'srd1.y', mandateSignature: 'sig', wrapHash: 'h2', status: 'superseded', mandateVersion: 2, mode: 'auto',
        });
        await start({ featurePolicy: allowAutonomy, policy: { toolPolicy: { create_thread: 'auto' } } });
        expect((await create()).body).toEqual({ error: 'autonomy_required' });
    });

    describe('réinitialisation et réinitialisations en attente', () => {
        const resetUrl = () => `${users.url}/api/orgs/${W.O1}/ai/runtime/threads/t-rt1/key-envelope/reset`;
        const pending = async () =>
            ((await call(ch('/e2ee/threads/envelope-resets'), 'GET', { 'x-test-runtime': W.R1, 'x-test-org': W.O1 })).body as { items: unknown[] }).items;

        function signedThread(): void {
            unsignedRt1Thread();
            Object.assign(fake.rows('threadKey').find((k) => k.threadId === 't-rt1')!, { commitment: COMMITMENT, signature: SIGNATURE });
        }

        test('délégant en mode plan : repose_unavailable, enveloppe intacte', async () => {
            seedDelegation('plan');
            signedThread();
            await start({ featurePolicy: allowAutonomy });
            expect((await call(resetUrl(), 'POST', as(W.A))).body).toEqual({ error: 'repose_unavailable' });
            expect(fake.rows('threadKey').find((k) => k.threadId === 't-rt1')!.commitment).toBe(COMMITMENT);
        });

        test('délégant auto mais politique retirée : repose_unavailable', async () => {
            seedDelegation('auto');
            signedThread();
            await start({ featurePolicy: () => ({ allowed: false, enabled: false }) });
            expect((await call(resetUrl(), 'POST', as(W.A))).body).toEqual({ error: 'repose_unavailable' });
        });

        test('délégant auto autorisé : réinitialisation acceptée', async () => {
            seedDelegation('auto');
            signedThread();
            await start({ featurePolicy: allowAutonomy });
            expect((await call(resetUrl(), 'POST', as(W.A))).status).toBe(200);
        });

        test('la liste des réinitialisations en attente ne sert que les délégants auto autorisés', async () => {
            seedDelegation('auto');
            unsignedRt1Thread();
            fake.rows('threadKey').find((k) => k.threadId === 't-rt1')!.envelopeResetAt = fake.now();
            await start({ featurePolicy: allowAutonomy });
            expect(await pending()).toHaveLength(1);
            // Politique retirée → plus servie.
            await users.close();
            await channel.close();
            await start({ featurePolicy: () => ({ allowed: false, enabled: true }) });
            expect(await pending()).toEqual([]);
            // Délégation repassée en mode plan → plus servie.
            await users.close();
            await channel.close();
            await start({ featurePolicy: allowAutonomy });
            fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!.mode = 'plan';
            expect(await pending()).toEqual([]);
        });
    });
});

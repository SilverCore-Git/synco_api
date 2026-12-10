import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps } from './conversationTestApp.js';
import { W, seedWorld, sre1 } from './conversationFixtures.js';
import { makeCtx, type ServiceCtx } from './conversationResult.js';
import { readKeyChain } from './conversationE2ee.js';
import { listHeldKeys, wakeAwaitingKey } from './delegationService.js';
import { parseAwaitingKey } from './conversationValidation.js';
import { upgradeConversationEnvelope, countLegacyConversationKeys } from './conversationLifecycle.js';
import type { AuthorizedConversation } from './conversationLease.js';

/**
 * Rotation des clés côté canal du runtime et L00h (docs/plan/14 §7, §8.4) sur la FakeDb : maillons servis sous les contrôles de
 * lecture du canal, réveil d'`awaiting_key` par version minimale, mise à niveau de l'enveloppe d'une CK.
 */

let fake: FakeDb;
let ctx: ServiceCtx;
let conv: AuthorizedConversation;

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const t = makeTestDeps(fake);
    ctx = await makeCtx(t.deps);
    conv = {
        session: { id: 'conv-a', userId: W.A, orgId: W.O1, status: 'running', rev: 0, leaseEpoch: 1, runtimeId: W.R1 },
        authId: 'auth-a',
        delegationId: 'd-a',
    };
    fake.seed('aiRuntimeDelegation', {
        id: 'd-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
        expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
        status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd-a', kind: 'thread', ref: W.T1, version: 1, ciphertext: sre1('t1'), writtenBy: 'client' });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd-a', kind: 'space', ref: W.S1, version: 1, ciphertext: sre1('s1'), writtenBy: 'client' });
});

const chain = (n: number): string => `skc1.${String(n).repeat(80)}`;
const seedLinks = (kind: 'thread' | 'space', ref: string, upTo: number): void => {
    for (let v = 2; v <= upTo; v++) fake.seed('e2eeKeyChainLink', { kind, ref, version: v, chain: chain(v), createdBy: W.B });
};

describe('maillons de la chaîne par le canal du runtime (14 §7)', () => {
    test('salon délégué : maillons de la version courante vers le bas, borné par limit, next pour la suite', async () => {
        fake.rows('thread').find((t) => t.id === W.T1)!.keyVersion = 4;
        seedLinks('thread', W.T1, 4);
        const all = await readKeyChain(ctx, conv, 'thread', W.T1, undefined, 100);
        expect(all).toEqual({ ok: true, value: { links: [{ version: 4, chain: chain(4) }, { version: 3, chain: chain(3) }, { version: 2, chain: chain(2) }], next: null } });
        const first = await readKeyChain(ctx, conv, 'thread', W.T1, undefined, 2);
        expect(first).toEqual({ ok: true, value: { links: [{ version: 4, chain: chain(4) }, { version: 3, chain: chain(3) }], next: 2 } });
        // `from` plus haut que la version courante : plafonné à la courante, jamais une version future.
        const capped = await readKeyChain(ctx, conv, 'thread', W.T1, 99, 100);
        expect(capped.ok && capped.value.links[0]?.version).toBe(4);
    });

    test('espace : version courante = la plus haute WorkspaceKey', async () => {
        fake.seed('workspaceKey', { workspaceId: W.S1, userId: W.A, version: 3, encryptedKey: 'k3' });
        seedLinks('space', W.S1, 3);
        const r = await readKeyChain(ctx, conv, 'space', W.S1, undefined, 100);
        expect(r.ok && r.value.links.map((l) => l.version)).toEqual([3, 2]);
    });

    test('mêmes refus que les autres lectures : autre org, sans accès, clé non déléguée', async () => {
        seedLinks('thread', W.T3, 2);
        expect(await readKeyChain(ctx, conv, 'thread', W.T3, undefined, 100)).toEqual({ ok: false, code: 'out_of_scope' });
        expect(await readKeyChain(ctx, conv, 'thread', 'inconnu', undefined, 100)).toEqual({ ok: false, code: 'out_of_scope' });
        // Salon privé de B : A n'y a pas accès.
        expect(await readKeyChain(ctx, conv, 'thread', W.TP, undefined, 100)).toEqual({ ok: false, code: 'forbidden' });
        // T2 : accès, mais aucune entrée dans la délégation.
        expect(await readKeyChain(ctx, conv, 'thread', W.T2, undefined, 100)).toEqual({ ok: false, code: 'key_not_delegated' });
    });
});

describe('awaitingKey avec version minimale (14 §7)', () => {
    test('forme : <kind>:<ref> ou <kind>:<ref>@<n>', () => {
        expect(parseAwaitingKey('thread:t1')).toEqual({ kind: 'thread', ref: 't1', minVersion: 1 });
        expect(parseAwaitingKey('space:s1@3')).toEqual({ kind: 'space', ref: 's1', minVersion: 3 });
        for (const bad of ['thread:t1@0', 'thread:t1@', 'thread:t1@x', 'conv:c@2', 'thread:@2', 'thread:a@2@3']) expect(parseAwaitingKey(bad)).toBeNull();
    });

    test('une entrée de version inférieure ne réveille pas, une entrée de version ≥ min réveille', async () => {
        fake.seed('aiChatSession', { id: 'conv-w', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'awaiting_key', awaitingKey: `thread:${W.T1}@3` });
        fake.seed('aiSessionAuthorization', { id: 'auth-w', sessionId: 'conv-w', activeSessionId: 'conv-w', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: 'd-a' });
        const old = [{ kind: 'thread' as const, ref: W.T1, version: 2, ciphertext: sre1('v2') }];
        await wakeAwaitingKey(ctx, W.A, W.R1, 'd-a', old);
        expect(fake.rows('aiChatSession').find((s) => s.id === 'conv-w')!.status).toBe('awaiting_key');
        const fresh = [{ kind: 'thread' as const, ref: W.T1, version: 3, ciphertext: sre1('v3') }];
        await wakeAwaitingKey(ctx, W.A, W.R1, 'd-a', fresh);
        expect(fake.rows('aiChatSession').find((s) => s.id === 'conv-w')!.status).toBe('queued');
    });

    test('sans version minimale (ancien format) : toute version réveille', async () => {
        fake.seed('aiChatSession', { id: 'conv-w', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'awaiting_key', awaitingKey: `space:${W.S1}` });
        await wakeAwaitingKey(ctx, W.A, W.R1, 'd-a', [{ kind: 'space', ref: W.S1, version: 1, ciphertext: sre1('s') }]);
        expect(fake.rows('aiChatSession').find((s) => s.id === 'conv-w')!.status).toBe('queued');
    });
});

describe('clés détenues : version de la copie de salon (14 §7)', () => {
    test('listHeldKeys porte ThreadKey.version, pas 1 en dur', async () => {
        fake.rows('threadKey').find((k) => k.threadId === W.T1 && k.userId === W.A)!.version = 3;
        const held = await listHeldKeys(ctx, W.A, W.O1);
        expect(held.find((k) => k.kind === 'thread' && k.ref === W.T1)?.version).toBe(3);
        expect(held.find((k) => k.kind === 'thread' && k.ref === W.T2)?.version).toBe(1);
    });
});

describe('L00h : mise à niveau de l\'enveloppe d\'une CK (14 §8.4)', () => {
    beforeEach(() => {
        fake.seed('aiChatSession', { id: 'conv-k', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'idle' });
        fake.seed('aiConversationKey', { sessionId: 'conv-k', userId: W.A, version: 1, encryptedKey: 'rsa', creatorId: W.A, commitment: 'old-c', signature: 'old-s' });
    });
    const body = { envelopeCtxVersion: 2 as const, commitment: 'new-c', signature: 'new-s' };
    const row = () => fake.rows('aiConversationKey').find((k) => k.sessionId === 'conv-k')!;

    test('ancienne enveloppe : passée en v2, creatorId posé par l\'API', async () => {
        expect(await countLegacyConversationKeys(ctx)).toBe(1);
        expect(await upgradeConversationEnvelope(ctx, W.A, W.O1, 'conv-k', body)).toEqual({ ok: true, value: { envelopeCtxVersion: 2 } });
        expect(row()).toMatchObject({ envelopeCtxVersion: 2, commitment: 'new-c', signature: 'new-s', creatorId: W.A });
        expect(await countLegacyConversationKeys(ctx)).toBe(0);
    });

    test('déjà v2 : mêmes valeurs → idempotent, autres valeurs → envelope_exists, rien n\'est écrasé', async () => {
        await upgradeConversationEnvelope(ctx, W.A, W.O1, 'conv-k', body);
        expect(await upgradeConversationEnvelope(ctx, W.A, W.O1, 'conv-k', body)).toEqual({ ok: true, value: { envelopeCtxVersion: 2 } });
        expect(await upgradeConversationEnvelope(ctx, W.A, W.O1, 'conv-k', { ...body, signature: 'autre' })).toEqual({ ok: false, code: 'envelope_exists' });
        expect(row().signature).toBe('new-s');
    });

    test('propriétaire seulement : un autre membre, une autre org ou une conversation inconnue → not_found', async () => {
        expect(await upgradeConversationEnvelope(ctx, W.B, W.O1, 'conv-k', body)).toEqual({ ok: false, code: 'not_found' });
        expect(await upgradeConversationEnvelope(ctx, W.A, W.O2, 'conv-k', body)).toEqual({ ok: false, code: 'not_found' });
        expect(await upgradeConversationEnvelope(ctx, W.A, W.O1, 'inconnue', body)).toEqual({ ok: false, code: 'not_found' });
        expect(row().envelopeCtxVersion ?? null).toBeNull();
    });
});

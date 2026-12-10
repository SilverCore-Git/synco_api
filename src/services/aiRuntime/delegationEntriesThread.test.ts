import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld, sre1 } from './conversationFixtures.js';
import { makeCtx, type ServiceCtx } from './conversationResult.js';
import { removeEntriesForThread } from './delegationService.js';

let fake: FakeDb;
let ctx: ServiceCtx;
let recorded: Recorded;

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const t = makeTestDeps(fake);
    recorded = t.recorded;
    ctx = await makeCtx(t.deps);
    fake.seed('aiRuntimeDelegation', {
        id: 'd-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(),
        expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
        status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    for (const [kind, ref] of [['thread', W.T1], ['thread', W.T2], ['space', W.S1]] as const) {
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd-a', kind, ref, version: 1, ciphertext: sre1(ref), writtenBy: 'client' });
    }
});

describe('retrait d\'accès à un salon (remove_thread_members)', () => {
    test('seule l\'entrée du salon quitte les délégations actives des retirés, le runtime est notifié', async () => {
        await removeEntriesForThread(ctx, [W.A], W.T2);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => e.ref).sort()).toEqual([W.S1, W.T1].sort());
        expect(recorded.notifications).toEqual([{
            runtimeId: W.R1,
            event: { type: 'delegation.entries_removed', delegationId: 'd-a', entries: [{ kind: 'thread', ref: W.T2, version: 1 }] },
        }]);
    });

    test('un autre utilisateur ou une liste vide : rien ne change', async () => {
        await removeEntriesForThread(ctx, [], W.T2);
        await removeEntriesForThread(ctx, ['personne'], W.T2);
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(3);
        expect(recorded.notifications).toEqual([]);
    });
});

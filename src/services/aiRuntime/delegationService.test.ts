import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld, sre1 } from './conversationFixtures.js';
import { makeCtx, type ServiceCtx } from './conversationResult.js';
import { removeEntriesForSpace, revokeDelegations } from './delegationService.js';

// Départ d'un membre et perte d'accès à un espace (03 §8, appelés par membershipRevocation.ts).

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

describe('révocations liées aux appartenances', () => {
    test("perte d'accès à un espace : entrées de l'espace et de ses salons retirées, runtime notifié", async () => {
        await removeEntriesForSpace(ctx, [W.A], W.S1, [W.T2]);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => e.ref)).toEqual([W.T1]);
        expect(recorded.notifications).toEqual([{
            runtimeId: W.R1,
            event: { type: 'delegation.entries_removed', delegationId: 'd-a', entries: [{ kind: 'thread', ref: W.T2, version: 1 }, { kind: 'space', ref: W.S1, version: 1 }] },
        }]);
    });

    test("départ de l'org : délégation révoquée (member_left), seulement dans cette org", async () => {
        fake.seed('aiRuntimeDelegation', {
            id: 'd-a2', userId: W.A, orgId: W.O2, runtimeId: W.R2, scope: 'org', issuedAt: fake.now(),
            expiresAt: new Date(fake.now().getTime() + 86_400_000), wrap: 'srd1.a.b', mandateSignature: 's', wrapHash: 'h',
            status: 'active', activeKey: `${W.A}:${W.R2}`,
        });
        expect(await revokeDelegations(ctx, { orgId: W.O1, userId: W.A }, 'member_left')).toEqual(['d-a']);
        expect(fake.rows('aiRuntimeDelegation').map((d) => [d.id, d.status, d.revokedReason])).toEqual([
            ['d-a', 'revoked', 'member_left'],
            ['d-a2', 'active', null],
        ]);
    });
});

import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld, sre1 } from './conversationFixtures.js';
import { makeCtx, type ServiceCtx } from './conversationResult.js';
import { adminRevokeDelegation, removeEntriesForSpace, revokeBannedUserDelegations, revokeDelegations, sweepOrphanDelegations, userRevokedUntil } from './delegationService.js';
import { expireDelegations } from './runtimeMaintenance.js';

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

describe('Q13 = A : user.revoked à chaque révocation de toutes les délégations d’un utilisateur (L03c)', () => {
    const userRevoked = () => recorded.notifications.filter((n) => n.event.type === 'user.revoked');
    const expected = () => [{ runtimeId: W.R1, event: { type: 'user.revoked' as const, userId: W.A, until: userRevokedUntil(fake.now()) } }];

    test('until = borne haute de la seconde courante (un ticket émis dans la même seconde est refusé)', () => {
        expect(userRevokedUntil(new Date(1_795_000_000_000))).toBe(1_795_000_000);
        expect(userRevokedUntil(new Date(1_795_000_000_001))).toBe(1_795_000_001);
    });

    for (const reason of ['user_revoked', 'admin_revoked', 'member_left', 'member_not_allowed', 'org_banned', 'ai_disabled', 'runtime_disabled', 'account_deleted'] as const) {
        test(`${reason} → delegation.revoked puis user.revoked { userId, until = maintenant }`, async () => {
            fake.advance(123);
            await revokeDelegations(ctx, { orgId: W.O1, userId: W.A }, reason);
            expect(userRevoked()).toEqual(expected());
            const types = recorded.notifications.map((n) => n.event.type);
            expect(types.indexOf('user.revoked')).toBeGreaterThan(types.indexOf('delegation.revoked'));
        });
    }

    test('révocation par un admin d’une délégation désignée', async () => {
        expect(await adminRevokeDelegation(ctx, W.O1, 'd-a')).toEqual({ ok: true, value: { revoked: true } });
        expect(userRevoked()).toEqual(expected());
    });

    test('départ constaté par la maintenance (sweepOrphanDelegations)', async () => {
        fake.setTable('orgMember', fake.rows('orgMember').filter((m) => !(m.userId === W.A && m.organizationId === W.O1)));
        await sweepOrphanDelegations(ctx);
        expect(userRevoked()).toEqual(expected());
    });

    test('bannissement de l’utilisateur', async () => {
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = fake.now();
        await revokeBannedUserDelegations(ctx, W.A);
        expect(userRevoked()).toEqual(expected());
    });

    test('pas pour une expiration ni pour une délégation déjà révoquée', async () => {
        fake.rows('aiRuntimeDelegation')[0].expiresAt = new Date(fake.now().getTime() - 1);
        await expireDelegations(ctx);
        expect(fake.rows('aiRuntimeDelegation')[0].status).toBe('expired');
        await revokeDelegations(ctx, { userId: W.A }, 'user_revoked');
        expect(userRevoked()).toEqual([]);
    });
});

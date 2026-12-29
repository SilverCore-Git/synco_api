import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { randomUUID } from 'node:crypto';

/**
 * Passage des salons et des espaces au post-quantique (E2EE v5, D11, D14) contre une vraie base : rotation demandée quand
 * tous les détenteurs sont en v5, sans bloquer les écritures ; à l'échéance, sans les comptes non migrés, quel que soit le
 * chemin d'écriture. Ignoré sans DATABASE_URL.
 */
mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const CHAIN = `skc1.${'A'.repeat(80)}`;
const SAVED = ['E2EE_KEY_ROTATION', 'E2EE_V5', 'E2EE_V5_MIGRATION_OPENS_AT'].map((k) => [k, process.env[k]] as const);
const opened = (days: number) => { process.env.E2EE_V5_MIGRATION_OPENS_AT = new Date(Date.now() - days * DAY).toISOString(); };

run('passage des salons et des espaces au post-quantique (base)', () => {
    const [A, B, C, ORG, SPACE, THREAD] = Array.from({ length: 6 }, () => randomUUID()) as [string, string, string, string, string, string];
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let svc: typeof import('./keyRotationService.js');
    let planner: typeof import('./pqUpgradePlanner.js');
    const pending = () => prisma.e2eeKeyRotation.findMany({ where: { orgId: ORG, completedAt: null }, orderBy: { kind: 'asc' } });

    beforeAll(async () => {
        process.env.E2EE_KEY_ROTATION = 'on';
        process.env.E2EE_V5 = 'on';
        opened(1);
        ({ prisma } = await import('@/lib/prisma.js'));
        svc = await import('./keyRotationService.js');
        planner = await import('./pqUpgradePlanner.js');
        for (const id of [A, B, C]) {
            await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: `pub-${id}`, e2eeV5At: id === C ? null : new Date() } });
        }
        await prisma.organization.create({ data: { id: ORG, ownerId: A, name: ORG } });
        for (const userId of [A, B, C]) await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === A ? 'OWNER' : 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'S', ownerId: A, membersId: [A, B, C] } });
        const category = await prisma.category.create({ data: { index: 0, name: 'C', workspaceId: SPACE, ownerId: A, membersId: [A, B, C] } });
        await prisma.thread.create({ data: { id: THREAD, categoryId: category.id, index: 0, name: 'T', workspaceId: SPACE, ownerId: A, membersId: [A, B, C], isPrivate: true } });
        for (const userId of [A, B, C]) {
            await prisma.threadKey.create({ data: { threadId: THREAD, userId, encryptedKey: `k-${userId}` } });
            await prisma.workspaceKey.create({ data: { workspaceId: SPACE, userId, version: 1, encryptedKey: `w-${userId}` } });
        }
    });

    afterAll(async () => {
        for (const [k, v] of SAVED) if (v === undefined) delete process.env[k]; else process.env[k] = v;
        const ids = (await prisma.e2eeKeyRotation.findMany({ where: { orgId: ORG }, select: { id: true } })).map((r) => r.id);
        await prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId: { in: ids } } });
        await prisma.e2eeKeyRotation.deleteMany({ where: { orgId: ORG } });
        await prisma.e2eeKeyChainLink.deleteMany({ where: { ref: { in: [THREAD, SPACE] } } });
        await prisma.threadKey.deleteMany({ where: { threadId: THREAD } });
        await prisma.thread.deleteMany({ where: { id: THREAD } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workspaceKey.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: [A, B, C] } } });
        await prisma.$disconnect();
    });

    test('migration fermée, ou un membre encore en v4 : rien n est demandé', async () => {
        delete process.env.E2EE_V5_MIGRATION_OPENS_AT;
        await planner.planPqUpgrades();
        expect(await pending()).toHaveLength(0);
        opened(1);
        await planner.planPqUpgrades();
        expect(await pending()).toHaveLength(0);
    });

    test('tous en v5 : espace et salon demandés une seule fois, écritures toujours permises', async () => {
        await prisma.user.update({ where: { id: C }, data: { e2eeV5At: new Date() } });
        await planner.planPqUpgrades();
        await planner.planPqUpgrades();
        expect((await pending()).map((r) => [r.kind, r.ref, r.reason])).toEqual([['space', SPACE, 'pq_upgrade'], ['thread', THREAD, 'pq_upgrade']]);
        expect(await svc.guardThreadWrite(THREAD, 1)).toEqual({ ok: true, version: 1 });
        expect(await svc.guardSpaceWrite(SPACE, 1)).toMatchObject({ ok: true });
        const listed = await svc.listPending(A, ORG);
        expect(listed.ok && listed.data.pending.every((p) => p.background === true)).toBe(true);
    });

    test('un membre v4 arrivé depuis la demande : la demande est retirée au moment du bail', async () => {
        await prisma.user.update({ where: { id: C }, data: { e2eeV5At: null } });
        expect(await svc.claimRotation(A, 'space', SPACE, false)).toMatchObject({ ok: false, error: 'no_rotation' });
        expect((await pending()).map((r) => r.kind)).toEqual(['thread']);
    });

    test('un retrait pendant la demande la rend bloquante', async () => {
        await prisma.$transaction((tx) => svc.requireRotationsLocked(tx, { userIds: [B], threadIds: [THREAD], spaceIds: [], reason: 'member_removed' }));
        expect((await pending()).map((r) => [r.kind, r.reason])).toEqual([['thread', 'member_removed']]);
        expect(await svc.guardThreadWrite(THREAD, 1)).toMatchObject({ ok: false, error: 'key_rotation_required' });
        await prisma.e2eeKeyRotation.deleteMany({ where: { orgId: ORG } });
    });

    test('à l échéance : rotation sans le compte non migré, qui ne peut ni la prendre ni recevoir de copie', async () => {
        opened(31);
        await planner.planPqUpgrades();
        expect((await pending()).map((r) => r.kind)).toEqual(['space', 'thread']);
        expect(await svc.claimRotation(C, 'thread', THREAD, false)).toMatchObject({ ok: false, status: 403, error: 'v5_required' });
        const listed = await svc.listPending(C, ORG);
        expect(listed.ok && listed.data.pending).toEqual([]);

        const claim = await svc.claimRotation(A, 'thread', THREAD, false);
        if (!claim.ok) throw new Error(claim.error);
        const { rotationId, epoch } = claim.data;
        await svc.stageCopies(A, rotationId, epoch, [A, B, C].map((userId) => ({ userId, encryptedKey: `pq1:${userId}` })));
        expect(await svc.commitRotation(A, rotationId, { epoch, commitment: 'c', signature: 's', chain: CHAIN })).toEqual({ ok: true, data: { version: 2 } });
        const rows = await prisma.threadKey.findMany({ where: { threadId: THREAD } });
        expect(rows.map((r) => r.userId).sort()).toEqual([A, B].sort());
        expect(rows.every((r) => r.pq && r.version === 2)).toBe(true);
        // Le compte écarté reste membre du salon.
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: THREAD } })).membersId).toContain(C);
        // Rien de plus à renouveler pour ce salon.
        await planner.planPqUpgrades();
        expect((await pending()).map((r) => r.kind)).toEqual(['space']);
    });

    test('copies écartées après l échéance, jamais avant', async () => {
        const { allowedCopies } = await import('./newKeyRecipients.js');
        const copies = [{ userId: A }, { userId: C }];
        expect(await allowedCopies(prisma, copies)).toEqual([{ userId: A }]);
        opened(1);
        expect(await allowedCopies(prisma, copies)).toEqual(copies);
    });
});

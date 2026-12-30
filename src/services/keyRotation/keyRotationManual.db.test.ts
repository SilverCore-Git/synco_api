import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Nouvelle clé demandée à la main par une personne qui gère le salon, `E2EE_KEY_ROTATION` coupé : elle aboutit, un
 * renouvellement interrompu se reprend, et rien d'autre n'est exigé ni permis. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;
const CHAIN = `skc1.${'A'.repeat(80)}`;

run('nouvelle clé demandée à la main, renouvellements coupés', () => {
    const RUN = `krman-${Date.now()}`;
    const ORG = `${RUN}-o`;
    const OWNER = `${RUN}-owner`; // propriétaire de l'org
    const A = `${RUN}-a`;         // a créé le salon
    const B = `${RUN}-b`;         // simple membre
    const OUT = `${RUN}-x`;       // hors de l'org
    const SPACE = `${RUN}-s`;
    const THREAD = `${RUN}-t`;
    const USERS = [OWNER, A, B, OUT];
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let svc: typeof import('./keyRotationService.js');
    const previous = process.env.E2EE_KEY_ROTATION;

    beforeAll(async () => {
        delete process.env.E2EE_KEY_ROTATION;
        ({ prisma } = await import('@/lib/prisma.js'));
        svc = await import('./keyRotationService.js');
        for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: `pub-${id}` } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: ORG } });
        for (const userId of [OWNER, A, B]) await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'S', ownerId: OWNER, membersId: [OWNER, A, B] } });
        const category = await prisma.category.create({ data: { index: 0, name: 'C', workspaceId: SPACE, ownerId: OWNER, membersId: [OWNER, A, B] } });
        // Salon public de l'espace : le cas courant.
        await prisma.thread.create({ data: { id: THREAD, categoryId: category.id, index: 0, name: 'T', workspaceId: SPACE, ownerId: A, membersId: [], isPrivate: false } });
        for (const userId of [OWNER, A, B]) await prisma.threadKey.create({ data: { threadId: THREAD, userId, encryptedKey: `k-${userId}` } });
    });

    afterAll(async () => {
        if (previous === undefined) delete process.env.E2EE_KEY_ROTATION; else process.env.E2EE_KEY_ROTATION = previous;
        const ids = (await prisma.e2eeKeyRotation.findMany({ where: { orgId: ORG }, select: { id: true } })).map((r) => r.id);
        await prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId: { in: ids } } });
        await prisma.e2eeKeyRotation.deleteMany({ where: { orgId: ORG } });
        await prisma.e2eeKeyChainLink.deleteMany({ where: { ref: THREAD } });
        await prisma.threadKey.deleteMany({ where: { threadId: THREAD } });
        await prisma.thread.deleteMany({ where: { id: THREAD } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: USERS } } });
        await prisma.$disconnect();
    });

    const claim = async (user: string, manual: boolean, now?: Date) => {
        const r = await svc.claimRotation(user, 'thread', THREAD, manual, now);
        return r.ok ? { status: 200, data: r.data } : { status: r.status, data: null };
    };

    test("simple membre, personne extérieure, ou sans demande explicite : refusé, aucune ligne créée", async () => {
        expect((await claim(B, true)).status).toBe(404);
        expect((await claim(OUT, true)).status).toBe(403);
        expect((await claim(A, false)).status).toBe(404);
        expect(await prisma.e2eeKeyRotation.count({ where: { ref: THREAD } })).toBe(0);
        // un retrait n'exige toujours rien
        expect(await svc.requireRotationsLocked(prisma, { spaceIds: [], threadIds: [THREAD], userIds: [B], reason: 'member_removed' })).toEqual([]);
    });

    test("le créateur du salon l'obtient ; interrompue, elle est reprise par un autre membre ; puis l'écriture passe en version 2", async () => {
        const start = new Date();
        expect((await claim(A, true, start)).data).toMatchObject({ fromVersion: 1, toVersion: 2, recipientCount: 3 });
        expect(await svc.guardThreadWrite(THREAD, 1)).toMatchObject({ ok: false, error: 'key_rotation_required' });
        const later = new Date(start.getTime() + svc.CLAIM_TTL_MS + 1000);
        const taken = await claim(B, false, later);
        expect(taken.status).toBe(200);
        const { rotationId, epoch } = taken.data!;
        const copies = [OWNER, A, B].map((userId) => ({ userId, encryptedKey: `n-${userId}` }));
        expect((await svc.stageCopies(B, rotationId, epoch, copies, later)).ok).toBe(true);
        expect(await svc.commitRotation(B, rotationId, { epoch, commitment: 'c', signature: 's', chain: CHAIN }, later)).toEqual({ ok: true, data: { version: 2 } });
        expect((await svc.guardThreadWrite(THREAD, 2)).ok).toBe(true);
        expect((await claim(B, false)).status).toBe(404);
    });

    test("le propriétaire de l'organisation peut aussi en créer une", async () => {
        expect((await claim(OWNER, true)).data).toMatchObject({ fromVersion: 2, toVersion: 3 });
    });

    for (const reason of ['member_removed', 'pq_upgrade']) {
        test(`une rotation « ${reason} » en attente ne bloque pas la demande explicite, qui la remplace`, async () => {
            await prisma.e2eeKeyRotation.deleteMany({ where: { ref: THREAD } });
            await prisma.e2eeKeyRotation.create({ data: { kind: 'thread', ref: THREAD, orgId: ORG, fromVersion: 2, reason } });
            expect((await svc.guardThreadWrite(THREAD, 2)).ok).toBe(true);
            expect((await claim(B, false)).status).toBe(404);
            expect((await claim(B, true)).status).toBe(404);
            expect((await claim(A, true)).data).toMatchObject({ fromVersion: 2, toVersion: 3 });
            expect(await svc.guardThreadWrite(THREAD, 2)).toMatchObject({ ok: false, error: 'key_rotation_required' });
        });
    }
});

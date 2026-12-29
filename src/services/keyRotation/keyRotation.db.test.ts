import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Rotation des clés de salon et d'espace contre une vraie base (docs/plan/14 §10) : un retrait crée la rotation exigée, aucune
 * écriture sous l'ancienne version, un seul bail, époque perdue, commit complet, copie d'un retiré écartée, maillon créé.
 * Ignoré sans DATABASE_URL et tant que le schéma de la rotation n'est pas appliqué (`prisma db push`). Données sous un préfixe unique, supprimées à la fin.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

/** La table de rotation existe-t-elle ? Sinon (avant `prisma db push`), la suite est ignorée au lieu d'échouer. */
async function schemaReady(): Promise<boolean> {
    if (!process.env.DATABASE_URL) return false;
    try {
        const { prisma } = await import('@/lib/prisma.js');
        await prisma.e2eeKeyRotation.count();
        await prisma.thread.findFirst({ select: { keyVersion: true } });
        return true;
    } catch {
        return false;
    }
}

const run = (await schemaReady()) ? describe : describe.skip;
const CHAIN = `skc1.${'A'.repeat(80)}`;

run('rotation des clés (base)', () => {
    const RUN = `krot-${Date.now()}`;
    const ORG = `${RUN}-o`;
    const A = `${RUN}-a`; // propriétaire de l'org et rotateur
    const B = `${RUN}-b`;
    const C = `${RUN}-c`; // retiré
    const SPACE = `${RUN}-s`;
    const THREAD = `${RUN}-t`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let svc: typeof import('./keyRotationService.js');
    const previous = process.env.E2EE_KEY_ROTATION;

    beforeAll(async () => {
        process.env.E2EE_KEY_ROTATION = 'on';
        ({ prisma } = await import('@/lib/prisma.js'));
        svc = await import('./keyRotationService.js');
        for (const id of [A, B, C]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: `pub-${id}` } });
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
        if (previous === undefined) delete process.env.E2EE_KEY_ROTATION; else process.env.E2EE_KEY_ROTATION = previous;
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

    test('le départ de l org crée la rotation de chaque clé détenue, et rien n est écrit sous l ancienne version', async () => {
        const { revokeOrgMembership } = await import('@/services/membershipRevocation.js');
        const member = await prisma.orgMember.findFirstOrThrow({ where: { organizationId: ORG, userId: C } });
        await revokeOrgMembership(ORG, member.id, C, 'member_left');
        const rows = await prisma.e2eeKeyRotation.findMany({ where: { orgId: ORG }, orderBy: { kind: 'asc' } });
        expect(rows.map((r) => [r.kind, r.ref, r.fromVersion, r.reason])).toEqual([['space', SPACE, 1, 'member_left'], ['thread', THREAD, 1, 'member_left']]);
        expect(await svc.guardThreadWrite(THREAD, 1)).toEqual({ ok: false, status: 409, error: 'key_rotation_required' });
        expect(await svc.guardThreadWrite(THREAD, undefined)).toEqual({ ok: false, status: 409, error: 'key_rotation_required' });
        expect(await svc.guardSpaceWrite(SPACE, 1)).toEqual({ ok: false, status: 409, error: 'key_rotation_required' });
        // Un second retrait avant le commit ne crée rien de plus (skipDuplicates).
        await svc.requireRotationsOp(prisma, rows.map((r) => ({ kind: r.kind as 'thread' | 'space', ref: r.ref, orgId: ORG, fromVersion: 1, reason: 'member_removed' as const })))?.then(() => undefined);
        expect(await prisma.e2eeKeyRotation.count({ where: { orgId: ORG } })).toBe(2);
    });

    test('réglage recoupé avec une rotation en attente : l écriture reprend, la rotation repart quand il revient', async () => {
        process.env.E2EE_KEY_ROTATION = 'off';
        try {
            expect(await svc.claimRotation(A, 'thread', THREAD, false)).toMatchObject({ ok: false, status: 404, error: 'no_rotation' });
            expect(await svc.guardThreadWrite(THREAD, 1)).toEqual({ ok: true, version: 1 });
            expect(await svc.guardSpaceWrite(SPACE, 1)).toEqual({ ok: true, version: 1 });
            expect(await svc.listPending(A, ORG)).toEqual({ ok: true, data: { pending: [] } });
        } finally {
            process.env.E2EE_KEY_ROTATION = 'on';
        }
        expect(await svc.guardThreadWrite(THREAD, 1)).toEqual({ ok: false, status: 409, error: 'key_rotation_required' });
        const listed = await svc.listPending(A, ORG);
        expect(listed.ok && listed.data.pending.length).toBe(2);
    });

    test('deux prétendants : un seul bail ; bail expiré repris, l ancienne époque est perdue', async () => {
        const now = new Date();
        const a = await svc.claimRotation(A, 'thread', THREAD, false, now);
        expect(a.ok).toBe(true);
        const b = await svc.claimRotation(B, 'thread', THREAD, false, now);
        expect(b).toMatchObject({ ok: false, status: 409, error: 'rotation_claimed' });
        if (!a.ok) throw new Error('bail');
        // Les copies de l'époque 1 sont déposées, puis le bail expire et B le reprend.
        expect((await svc.stageCopies(A, a.data.rotationId, a.data.epoch, [{ userId: A, encryptedKey: 'x' }], now)).ok).toBe(true);
        const later = new Date(now.getTime() + svc.CLAIM_TTL_MS + 1000);
        const b2 = await svc.claimRotation(B, 'thread', THREAD, false, later);
        expect(b2.ok).toBe(true);
        if (!b2.ok) throw new Error('bail');
        expect(b2.data.epoch).toBe(a.data.epoch + 1);
        expect(await prisma.e2eeKeyRotationCopy.count({ where: { rotationId: a.data.rotationId } })).toBe(0);
        // Commit tardif de l'époque perdue : rien n'est écrit.
        const late = await svc.commitRotation(A, a.data.rotationId, { epoch: a.data.epoch, commitment: 'c', signature: 's', chain: CHAIN }, later);
        expect(late).toMatchObject({ ok: false, status: 409, error: 'rotation_lost' });
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: THREAD } })).keyVersion).toBe(1);
        // B prépare : copie pour lui seul, A oublié → incomplet ; puis complet avec une copie pour C (retiré) écartée.
        const id = b2.data.rotationId;
        await svc.stageCopies(B, id, b2.data.epoch, [{ userId: B, encryptedKey: 'kb' }], later);
        const incomplete = await svc.commitRotation(B, id, { epoch: b2.data.epoch, commitment: 'c', signature: 's', chain: CHAIN }, later);
        expect(incomplete).toMatchObject({ ok: false, status: 400, error: 'rotation_incomplete' });
        expect((await prisma.e2eeKeyRotation.findUniqueOrThrow({ where: { id } })).completedAt).toBeNull();
        await svc.stageCopies(B, id, b2.data.epoch, [{ userId: A, encryptedKey: 'ka' }, { userId: C, encryptedKey: 'kc' }], later);
        const done = await svc.commitRotation(B, id, { epoch: b2.data.epoch, commitment: 'c', signature: 's', chain: CHAIN }, later);
        expect(done).toEqual({ ok: true, data: { version: 2 } });
        const keys = await prisma.threadKey.findMany({ where: { threadId: THREAD }, orderBy: { userId: 'asc' } });
        expect(keys.map((k) => [k.userId, k.version, k.encryptedKey, k.creatorId])).toEqual([[A, 2, 'ka', B], [B, 2, 'kb', B]]);
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: THREAD } })).keyVersion).toBe(2);
        expect(await prisma.e2eeKeyChainLink.findUniqueOrThrow({ where: { kind_ref_version: { kind: 'thread', ref: THREAD, version: 2 } } })).toMatchObject({ chain: CHAIN, createdBy: B });
        // Plus rien en attente ; l'ancienne version est refusée, la nouvelle acceptée.
        expect(await svc.guardThreadWrite(THREAD, 1)).toEqual({ ok: false, status: 409, error: 'key_rotated' });
        expect(await svc.guardThreadWrite(THREAD, undefined)).toEqual({ ok: false, status: 409, error: 'key_rotated' });
        expect(await svc.guardThreadWrite(THREAD, 2)).toEqual({ ok: true, version: 2 });
        expect(await svc.guardThreadWrite(THREAD, 0)).toEqual({ ok: false, status: 400, error: 'invalid_body' });
    });
});

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';

/**
 * Courses retrait / commit / écriture contre une vraie base (docs/plan/14 §4.6, PC118, PC119) : le verrou de ligne fait
 * attendre l'un sur l'autre, dans les deux ordres. Une transaction « bloquante » tient le verrou de la ligne du salon et
 * y joue le premier acteur ; le second, lancé pendant ce temps, doit attendre puis relire l'état committé.
 * Ignoré sans DATABASE_URL et tant que le schéma de la rotation n'est pas appliqué (`prisma db push`).
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

async function schemaReady(): Promise<boolean> {
    if (!process.env.DATABASE_URL) return false;
    try {
        const { prisma } = await import('@/lib/prisma.js');
        await prisma.e2eeKeyRotation.count();
        await prisma.workSpace.findFirst({ select: { keyEpoch: true } });
        return true;
    } catch {
        return false;
    }
}

const run = (await schemaReady()) ? describe : describe.skip;
const CHAIN = `skc1.${'B'.repeat(80)}`;
/** Laisse au second acteur le temps d'atteindre le verrou (attente passive, aucune charge). */
const settle = () => new Promise((r) => setTimeout(r, 300));

run('rotation des clés : courses (base)', () => {
    const RUN = `krace-${Date.now()}`;
    const ORG = `${RUN}-o`;
    const A = `${RUN}-a`; // propriétaire de l'org, du salon, rotateur
    const B = `${RUN}-b`;
    const C = `${RUN}-c`; // retiré
    const D = `${RUN}-d`; // détenteur d'une copie SANS accès actuel (PC119)
    const SPACE = `${RUN}-s`;
    const THREAD = `${RUN}-t`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let svc: typeof import('./keyRotationService.js');
    const previous = process.env.E2EE_KEY_ROTATION;

    beforeAll(async () => {
        process.env.E2EE_KEY_ROTATION = 'on';
        ({ prisma } = await import('@/lib/prisma.js'));
        svc = await import('./keyRotationService.js');
        for (const id of [A, B, C, D]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: `pub-${id}` } });
        await prisma.organization.create({ data: { id: ORG, ownerId: A, name: ORG } });
        for (const userId of [A, B, C, D]) await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === A ? 'OWNER' : 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'S', ownerId: A, membersId: [A, B, C, D] } });
        await prisma.category.create({ data: { index: 0, name: 'C', workspaceId: SPACE, ownerId: A, membersId: [A, B, C] } });
    });

    /** Salon privé neuf (A, B, C membres ; D détient une copie sans en être membre) et rotation exigée v1 prise par A. */
    async function freshThread(): Promise<{ rotationId: string; epoch: number }> {
        await prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId: { in: (await prisma.e2eeKeyRotation.findMany({ where: { orgId: ORG }, select: { id: true } })).map((r) => r.id) } } });
        await prisma.e2eeKeyRotation.deleteMany({ where: { orgId: ORG } });
        await prisma.e2eeKeyChainLink.deleteMany({ where: { ref: THREAD } });
        await prisma.message.deleteMany({ where: { threadId: THREAD } });
        await prisma.threadKey.deleteMany({ where: { threadId: THREAD } });
        await prisma.thread.deleteMany({ where: { id: THREAD } });
        const category = await prisma.category.findFirstOrThrow({ where: { workspaceId: SPACE } });
        await prisma.thread.create({ data: { id: THREAD, categoryId: category.id, index: 0, name: 'T', workspaceId: SPACE, ownerId: A, membersId: [A, B, C], isPrivate: true } });
        for (const userId of [A, B, C, D]) await prisma.threadKey.create({ data: { threadId: THREAD, userId, encryptedKey: `k-${userId}` } });
        await prisma.e2eeKeyRotation.create({ data: { kind: 'thread', ref: THREAD, orgId: ORG, fromVersion: 1, reason: 'manual' } });
        const claim = await svc.claimRotation(A, 'thread', THREAD, false);
        if (!claim.ok) throw new Error(`bail : ${claim.error}`);
        return { rotationId: claim.data.rotationId, epoch: claim.data.epoch };
    }

    beforeEach(() => { process.env.E2EE_KEY_ROTATION = 'on'; });

    afterAll(async () => {
        if (previous === undefined) delete process.env.E2EE_KEY_ROTATION; else process.env.E2EE_KEY_ROTATION = previous;
        const ids = (await prisma.e2eeKeyRotation.findMany({ where: { orgId: ORG }, select: { id: true } })).map((r) => r.id);
        await prisma.e2eeKeyRotationCopy.deleteMany({ where: { rotationId: { in: ids } } });
        await prisma.e2eeKeyRotation.deleteMany({ where: { orgId: ORG } });
        await prisma.e2eeKeyChainLink.deleteMany({ where: { ref: { in: [THREAD, SPACE] } } });
        await prisma.message.deleteMany({ where: { threadId: THREAD } });
        await prisma.threadKey.deleteMany({ where: { threadId: THREAD } });
        await prisma.thread.deleteMany({ where: { id: THREAD } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workspaceKey.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: [A, B, C, D] } } });
        await prisma.$disconnect();
    });

    test('destinataires = détenteurs ∩ accès actuel : D (copie sans accès) n est ni listé, ni exigé, ni réécrit', async () => {
        const { rotationId, epoch } = await freshThread();
        const page = await svc.listRecipients(A, rotationId, undefined);
        if (!page.ok) throw new Error(page.error);
        expect(page.data.recipients.map((r) => r.userId).sort()).toEqual([A, B, C].sort());
        await svc.stageCopies(A, rotationId, epoch, [A, B, C].map((userId) => ({ userId, encryptedKey: `n-${userId}` })));
        expect(await svc.commitRotation(A, rotationId, { epoch, commitment: 'c', signature: 's', chain: CHAIN })).toEqual({ ok: true, data: { version: 2 } });
        const keys = await prisma.threadKey.findMany({ where: { threadId: THREAD }, orderBy: { userId: 'asc' } });
        expect(keys.map((k) => [k.userId, k.version])).toEqual([A, B, C].sort().map((u) => [u, 2]));
    });

    test('retrait PUIS commit : le commit attend le retrait, relit les détenteurs et écarte la copie du retiré', async () => {
        const { rotationId, epoch } = await freshThread();
        await svc.stageCopies(A, rotationId, epoch, [A, B, C].map((userId) => ({ userId, encryptedKey: `n-${userId}` })));
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        let locked!: () => void;
        const holding = new Promise<void>((r) => { locked = r; });
        // Le retrait tient le verrou : il retire C (copie et appartenance) et ne committe qu'à l'ouverture de la porte.
        const removal = prisma.$transaction(async (tx) => {
            await svc.lockThreadRow(tx, THREAD);
            await tx.threadKey.deleteMany({ where: { threadId: THREAD, userId: C } });
            await tx.thread.update({ where: { id: THREAD }, data: { membersId: [A, B] } });
            locked();
            await gate;
        }, { timeout: 10_000 });
        await holding;
        const commit = svc.commitRotation(A, rotationId, { epoch, commitment: 'c', signature: 's', chain: CHAIN });
        await settle();
        release();
        await removal;
        expect(await commit).toEqual({ ok: true, data: { version: 2 } });
        const keys = await prisma.threadKey.findMany({ where: { threadId: THREAD }, orderBy: { userId: 'asc' } });
        expect(keys.map((k) => k.userId)).toEqual([A, B].sort());
        expect(keys.every((k) => k.version === 2)).toBe(true);
    });

    test('commit PUIS retrait : le retrait attend le commit, voit la version 2 et exige la rotation suivante', async () => {
        const { rotationId, epoch } = await freshThread();
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        let locked!: () => void;
        const holding = new Promise<void>((r) => { locked = r; });
        // Le commit tient le verrou (compare-and-set de la version) : C reçoit sa copie v2, rien n'est encore visible.
        const commit = prisma.$transaction(async (tx) => {
            const cas = await tx.thread.updateMany({ where: { id: THREAD, keyVersion: 1 }, data: { keyVersion: 2 } });
            expect(cas.count).toBe(1);
            await tx.e2eeKeyRotation.update({ where: { id: rotationId }, data: { completedAt: new Date() } });
            await tx.threadKey.deleteMany({ where: { threadId: THREAD } });
            await tx.threadKey.createMany({ data: [A, B, C].map((userId) => ({ threadId: THREAD, userId, encryptedKey: `n-${userId}`, version: 2 })) });
            await tx.e2eeKeyChainLink.create({ data: { kind: 'thread', ref: THREAD, version: 2, chain: CHAIN, createdBy: A } });
            locked();
            await gate;
        }, { timeout: 10_000 });
        await holding;
        const { removeThreadMembers } = await import('@/services/threadsService.js');
        const removal = removeThreadMembers(A, THREAD, [C]);
        await settle();
        release();
        await commit;
        expect((await removal).ok).toBe(true);
        const required = await prisma.e2eeKeyRotation.findMany({ where: { kind: 'thread', ref: THREAD, completedAt: null } });
        expect(required.map((r) => r.fromVersion)).toEqual([2]);
        expect(await prisma.threadKey.count({ where: { threadId: THREAD, userId: C } })).toBe(0);
        void epoch;
    });

    test('écriture pendant le commit : elle attend, puis est refusée sous l ancienne version (key_rotated) sans rien écrire', async () => {
        const { rotationId, epoch } = await freshThread();
        await svc.stageCopies(A, rotationId, epoch, [A, B, C].map((userId) => ({ userId, encryptedKey: `n-${userId}` })));
        // La rotation n'est plus exigée pour une écriture si le commit a eu lieu : on simule un commit qui tient le verrou.
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        let locked!: () => void;
        const holding = new Promise<void>((r) => { locked = r; });
        const blocker = prisma.$transaction(async (tx) => {
            await tx.thread.updateMany({ where: { id: THREAD, keyVersion: 1 }, data: { keyVersion: 2 } });
            await tx.e2eeKeyRotation.update({ where: { id: rotationId }, data: { completedAt: new Date() } });
            locked();
            await gate;
        }, { timeout: 10_000 });
        await holding;
        const { sendThreadMessage } = await import('@/services/messagesService.js');
        const write = sendThreadMessage(B, { threadId: THREAD, content: 'x', iv: 'iv', nonce: 'n_race', keyVersion: 1 });
        await settle();
        release();
        await blocker;
        const r = await write;
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(409);
        expect(await prisma.message.count({ where: { threadId: THREAD } })).toBe(0);
    });

    test('garde de messagesService : écriture refusée pendant une rotation exigée (mutation 14 §12.5)', async () => {
        await freshThread();
        const { sendThreadMessage } = await import('@/services/messagesService.js');
        const r = await sendThreadMessage(B, { threadId: THREAD, content: 'x', iv: 'iv', nonce: 'n_guard', keyVersion: 1 });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(409);
        expect(await prisma.message.count({ where: { threadId: THREAD } })).toBe(0);
    });

    test('interrupteur coupé (PC115, I4) : rien ne s ouvre sans demande explicite, mais une rotation déjà ouverte se reprend', async () => {
        await freshThread();
        delete process.env.E2EE_KEY_ROTATION;
        try {
            await prisma.e2eeKeyRotation.deleteMany({ where: { orgId: ORG } });
            expect(await svc.claimRotation(B, 'thread', THREAD, false)).toEqual({ ok: false, status: 404, error: 'no_rotation' });
            await prisma.e2eeKeyRotation.create({ data: { kind: 'thread', ref: THREAD, orgId: ORG, fromVersion: 1, reason: 'manual' } });
            expect((await svc.claimRotation(B, 'thread', THREAD, false)).ok).toBe(true);
        } finally {
            process.env.E2EE_KEY_ROTATION = 'on';
        }
    });

    test('updateSpaceMembers : une clé scellée pendant une rotation exigée est refusée, rien n est écrit', async () => {
        await freshThread();
        const { updateSpaceMembers } = await import('@/services/spacesService.js');
        const before = (await prisma.workSpace.findUniqueOrThrow({ where: { id: SPACE } })).membersId;
        const r = await updateSpaceMembers(A, SPACE, { membersId: before, keys: [{ threadId: THREAD, keys: [{ userId: D, encryptedKey: 'x' }], keyVersion: 1 }] });
        expect(r).toMatchObject({ ok: false, status: 409 });
        expect((await prisma.threadKey.findUniqueOrThrow({ where: { threadId_userId: { threadId: THREAD, userId: D } } })).encryptedKey).toBe(`k-${D}`);
    });
});

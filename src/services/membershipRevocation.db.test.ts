import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Nettoyage des lignes de politique IA dans la transaction d'expulsion et de suppression de compte (L03i),
 * contre une vraie base. Ignoré sans DATABASE_URL. Données sous un préfixe unique, supprimées à la fin.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('politiques IA : nettoyage en transaction', () => {
    const RUN = `polclean-${Date.now()}`;
    const ORG1 = `${RUN}-o1`;
    const ORG2 = `${RUN}-o2`;
    const OWNER = `${RUN}-owner`;
    const A = `${RUN}-a`;
    const B = `${RUN}-b`;
    let prisma: typeof import('@/lib/prisma.js').prisma;

    const seedRows = async () => {
        for (const orgId of [ORG1, ORG2]) {
            for (const userId of [A, B]) {
                await prisma.aiFeaturePolicyMember.create({ data: { orgId, feature: 'autonomous_mode', userId } });
                await prisma.aiFeatureOptIn.create({ data: { orgId, userId, feature: 'autonomous_mode', warningVersion: 1, enabledAt: new Date() } });
            }
        }
    };
    const rows = async (userId: string) => ({
        members: await prisma.aiFeaturePolicyMember.count({ where: { userId } }),
        optIns: await prisma.aiFeatureOptIn.count({ where: { userId } }),
    });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        for (const id of [OWNER, A, B]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        for (const id of [ORG1, ORG2]) await prisma.organization.create({ data: { id, ownerId: OWNER, name: id } });
        for (const orgId of [ORG1, ORG2]) {
            for (const userId of [A, B]) await prisma.orgMember.create({ data: { organizationId: orgId, userId, role: 'MEMBER' } });
        }
        await seedRows();
    });

    afterAll(async () => {
        await prisma.aiFeaturePolicyMember.deleteMany({ where: { orgId: { in: [ORG1, ORG2] } } });
        await prisma.aiFeatureOptIn.deleteMany({ where: { orgId: { in: [ORG1, ORG2] } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG1, ORG2] } } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG1, ORG2] } } });
        await prisma.user.deleteMany({ where: { id: { in: [OWNER, A, B] } } });
        await prisma.$disconnect();
    });

    test('expulsion : les lignes de la personne dans l org quittée partent, pas celles de l autre org ni d un autre membre', async () => {
        const { revokeOrgMembership } = await import('./membershipRevocation.js');
        const member = await prisma.orgMember.findFirstOrThrow({ where: { organizationId: ORG1, userId: A } });
        await revokeOrgMembership(ORG1, member.id, A);
        expect(await prisma.aiFeaturePolicyMember.findMany({ where: { userId: A }, select: { orgId: true } })).toEqual([{ orgId: ORG2 }]);
        expect(await prisma.aiFeatureOptIn.findMany({ where: { userId: A }, select: { orgId: true } })).toEqual([{ orgId: ORG2 }]);
        expect(await rows(B)).toEqual({ members: 2, optIns: 2 });
    });

    test('suppression de compte : le compte et toutes ses lignes partent ensemble', async () => {
        const { deleteUserPolicyRows } = await import('./aiRuntime/featurePolicyCleanup.js');
        await prisma.$transaction(async (tx) => {
            await tx.user.delete({ where: { id: A } });
            await deleteUserPolicyRows(tx, A);
        });
        expect(await prisma.user.count({ where: { id: A } })).toBe(0);
        expect(await rows(A)).toEqual({ members: 0, optIns: 0 });
        expect(await rows(B)).toEqual({ members: 2, optIns: 2 });
    });
});

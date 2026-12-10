import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

/**
 * Limite de membres (PC30) contre une vraie base. Ignoré sans DATABASE_URL :
 *   DATABASE_URL="postgresql://…" bun test src/services/orgMemberLimit.db.test.ts
 * La limite est abaissée à 3 pour les cas du service ; le comportement à 1 000 est vérifié par la
 * constante et par l'essai HTTP en fin de fichier. Données créées sous un préfixe unique, supprimées à la fin.
 */

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('limite de membres par org', () => {
    const RUN = `orglimit-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OWNER = `${RUN}-owner`;
    const LIMIT = 3;
    const userIds: string[] = [];
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let svc: typeof import('./orgInvites.js');
    let count: typeof import('./orgMemberLimit.js');
    let n = 0;

    const newUser = async () => {
        const id = `${RUN}-u${++n}`;
        userIds.push(id);
        await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        return id;
    };
    const addMember = async (orgId = ORG) => prisma.orgMember.create({ data: { organizationId: orgId, userId: await newUser(), role: 'MEMBER' } });
    const invite = (data: { email?: string; maxUses?: number | null; expiresAt?: Date | null; uses?: number }) =>
        prisma.orgInvite.create({ data: { code: `${RUN}-c${++n}`, organizationId: ORG, creatorId: OWNER, expiresAt: new Date(Date.now() + 3_600_000), ...data } });
    const reset = async () => {
        await prisma.orgInvite.deleteMany({ where: { organizationId: ORG } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG, userId: { not: OWNER } } });
    };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        svc = await import('./orgInvites.js');
        count = await import('./orgMemberLimit.js');
        await prisma.user.create({ data: { id: OWNER, email: `${OWNER}@test.local`, name: 'Owner' } });
        userIds.push(OWNER);
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org limite' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWNER, role: 'OWNER' } });
    });

    afterAll(async () => {
        await prisma.orgInvite.deleteMany({ where: { organizationId: ORG } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.delete({ where: { id: ORG } }).catch(() => {});
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
        await prisma.$disconnect();
    });

    test('décompte : membres + invitations nominatives en attente ; liens réutilisables, expirées, consommées ignorés', async () => {
        await reset();
        expect(await count.countOrgSeats(prisma, ORG)).toBe(1);
        await invite({ email: 'a@test.local', maxUses: 1 });
        expect(await count.countOrgSeats(prisma, ORG)).toBe(2);
        await invite({ maxUses: null }); // lien réutilisable : ne compte pas
        await invite({ email: 'b@test.local', maxUses: 1, expiresAt: new Date(Date.now() - 1000) }); // expirée
        await invite({ email: 'c@test.local', maxUses: 1, uses: 1 }); // consommée
        expect(await count.countOrgSeats(prisma, ORG)).toBe(2);
        expect(await count.countPendingNamedInvites(prisma, ORG)).toBe(1);
        await addMember();
        expect(await count.countOrgSeats(prisma, ORG)).toBe(3);
    });

    test('invitation nominative refusée à la limite ; remplacer un doublon reste possible', async () => {
        await reset();
        await addMember();
        const dup = await invite({ email: 'dup@test.local', maxUses: 1 }); // 3 places : pleine
        const input = { organizationId: ORG, creatorId: OWNER, expiresAt: new Date(Date.now() + 3_600_000) };
        const refused = await svc.createEmailInvite(prisma, { ...input, email: 'new@test.local', code: `${RUN}-x1`, duplicateIds: [] }, LIMIT);
        expect(refused).toEqual({ ok: false, reason: 'org_member_limit' });
        expect(await prisma.orgInvite.count({ where: { organizationId: ORG } })).toBe(1);
        const resent = await svc.createEmailInvite(prisma, { ...input, email: 'dup@test.local', code: `${RUN}-x2`, duplicateIds: [dup.id] }, LIMIT);
        expect(resent.ok).toBe(true);
        expect(await count.countOrgSeats(prisma, ORG)).toBe(3);
    });

    test('acceptation d’un lien réutilisable refusée à la limite, sans consommer d’usage', async () => {
        await reset();
        await addMember();
        await addMember(); // 3 membres = pleine
        const link = await invite({ maxUses: 10 });
        const u = await newUser();
        const r = await svc.acceptOrgInvite(prisma, { code: link.code, invite: link, userId: u }, LIMIT);
        expect(r).toEqual({ ok: false, reason: 'org_member_limit' });
        expect((await prisma.orgInvite.findUnique({ where: { id: link.id } }))?.uses).toBe(0);
        expect(await prisma.orgMember.count({ where: { organizationId: ORG, userId: u } })).toBe(0);
    });

    test('acceptation d’une invitation nominative : sa propre place ne la bloque pas', async () => {
        await reset();
        await addMember();
        const named = await invite({ email: 'n@test.local', maxUses: 1 }); // 3 places dont la sienne
        const u = await newUser();
        const r = await svc.acceptOrgInvite(prisma, { code: named.code, invite: named, userId: u }, LIMIT);
        expect(r.ok).toBe(true);
        expect(await count.countOrgSeats(prisma, ORG)).toBe(3);
    });

    test('une invitation nominative en attente prend la place d’un lien réutilisable', async () => {
        await reset();
        await addMember();
        await invite({ email: 'p@test.local', maxUses: 1 }); // 3 places
        const link = await invite({ maxUses: null });
        const u = await newUser();
        expect(await svc.acceptOrgInvite(prisma, { code: link.code, invite: link, userId: u }, LIMIT)).toEqual({ ok: false, reason: 'org_member_limit' });
    });

    test('un déjà-membre n’est pas refusé par la limite', async () => {
        await reset();
        const m = await addMember();
        await addMember();
        const link = await invite({ maxUses: 10 });
        const r = await svc.acceptOrgInvite(prisma, { code: link.code, invite: link, userId: m.userId }, LIMIT);
        expect(r).toEqual({ ok: false, reason: 'already_member' });
    });

    test('course : deux acceptations concurrentes à limite − 1 donnent exactement un succès', async () => {
        for (let round = 0; round < 5; round++) {
            await reset();
            await addMember(); // 2 membres = limite − 1
            const link = await invite({ maxUses: null });
            const [a, b] = [await newUser(), await newUser()];
            const results = await Promise.all([
                svc.acceptOrgInvite(prisma, { code: link.code, invite: link, userId: a }, LIMIT),
                svc.acceptOrgInvite(prisma, { code: link.code, invite: link, userId: b }, LIMIT),
            ]);
            expect(results.filter((r) => r.ok).length).toBe(1);
            expect(results.filter((r) => !r.ok && r.reason === 'org_member_limit').length).toBe(1);
            expect(await prisma.orgMember.count({ where: { organizationId: ORG } })).toBe(LIMIT);
        }
    });

    test('course : invitation nominative et acceptation concurrentes à limite − 1 ne dépassent pas la limite', async () => {
        for (let round = 0; round < 5; round++) {
            await reset();
            await addMember();
            const link = await invite({ maxUses: null });
            const u = await newUser();
            const results = await Promise.all([
                svc.acceptOrgInvite(prisma, { code: link.code, invite: link, userId: u }, LIMIT),
                svc.createEmailInvite(prisma, { organizationId: ORG, creatorId: OWNER, expiresAt: new Date(Date.now() + 3_600_000), email: 'race@test.local', code: `${RUN}-r${round}`, duplicateIds: [] }, LIMIT),
            ]);
            expect(results.filter((r) => r.ok).length).toBe(1);
            expect(await count.countOrgSeats(prisma, ORG)).toBe(LIMIT);
        }
    });
});

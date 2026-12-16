import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Salon d'un événement d'agenda (CalendarEvent.threadId) contre une vraie base : on ne lie qu'un salon de l'org
 * auquel on a accès, et chaque lecteur ne voit le nom du salon que s'il y a lui-même accès. Ignoré sans
 * DATABASE_URL. Données sous un préfixe unique.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/cdn/cdnClient.js', () => ({
    revokeUserTickets: async () => true,
    abortCdnUpload: async () => true,
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('agenda : événement lié à un salon', () => {
    const RUN = `evthread-${Date.now()}`;
    const OWNER = `${RUN}-owner`;
    const MEMBER = `${RUN}-member`;
    const ORG = `${RUN}-org`;
    const ORG2 = `${RUN}-org2`;
    const CAT = `${RUN}-cat`;
    const CAT2 = `${RUN}-cat2`;
    const PUBLIC = `${RUN}-public`;
    const PRIVATE = `${RUN}-private`;
    const FOREIGN = `${RUN}-foreign`;
    const start = '2030-05-01T10:00:00.000Z';
    const end = '2030-05-01T11:00:00.000Z';
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let agenda: typeof import('./agendaService.js');

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        agenda = await import('./agendaService.js');

        for (const id of [OWNER, MEMBER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        for (const id of [ORG, ORG2]) {
            await prisma.organization.create({ data: { id, ownerId: OWNER, name: id, features: ['agenda'], activeModules: { agenda: true } } });
        }
        for (const userId of [OWNER, MEMBER]) {
            await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        }
        await prisma.orgMember.create({ data: { organizationId: ORG2, userId: OWNER, role: 'OWNER' } });

        await prisma.category.create({ data: { id: CAT, index: 0, name: 'Général', organizationId: ORG, ownerId: OWNER, membersId: [OWNER, MEMBER] } });
        await prisma.category.create({ data: { id: CAT2, index: 0, name: 'Ailleurs', organizationId: ORG2, ownerId: OWNER, membersId: [OWNER] } });
        await prisma.thread.create({ data: { id: PUBLIC, categoryId: CAT, index: 0, name: 'point-hebdo', type: 'vocal', organizationId: ORG, ownerId: OWNER, membersId: [OWNER, MEMBER] } });
        await prisma.thread.create({ data: { id: PRIVATE, categoryId: CAT, index: 1, name: 'direction', type: 'text', isPrivate: true, organizationId: ORG, ownerId: OWNER, membersId: [OWNER] } });
        await prisma.thread.create({ data: { id: FOREIGN, categoryId: CAT2, index: 0, name: 'autre-org', type: 'text', organizationId: ORG2, ownerId: OWNER, membersId: [OWNER] } });
    });

    afterAll(async () => {
        const orgs = { in: [ORG, ORG2] };
        await prisma.calendarEvent.deleteMany({ where: { organizationId: orgs } });
        await prisma.thread.deleteMany({ where: { id: { in: [PUBLIC, PRIVATE, FOREIGN] } } });
        await prisma.category.deleteMany({ where: { id: { in: [CAT, CAT2] } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: orgs } });
        await prisma.organization.deleteMany({ where: { id: orgs } });
        await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER] } } });
        await prisma.$disconnect();
    });

    test('un membre lie un salon accessible : le salon revient résolu à la création et à la lecture', async () => {
        const created = await agenda.createEvent(MEMBER, ORG, { title: 'Point', startAt: start, endAt: end, threadId: PUBLIC });
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        expect(created.data.thread).toEqual({ id: PUBLIC, accessible: true, name: 'point-hebdo', type: 'vocal', spaceId: null });

        const fetched = await agenda.getEvent(MEMBER, ORG, created.data.id);
        expect(fetched.ok && fetched.data.thread?.name).toBe('point-hebdo');

        const listed = await agenda.listEvents(MEMBER, ORG, MEMBER, new Date('2030-05-01T00:00:00Z'), new Date('2030-05-02T00:00:00Z'));
        expect(listed.ok && listed.data.find(o => o.eventId === created.data.id)?.thread).toEqual(created.data.thread);
    });

    test("lier un salon privé dont on n'est pas membre, ou le salon d'une autre org, est refusé avec le même message", async () => {
        const privateRes = await agenda.createEvent(MEMBER, ORG, { title: 'x', startAt: start, endAt: end, threadId: PRIVATE });
        const foreignRes = await agenda.createEvent(OWNER, ORG, { title: 'x', startAt: start, endAt: end, threadId: FOREIGN });
        const missingRes = await agenda.createEvent(OWNER, ORG, { title: 'x', startAt: start, endAt: end, threadId: `${RUN}-absent` });
        for (const r of [privateRes, foreignRes, missingRes]) {
            expect(r.ok).toBe(false);
            if (r.ok) continue;
            expect(r.status).toBe(403);
            expect(r.error).toBe(privateRes.ok ? '' : privateRes.error);
        }
    });

    test("un invité sans accès au salon sait qu'il y a un salon, sans en voir le nom", async () => {
        const created = await agenda.createEvent(OWNER, ORG, { title: 'Comité', startAt: start, endAt: end, threadId: PRIVATE, attendeeIds: [MEMBER] });
        expect(created.ok).toBe(true);
        if (!created.ok) return;

        const asGuest = await agenda.getEvent(MEMBER, ORG, created.data.id);
        expect(asGuest.ok && asGuest.data.thread).toEqual({ id: PRIVATE, accessible: false });

        const listed = await agenda.listEvents(MEMBER, ORG, MEMBER, new Date('2030-05-01T00:00:00Z'), new Date('2030-05-02T00:00:00Z'));
        expect(listed.ok && listed.data.find(o => o.eventId === created.data.id)?.thread).toEqual({ id: PRIVATE, accessible: false });

        const asOwner = await agenda.getEvent(OWNER, ORG, created.data.id);
        expect(asOwner.ok && asOwner.data.thread?.accessible).toBe(true);
    });

    test('modifier un événement sans toucher à son salon ne revalide pas le salon ; le délier passe par null', async () => {
        const created = await agenda.createEvent(OWNER, ORG, { title: 'Série', startAt: start, endAt: end, threadId: PRIVATE });
        expect(created.ok).toBe(true);
        if (!created.ok) return;

        const unchanged = await agenda.updateEvent(OWNER, ORG, created.data.id, { title: 'Série 2', threadId: PRIVATE });
        expect(unchanged.ok && unchanged.data.threadId).toBe(PRIVATE);

        const unlinked = await agenda.updateEvent(OWNER, ORG, created.data.id, { threadId: null, location: 'Salle 3' });
        expect(unlinked.ok).toBe(true);
        if (!unlinked.ok) return;
        expect(unlinked.data.threadId).toBeNull();
        expect(unlinked.data.thread).toBeNull();
        expect(unlinked.data.location).toBe('Salle 3');
    });

    test("supprimer le salon délie l'événement sans le supprimer", async () => {
        const temp = `${RUN}-temp`;
        await prisma.thread.create({ data: { id: temp, categoryId: CAT, index: 2, name: 'ephemere', organizationId: ORG, ownerId: OWNER, membersId: [OWNER] } });
        const created = await agenda.createEvent(OWNER, ORG, { title: 'Éphémère', startAt: start, endAt: end, threadId: temp });
        expect(created.ok).toBe(true);
        if (!created.ok) return;

        await prisma.thread.delete({ where: { id: temp } });
        const after = await prisma.calendarEvent.findUnique({ where: { id: created.data.id }, select: { threadId: true } });
        expect(after).toEqual({ threadId: null });
    });
});

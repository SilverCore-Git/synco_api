import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { bound, normalizeIcsUrl, resetSyncGuard, MAX_ATTENDEES_PER_CALL } from './agenda.js';

/**
 * Outils du domaine Agenda (L15b) contre une vraie base : sans la permission, l'outil échoue exactement
 * comme la route (même statut, même message), et l'échec est exigé explicitement. Ignoré sans DATABASE_URL.
 * Données sous un préfixe unique.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
    default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
mock.module('@/cdn/cdnClient.js', () => ({
    revokeUserTickets: async () => true,
    abortCdnUpload: async () => true,
}));

test('bound plafonne et signale la troncature', () => {
    const r = bound([1, 2, 3, 4, 5], 3);
    expect(r).toEqual({ items: [1, 2, 3], total: 5, truncated: true });
    expect(bound([1], 3).truncated).toBe(false);
});

test('URL ICS : webcal devient https, seul le port 443 passe en production', () => {
    expect(normalizeIcsUrl('webcal://exemple.org/a.ics?k=1')).toEqual({ ok: true, url: 'https://exemple.org/a.ics?k=1' });
    expect(normalizeIcsUrl('WEBCAL://exemple.org:443/a.ics', true)).toEqual({ ok: true, url: 'https://exemple.org/a.ics' });
    expect(normalizeIcsUrl('https://exemple.org:443/a.ics', true).ok).toBe(true);
    expect(normalizeIcsUrl('https://exemple.org/a.ics', true).ok).toBe(true);
    for (const bad of ['https://exemple.org:8443/a.ics', 'https://exemple.org:22/a.ics', 'webcal://exemple.org:6379/a.ics', 'http://exemple.org:8080/a.ics']) {
        const r = normalizeIcsUrl(bad, true);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.error).toContain('443');
    }
    expect(normalizeIcsUrl('https://exemple.org:8443/a.ics', false).ok).toBe(true);
    expect(normalizeIcsUrl('ftp://exemple.org/a.ics').ok).toBe(false);
    expect(normalizeIcsUrl('pas une url').ok).toBe(false);
});

test('manifeste : agendas externes et évènements marqués texte de tiers', async () => {
    const { getToolSpec } = await import('@/services/ai/toolRegistry.js');
    const spec = getToolSpec('list_external_calendars');
    expect(spec?.thirdPartyText).toBe(true);
    expect(spec?.untrusted).toBe('external_calendar');
});

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils Agenda : refus identiques à ceux des routes', () => {
    const RUN = `l15b-${Date.now()}`;
    const OWNER = `${RUN}-owner`;
    const MEMBER = `${RUN}-member`;
    const OTHER = `${RUN}-other`;
    const OUTSIDER = `${RUN}-outsider`;
    const ORG = `${RUN}-org`;
    const ORG_OFF = `${RUN}-off`;
    const EVENT = `${RUN}-event`;
    const GRANT = `${RUN}-grant`;
    const ORG2 = `${RUN}-org2`;
    const NR_EVENT = `${RUN}-nr`;
    const EVENT2 = `${RUN}-event2`;
    const GRANT2 = `${RUN}-grant2`;
    const REM2 = `${RUN}-rem2`;
    const CONN = `${RUN}-conn`;
    const OCC = '2030-01-01T10:00:00.000Z';
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';

    const route = (user: string, method: string, path: string, body?: unknown) =>
        fetch(`${baseUrl}/api/${path}`, {
            method,
            headers: { 'content-type': 'application/json', 'x-test-user': user },
            body: body === undefined ? undefined : JSON.stringify(body),
        });

    const callTool = async (name: string, userId: string, args: Record<string, unknown>, orgId = ORG) => {
        const { getToolSpec } = await import('@/services/ai/toolRegistry.js');
        const spec = getToolSpec(name);
        if (!spec?.execute) throw new Error(`outil absent : ${name}`);
        return spec.execute({ orgId, userId, args });
    };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const [{ default: agendaRouter }, { default: accessRouter }, { default: externalRouter }] = await Promise.all([
            import('@/routes/agenda.js'), import('@/routes/calendarAccess.js'), import('@/routes/externalCalendarConnections.js'),
        ]);
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api', agendaRouter);
        app.use('/api', accessRouter);
        app.use('/api', externalRouter);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

        for (const id of [OWNER, MEMBER, OTHER, OUTSIDER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['agenda'], activeModules: { agenda: true } } });
        await prisma.organization.create({ data: { id: ORG_OFF, ownerId: OWNER, name: 'Off', features: ['agenda'], activeModules: { agenda: false } } });
        for (const userId of [OWNER, MEMBER, OTHER]) {
            await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        }
        await prisma.orgMember.create({ data: { organizationId: ORG_OFF, userId: OWNER, role: 'OWNER' } });
        // Évènement récurrent de OWNER (les routes d'occurrence contrôlent la récurrence avant le droit), sans MEMBER ni OUTSIDER parmi les invités ; OTHER est invité.
        await prisma.calendarEvent.create({
            data: {
                id: EVENT, title: 'Réunion', startAt: new Date('2030-01-01T10:00:00Z'), endAt: new Date('2030-01-01T11:00:00Z'),
                creatorId: OWNER, organizationId: ORG, recurrenceRule: { freq: 'DAILY', interval: 1, count: 5 },
                attendees: { create: [{ userId: OTHER, status: 'PENDING' }] },
            },
        });
        // Partage proposé par OWNER à OTHER, en attente : seul OTHER peut y répondre.
        await prisma.calendarAccessGrant.create({
            data: { id: GRANT, organizationId: ORG, ownerId: OWNER, granteeId: OTHER, level: 'READ', status: 'PENDING', initiatedBy: 'OWNER' },
        });
        await prisma.organization.create({ data: { id: ORG2, ownerId: OWNER, name: 'Autre', features: ['agenda'], activeModules: { agenda: true } } });
        for (const userId of [OWNER, OTHER]) await prisma.orgMember.create({ data: { organizationId: ORG2, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        await prisma.calendarEvent.create({ data: { id: NR_EVENT, title: 'Ponctuel', startAt: new Date('2030-03-01T10:00:00Z'), endAt: new Date('2030-03-01T11:00:00Z'), creatorId: OWNER, organizationId: ORG } });
        await prisma.calendarEvent.create({ data: { id: EVENT2, title: 'Ailleurs', startAt: new Date('2030-03-01T10:00:00Z'), endAt: new Date('2030-03-01T11:00:00Z'), creatorId: OWNER, organizationId: ORG2 } });
        await prisma.eventReminder.create({ data: { id: REM2, eventId: EVENT2, userId: OWNER, minutesBefore: 5, remindAt: new Date('2030-03-01T09:55:00Z') } });
        await prisma.calendarAccessGrant.create({ data: { id: GRANT2, organizationId: ORG2, ownerId: OWNER, granteeId: OTHER, level: 'READ', status: 'ACCEPTED', initiatedBy: 'OWNER' } });
        await prisma.externalCalendarConnection.create({
            data: {
                id: CONN, userId: OWNER, organizationId: ORG, provider: 'ICS_URL', externalCalendarId: `${RUN}-ext`,
                icsUrl: 'https://example.invalid/x.ics', status: 'ACTIVE',
            },
        });
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const orgs = { in: [ORG, ORG_OFF, ORG2] };
        await prisma.eventReminder.deleteMany({ where: { event: { organizationId: orgs } } });
        await prisma.calendarEvent.deleteMany({ where: { organizationId: orgs } });
        await prisma.calendarAccessGrant.deleteMany({ where: { organizationId: orgs } });
        await prisma.externalCalendarConnection.deleteMany({ where: { organizationId: orgs } });
        await prisma.orgMember.deleteMany({ where: { organizationId: orgs } });
        await prisma.organization.deleteMany({ where: { id: orgs } });
        await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER, OTHER, OUTSIDER] } } });
        await prisma.$disconnect();
    });

    interface Case { tool: string; args: () => Record<string, unknown>; method: string; path: () => string; body?: () => unknown; }
    const ev = () => `${ORG}/agenda/events/${EVENT}`;
    const cases: Case[] = [
        { tool: 'create_event', args: () => ({ title: 'x', start: OCC, end: '2030-01-01T11:00:00.000Z' }), method: 'POST', path: () => `${ORG}/agenda/events`, body: () => ({ title: 'x', startAt: OCC, endAt: '2030-01-01T11:00:00.000Z' }) },
        { tool: 'update_event', args: () => ({ eventId: EVENT, title: 'y' }), method: 'PATCH', path: ev, body: () => ({ title: 'y' }) },
        { tool: 'update_event_occurrence', args: () => ({ eventId: EVENT, occurrenceStartAt: OCC, title: 'y' }), method: 'PATCH', path: () => `${ev()}/occurrences/${encodeURIComponent(OCC)}`, body: () => ({ title: 'y' }) },
        { tool: 'delete_event', args: () => ({ eventId: EVENT }), method: 'DELETE', path: ev },
        { tool: 'delete_event_occurrence', args: () => ({ eventId: EVENT, occurrenceStartAt: OCC }), method: 'DELETE', path: () => `${ev()}/occurrences/${encodeURIComponent(OCC)}` },
        { tool: 'add_event_attendees', args: () => ({ eventId: EVENT, userIds: [MEMBER] }), method: 'POST', path: () => `${ev()}/attendees`, body: () => ({ userIds: [MEMBER] }) },
        { tool: 'remove_event_attendee', args: () => ({ eventId: EVENT, userId: OTHER }), method: 'DELETE', path: () => `${ev()}/attendees/${OTHER}` },
        { tool: 'respond_to_event', args: () => ({ eventId: EVENT, response: 'accepted' }), method: 'PATCH', path: () => `${ev()}/rsvp`, body: () => ({ status: 'ACCEPTED' }) },
        { tool: 'add_event_reminder', args: () => ({ eventId: EVENT, minutesBefore: 10 }), method: 'POST', path: () => `${ev()}/reminders`, body: () => ({ minutesBefore: 10 }) },
        { tool: 'delete_event_reminder', args: () => ({ eventId: EVENT, reminderId: 'absent' }), method: 'DELETE', path: () => `${ev()}/reminders/absent` },
        { tool: 'request_calendar_access', args: () => ({ userId: OWNER, level: 'READ' }), method: 'POST', path: () => `${ORG}/agenda/access/request`, body: () => ({ ownerId: OWNER, level: 'READ' }) },
        { tool: 'share_my_calendar', args: () => ({ userId: OTHER, level: 'READ' }), method: 'POST', path: () => `${ORG}/agenda/access/invite`, body: () => ({ granteeId: OTHER, level: 'READ' }) },
        { tool: 'respond_calendar_access', args: () => ({ grantId: GRANT, accept: true }), method: 'PATCH', path: () => `${ORG}/agenda/access/${GRANT}/respond`, body: () => ({ action: 'ACCEPT' }) },
        { tool: 'set_calendar_color', args: () => ({ grantId: GRANT, color: '#112233' }), method: 'PATCH', path: () => `${ORG}/agenda/access/${GRANT}/color`, body: () => ({ color: '#112233' }) },
        { tool: 'revoke_calendar_access', args: () => ({ grantId: GRANT }), method: 'DELETE', path: () => `${ORG}/agenda/access/${GRANT}` },
        { tool: 'add_ics_calendar', args: () => ({ url: 'https://example.invalid/y.ics' }), method: 'POST', path: () => `${ORG}/agenda/external/ics/url`, body: () => ({ url: 'https://example.invalid/y.ics' }) },
        { tool: 'update_ics_calendar_url', args: () => ({ connectionId: CONN, url: 'https://example.invalid/z.ics' }), method: 'PATCH', path: () => `${ORG}/agenda/external/connections/${CONN}/ics-url`, body: () => ({ url: 'https://example.invalid/z.ics' }) },
        { tool: 'sync_external_calendar', args: () => ({ connectionId: CONN }), method: 'POST', path: () => `${ORG}/agenda/external/connections/${CONN}/sync` },
        { tool: 'remove_external_calendar', args: () => ({ connectionId: CONN }), method: 'DELETE', path: () => `${ORG}/agenda/external/connections/${CONN}` },
    ];
    // Gestes qu'un simple membre a le droit de faire pour lui-même : seul le non-membre y est refusé.
    const memberMayDo = ['create_event', 'request_calendar_access', 'share_my_calendar', 'add_ics_calendar', 'delete_event_reminder'];

    for (const user of ['OUTSIDER', 'MEMBER'] as const) {
        for (const c of cases) {
            if (user === 'MEMBER' && memberMayDo.includes(c.tool)) continue;
            test(`${c.tool} (${c.method} ${c.path().replace(/^.*?\//, '')}) : ${user} sans permission, l'outil échoue comme la route`, async () => {
                const userId = user === 'OUTSIDER' ? OUTSIDER : MEMBER;
                const res = await route(userId, c.method, c.path(), c.body?.());
                const out = await callTool(c.tool, userId, c.args());
                // La route refuse (condition de départ du test), et l'outil doit refuser, au même statut et message.
                expect(res.status).toBeGreaterThanOrEqual(400);
                expect(out.ok).toBe(false);
                if (out.ok) return;
                const body = (await res.json()) as { error: string };
                expect(out.status).toBe(res.status);
                expect(out.error).toBe(body.error);
            });
        }
    }

    test('un non-membre est refusé 403 par chaque outil mutant (sauf rappel inexistant : 404 comme la route)', async () => {
        for (const c of cases) {
            const out = await callTool(c.tool, OUTSIDER, c.args());
            expect(out.ok).toBe(false);
            if (!out.ok) expect([c.tool, out.status]).toEqual([c.tool, c.tool === 'delete_event_reminder' ? 404 : 403]);
        }
    });

    test('un membre sans accès ne peut ni modifier, ni supprimer, ni inviter, ni répondre', async () => {
        for (const tool of ['update_event', 'update_event_occurrence', 'delete_event', 'delete_event_occurrence', 'add_event_attendees', 'remove_event_attendee', 'respond_to_event', 'add_event_reminder', 'respond_calendar_access', 'set_calendar_color', 'revoke_calendar_access', 'update_ics_calendar_url', 'sync_external_calendar', 'remove_external_calendar']) {
            const c = cases.find(x => x.tool === tool)!;
            const out = await callTool(tool, MEMBER, c.args());
            expect(out.ok).toBe(false);
            if (!out.ok) expect([tool, out.status]).toEqual([tool, 403]);
        }
    });

    test('lectures : un non-membre est refusé, un membre sans accès ne lit pas l\'évènement d\'un autre', async () => {
        const range = { from: '2029-12-31T00:00:00.000Z', to: '2030-01-05T00:00:00.000Z' };
        for (const [name, args] of [['list_events', range], ['list_calendar_access', {}], ['list_external_calendars', {}]] as const) {
            const out = await callTool(name, OUTSIDER, args);
            expect(out.ok).toBe(false);
            if (!out.ok) expect([name, out.status]).toEqual([name, 403]);
        }
        const get = await callTool('get_event', MEMBER, { eventId: EVENT });
        expect(get.ok).toBe(false);
        // Agenda d'un tiers sans partage accepté : refusé comme la route.
        const res = await route(MEMBER, 'GET', `${ORG}/agenda/events?from=${range.from}&to=${range.to}&userId=${OWNER}`);
        const out = await callTool('list_events', MEMBER, { ...range, calendars: [OWNER] });
        expect(res.status).toBe(403);
        expect(out.ok).toBe(false);
        if (!out.ok) {
            expect(out.status).toBe(403);
            expect(out.error).toBe(((await res.json()) as { error: string }).error);
        }
    });

    test('module Agenda désactivé : l\'outil est refusé comme la route', async () => {
        const res = await route(OWNER, 'POST', `${ORG_OFF}/agenda/events`, { title: 'x', startAt: OCC, endAt: OCC });
        const out = await callTool('create_event', OWNER, { title: 'x', start: OCC, end: OCC }, ORG_OFF);
        expect(res.status).toBe(403);
        expect(out.ok).toBe(false);
        if (!out.ok) {
            expect(out.status).toBe(403);
            expect(out.error).toBe(((await res.json()) as { error: string }).error);
        }
        for (const name of ['list_my_reminders', 'list_calendar_access', 'list_external_calendars']) {
            expect((await callTool(name, OWNER, {}, ORG_OFF)).ok).toBe(false);
        }
    });

    test('paramètres invalides, période trop longue et fin avant début : 400', async () => {
        const range = (days: number) => ({ from: '2030-01-01T00:00:00.000Z', to: new Date(Date.parse('2030-01-01T00:00:00.000Z') + days * 86_400_000).toISOString() });
        for (const out of [
            await callTool('list_events', OWNER, range(93)),
            await callTool('list_events', OWNER, { from: 'pas une date', to: 'x' }),
            await callTool('create_event', OWNER, { title: 'x', start: '2030-01-02T00:00:00.000Z', end: '2030-01-01T00:00:00.000Z' }),
            await callTool('add_event_reminder', OWNER, { eventId: EVENT, minutesBefore: 40321 }),
        ]) {
            expect(out.ok).toBe(false);
            if (!out.ok) expect(out.status).toBe(400);
        }
        expect((await callTool('list_events', OWNER, range(92))).ok).toBe(true);
    });

    test('parcours du propriétaire : créer, lire, lister, modifier, rappel, supprimer', async () => {
        const created = await callTool('create_event', OWNER, {
            title: 'Parcours', start: '2030-02-01T10:00:00.000Z', end: '2030-02-01T11:00:00.000Z',
            recurrence: { freq: 'DAILY', interval: 1, count: 3 },
        });
        expect(created.ok).toBe(true);
        const eventId = created.ok ? (created.data as { id: string }).id : '';

        const list = await callTool('list_events', OWNER, { from: '2030-02-01T00:00:00.000Z', to: '2030-02-10T00:00:00.000Z' });
        expect(list.ok).toBe(true);
        if (list.ok) {
            const data = list.data as { occurrences: unknown[]; total: number; truncated: boolean };
            expect(data.total).toBe(3);
            expect(data.truncated).toBe(false);
        }

        const reminder = await callTool('add_event_reminder', OWNER, { eventId, minutesBefore: 15 });
        expect(reminder.ok).toBe(true);
        const reminderId = reminder.ok ? (reminder.data as { id: string }).id : '';
        const mine = await callTool('list_my_reminders', OWNER, {});
        expect(mine.ok && (mine.data as { total: number }).total).toBeGreaterThanOrEqual(1);
        expect((await callTool('delete_event_reminder', OWNER, { eventId, reminderId })).ok).toBe(true);

        expect((await callTool('update_event', OWNER, { eventId, title: 'Renommé' })).ok).toBe(true);
        const got = await callTool('get_event', OWNER, { eventId });
        expect(got.ok && (got.data as { title: string }).title).toBe('Renommé');
        expect((await callTool('delete_event_occurrence', OWNER, { eventId, occurrenceStartAt: '2030-02-02T10:00:00.000Z' })).ok).toBe(true);
        expect((await callTool('delete_event', OWNER, { eventId })).ok).toBe(true);
        expect((await callTool('get_event', OWNER, { eventId })).ok).toBe(false);
    });

    test('partage : OTHER accepte, lit l\'agenda de OWNER, puis le partage est retiré', async () => {
        const accepted = await callTool('respond_calendar_access', OTHER, { grantId: GRANT, accept: true });
        expect(accepted.ok).toBe(true);
        const range = { from: '2029-12-31T00:00:00.000Z', to: '2030-01-05T00:00:00.000Z', calendars: [OWNER] };
        const read = await callTool('list_events', OTHER, range);
        expect(read.ok).toBe(true);
        const grants = await callTool('list_calendar_access', OTHER, {});
        expect(grants.ok && (grants.data as { totalAsGrantee: number }).totalAsGrantee).toBe(1);
        expect((await callTool('revoke_calendar_access', OTHER, { grantId: GRANT })).ok).toBe(true);
        expect((await callTool('list_events', OTHER, range)).ok).toBe(false);
    });

    test('agendas externes : la liste est celle du propriétaire seul', async () => {
        const mine = await callTool('list_external_calendars', OWNER, {});
        expect(mine.ok && (mine.data as { total: number }).total).toBe(1);
        const theirs = await callTool('list_external_calendars', MEMBER, {});
        expect(theirs.ok && (theirs.data as { total: number }).total).toBe(0);
    });

    test('update_event : ni retrait d\'invité ni suppression de récurrence', async () => {
        const withAttendees = await callTool('update_event', OWNER, { eventId: EVENT, attendeeIds: [] });
        expect(withAttendees.ok).toBe(false);
        if (!withAttendees.ok) { expect(withAttendees.status).toBe(400); expect(withAttendees.error).toContain('remove_event_attendee'); }
        const noRecurrence = await callTool('update_event', OWNER, { eventId: EVENT, recurrence: null });
        expect(noRecurrence.ok).toBe(false);
        if (!noRecurrence.ok) expect(noRecurrence.status).toBe(400);
        const ev = await prisma.calendarEvent.findUnique({ where: { id: EVENT }, include: { attendees: true } });
        expect(ev?.recurrenceRule).not.toBeNull();
        expect(ev?.attendees.map(a => a.userId)).toEqual([OTHER]);
        expect((await callTool('update_event', OWNER, { eventId: EVENT, recurrence: { freq: 'DAILY', interval: 1, count: 4 } })).ok).toBe(true);
    });

    test(`au plus ${MAX_ATTENDEES_PER_CALL} invités par appel (create_event, add_event_attendees)`, async () => {
        const many = Array.from({ length: MAX_ATTENDEES_PER_CALL + 1 }, (_, i) => `u${i}`);
        const created = await callTool('create_event', OWNER, { title: 'x', start: OCC, end: OCC, attendeeIds: many });
        const added = await callTool('add_event_attendees', OWNER, { eventId: EVENT, userIds: many });
        for (const out of [created, added]) {
            expect(out.ok).toBe(false);
            if (!out.ok) { expect(out.status).toBe(400); expect(out.error).toContain('Au plus 10 invités par appel'); }
        }
        const count = await prisma.calendarEvent.count({ where: { organizationId: ORG, title: 'x' } });
        expect(count).toBe(0);
    });

    test('occurrence d\'un évènement non récurrent : le droit d\'écriture est contrôlé avant (403 comme la route)', async () => {
        const occ = encodeURIComponent(OCC);
        for (const [tool, method, body] of [['update_event_occurrence', 'PATCH', { title: 'y' }], ['delete_event_occurrence', 'DELETE', undefined]] as const) {
            for (const user of [MEMBER, OUTSIDER]) {
                const res = await route(user, method, `${ORG}/agenda/events/${NR_EVENT}/occurrences/${occ}`, body);
                const out = await callTool(tool, user, { eventId: NR_EVENT, occurrenceStartAt: OCC, ...(body ?? {}) });
                expect(res.status).toBe(403);
                expect(out.ok).toBe(false);
                if (!out.ok) expect(out.status).toBe(403);
            }
            // Le propriétaire apprend, lui, que l'évènement n'est pas récurrent.
            const own = await callTool(tool, OWNER, { eventId: NR_EVENT, occurrenceStartAt: OCC, ...(body ?? {}) });
            expect(own.ok).toBe(false);
            if (!own.ok) expect(own.status).toBe(400);
        }
    });

    test('inter-org : rappel, couleur et révocation d\'un autre org sont introuvables (outil et route)', async () => {
        const reminder = await callTool('delete_event_reminder', OWNER, { eventId: EVENT2, reminderId: REM2 });
        const routeReminder = await route(OWNER, 'DELETE', `${ORG}/agenda/events/${EVENT2}/reminders/${REM2}`);
        const color = await callTool('set_calendar_color', OTHER, { grantId: GRANT2, color: '#112233' });
        const routeColor = await route(OTHER, 'PATCH', `${ORG}/agenda/access/${GRANT2}/color`, { color: '#112233' });
        const revoke = await callTool('revoke_calendar_access', OWNER, { grantId: GRANT2 });
        const routeRevoke = await route(OWNER, 'DELETE', `${ORG}/agenda/access/${GRANT2}`);
        for (const [out, res] of [[reminder, routeReminder], [color, routeColor], [revoke, routeRevoke]] as const) {
            expect(out.ok).toBe(false);
            expect(res.status).toBe(404);
            if (!out.ok) expect(out.status).toBe(404);
        }
        expect(await prisma.eventReminder.count({ where: { id: REM2 } })).toBe(1);
        const grant = await prisma.calendarAccessGrant.findUnique({ where: { id: GRANT2 } });
        expect(grant?.status).toBe('ACCEPTED');
        expect(grant?.color).toBeNull();
        // Dans la bonne org, les mêmes gestes passent.
        expect((await callTool('set_calendar_color', OTHER, { grantId: GRANT2, color: '#112233' }, ORG2)).ok).toBe(true);
        expect((await callTool('delete_event_reminder', OWNER, { eventId: EVENT2, reminderId: REM2 }, ORG2)).ok).toBe(true);
        expect((await callTool('revoke_calendar_access', OWNER, { grantId: GRANT2 }, ORG2)).ok).toBe(true);
    });

    test('sync_external_calendar : une fois toutes les 5 minutes par connexion, refus explicite sinon', async () => {
        resetSyncGuard();
        const first = await callTool('sync_external_calendar', OWNER, { connectionId: CONN });
        if (!first.ok) expect(first.status).not.toBe(429);
        const second = await callTool('sync_external_calendar', OWNER, { connectionId: CONN });
        expect(second.ok).toBe(false);
        if (!second.ok) { expect(second.status).toBe(429); expect(second.error).toContain('5 minutes'); }
        resetSyncGuard();
        // Un refus de droit ne pose pas de verrou : le tiers ne peut pas bloquer le propriétaire.
        const denied = await callTool('sync_external_calendar', MEMBER, { connectionId: CONN });
        expect(denied.ok).toBe(false);
        if (!denied.ok) expect(denied.status).toBe(403);
        const again = await callTool('sync_external_calendar', MEMBER, { connectionId: CONN });
        if (!again.ok) expect(again.status).toBe(403);
        const owner = await callTool('sync_external_calendar', OWNER, { connectionId: CONN });
        if (!owner.ok) expect(owner.status).not.toBe(429);
    });

    test('rappels : plafonnés en base et triés par date d\'évènement', async () => {
        const created = await Promise.all([3, 1, 2].map(async (d) => prisma.calendarEvent.create({
            data: { title: `R${d}`, startAt: new Date(`2031-01-0${d}T10:00:00Z`), endAt: new Date(`2031-01-0${d}T11:00:00Z`), creatorId: OWNER, organizationId: ORG },
        })));
        for (const e of created) await prisma.eventReminder.create({ data: { eventId: e.id, userId: OWNER, minutesBefore: 5, remindAt: new Date('2031-01-01T00:00:00Z') } });
        const out = await callTool('list_my_reminders', OWNER, {});
        expect(out.ok).toBe(true);
        if (!out.ok) return;
        const titles = (out.data as { reminders: { event: { title: string } }[] }).reminders.map(r => r.event.title).filter(t => /^R\d$/.test(t));
        expect(titles).toEqual(['R1', 'R2', 'R3']);
    });
});

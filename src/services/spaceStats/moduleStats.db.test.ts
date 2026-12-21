import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

// Intégration contre la base locale : les cinq statistiques ajoutées à Paramètres › Statistiques répondent au
// propriétaire et refusent qui n'est pas membre.

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('../../lib/prisma.js');
const { getAgendaStats, getAiStats, getMessageStats, getOverviewStats, getWhiteboardStats } = await import('./moduleStatsService.js');
const { getToolSpec } = await import('../ai/toolRegistry.js');

const RUN = `mst${Date.now().toString(36)}`;
const OWNER = `${RUN}-owner`, ALICE = `${RUN}-alice`, STRANGER = `${RUN}-stranger`;
const ORG = `${RUN}-org`, SPACE = `${RUN}-space`, CAT = `${RUN}-cat`, THREAD = `${RUN}-thread`;
const now = new Date();
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
const query = { from: new Date(now.getTime() - 7 * 86_400_000).toISOString(), to: new Date(now.getTime() + 60_000).toISOString(), tz: 'UTC' };

beforeAll(async () => {
    for (const id of [OWNER, ALICE, STRANGER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['agenda', 'ai', 'whiteboard'] } });
    for (const userId of [OWNER, ALICE]) await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Chantiers', membersId: [OWNER, ALICE] } });
    await prisma.category.create({ data: { id: CAT, index: 0, name: 'Salons', workspaceId: SPACE, ownerId: OWNER, membersId: [] } });
    await prisma.thread.create({ data: { id: THREAD, categoryId: CAT, index: 0, name: 'suivi-chantiers', type: 'text', ownerId: OWNER, workspaceId: SPACE, membersId: [] } });
    const m1 = await prisma.message.create({ data: { threadId: THREAD, senderId: OWNER, content: 'x', nonce: 'n1', createdAt: minutesAgo(60) } });
    await prisma.message.create({ data: { threadId: THREAD, senderId: ALICE, content: 'x', nonce: 'n2', replyToId: m1.id, createdAt: minutesAgo(30) } });
    await prisma.messageReaction.create({ data: { messageId: m1.id, userId: ALICE, emoji: '👍' } });
    await prisma.calendarEvent.create({
        data: {
            title: 'Point chantier', startAt: minutesAgo(120), endAt: minutesAgo(60), timezone: 'UTC', creatorId: OWNER, organizationId: ORG, threadId: THREAD,
            attendees: { create: [{ userId: ALICE, status: 'ACCEPTED' }] },
        },
    });
    await prisma.whiteboard.create({ data: { id: `${RUN}-wb`, userId: ALICE, orgId: ORG, wkVersion: 1, title: 't', scene: 's', sceneBytes: 2048 } });
    await prisma.aiProviderUsage.create({ data: { organizationId: ORG, provider: 'mistral', month, requests: 12, inputTokens: 1000n, outputTokens: 200n, reasoningTokens: 0n } });
});

afterAll(async () => {
    await prisma.aiProviderUsage.deleteMany({ where: { organizationId: ORG } });
    await prisma.whiteboard.deleteMany({ where: { orgId: ORG } });
    await prisma.calendarEvent.deleteMany({ where: { organizationId: ORG } });
    await prisma.messageReaction.deleteMany({ where: { message: { threadId: THREAD } } });
    await prisma.message.deleteMany({ where: { threadId: THREAD } });
    await prisma.thread.deleteMany({ where: { id: THREAD } });
    await prisma.category.deleteMany({ where: { id: CAT } });
    await prisma.workSpace.deleteMany({ where: { id: SPACE } });
    await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
    await prisma.organization.deleteMany({ where: { id: ORG } });
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, ALICE, STRANGER] } } });
});

describe('statistiques par module (base locale)', () => {
    const org = { kind: 'org' as const };

    test('messages : deux messages, une réponse, une réaction, le salon nommé', async () => {
        const r = await getMessageStats(OWNER, ORG, org, query);
        if (!r.ok) throw new Error(r.error);
        expect(r.data.kpis).toMatchObject({ messages: 2, authors: 2, replies: 1, reactions: 1 });
        expect(r.data.channels[0]).toMatchObject({ threadId: THREAD, messages: 2, name: 'suivi-chantiers', spaceId: SPACE });
    });

    test('agenda : un événement d’une heure, une invitation acceptée ; aussi à l’échelle de l’espace', async () => {
        const r = await getAgendaStats(OWNER, ORG, org, query);
        if (!r.ok) throw new Error(r.error);
        expect(r.data.kpis).toMatchObject({ events: 1, meetingHours: 1, invitations: 1, accepted: 1 });
        const s = await getAgendaStats(OWNER, ORG, { kind: 'space', spaceId: SPACE }, query);
        expect(s.ok && s.data.kpis.events).toBe(1);
    });

    test('Synco AI et tableaux blancs : organisation seulement', async () => {
        const ai = await getAiStats(OWNER, ORG, org, query);
        if (!ai.ok) throw new Error(ai.error);
        expect(ai.data.kpis.requests).toBe(12);
        const wb = await getWhiteboardStats(OWNER, ORG, org, query);
        if (!wb.ok) throw new Error(wb.error);
        expect(wb.data.kpis).toMatchObject({ boards: 1, authors: 1, bytes: 2048 });
        const bySpace = await getAiStats(OWNER, ORG, { kind: 'space', spaceId: SPACE }, query);
        expect(!bySpace.ok && bySpace.status).toBe(400);
    });

    test('vue d’ensemble : les deux membres actifs, l’espace en tête', async () => {
        const r = await getOverviewStats(OWNER, ORG, org, query);
        if (!r.ok) throw new Error(r.error);
        expect(r.data.activeMembers).toBe(2);
        expect(r.data.spaces[0]?.spaceId).toBe(SPACE);
    });

    test('hors de l’organisation : refusé partout', async () => {
        for (const get of [getMessageStats, getAgendaStats, getAiStats, getWhiteboardStats, getOverviewStats]) {
            const r = await get(STRANGER, ORG, org, query);
            expect(r.ok).toBe(false);
        }
    });
});

describe('outil get_stats de Synco AI (base locale)', () => {
    const call = (userId: string, args: unknown) => getToolSpec('get_stats')!.execute!({ orgId: ORG, userId, args });
    const status = (r: Awaited<ReturnType<typeof call>>) => (r.ok ? 0 : r.status);

    test('module éteint : refusé comme sur la page', async () => {
        await prisma.organization.update({ where: { id: ORG }, data: { activeModules: {} } });
        expect(status(await call(OWNER, { kind: 'agenda' }))).toBe(403);
        expect(status(await call(OWNER, { kind: 'ai' }))).toBe(403);
    });

    test('propriétaire : chaque page lue, le kind rappelé dans le résultat', async () => {
        await prisma.organization.update({ where: { id: ORG }, data: { activeModules: { agenda: true, ai: true, whiteboard: true } } });
        const scopes = await call(OWNER, { kind: 'scopes' });
        if (!scopes.ok) throw new Error(scopes.error);
        expect(scopes.data.org).toBe(true);
        expect(scopes.data.spaces.map((s: { id: string }) => s.id)).toContain(SPACE);
        for (const kind of ['overview', 'messages', 'agenda', 'ai', 'whiteboards']) {
            const r = await call(OWNER, { kind, from: query.from, to: query.to, timezone: 'UTC' });
            if (!r.ok) throw new Error(`${kind} : ${r.error}`);
            expect(r.data.kind).toBe(kind);
        }
        const messages = await call(OWNER, { kind: 'messages', spaceId: SPACE, from: query.from });
        expect(messages.ok && messages.data.kpis.messages).toBe(2);
    });

    test('hors de l’organisation : rien n’est rendu', async () => {
        for (const kind of ['scopes', 'overview', 'messages', 'agenda', 'ai', 'whiteboards']) {
            expect(status(await call(STRANGER, { kind })), kind).toBe(403);
        }
        expect(status(await call(STRANGER, { kind: 'messages', spaceId: SPACE }))).toBe(403);
    });
});

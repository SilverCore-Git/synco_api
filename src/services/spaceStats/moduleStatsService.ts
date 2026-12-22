import { prisma } from '../../lib/prisma.js';
import { ok, fail, type ServiceResult } from '../ai/serviceResult.js';
import { loadSpaces, loadUsers, memberFilter, resolveAccess, type StatsAccess, type StatsScope } from './index.js';
import { bucketKeys, previousPeriod, resolvePeriod, type StatsPeriod, type StatsQuery } from './period.js';
import {
    computeAgendaStats, computeAiStats, computeMessageStats, computeOverview, computeWhiteboardStats, monthsOf,
    type ActivityRow, type MessageRow,
} from './moduleStats.js';

/**
 * Paramètres › Statistiques, pages Vue d'ensemble, Messages, Agenda, Synco AI et Tableaux blancs. Mêmes droits que
 * les tâches et les fichiers (resolveAccess) : ORG_STATS pour l'organisation, SPACE_STATS pour un espace. Synco AI
 * et les tableaux blancs n'existent qu'à l'échelle de l'organisation.
 *
 * Les lectures sont bornées (MAX_ROWS) : au-delà, la réponse porte `truncated: true` plutôt que de charger une
 * année de messages d'une organisation de plusieurs milliers de membres.
 */

const MAX_ROWS = 300_000;
const BATCH = 20_000;

const periodInfo = (p: StatsPeriod) => ({
    from: p.from.toISOString(), to: p.to.toISOString(), timezone: p.timezone, granularity: p.granularity, buckets: bucketKeys(p),
});
const between = (r: { from: Date; to: Date }) => ({ gte: r.from, lte: r.to });

/** Lecture par lots ordonnés par id, bornée à MAX_ROWS. */
async function readAll<T extends { id: string }>(page: (cursor: string | undefined) => Promise<T[]>): Promise<{ rows: T[]; truncated: boolean }> {
    const rows: T[] = [];
    let cursor: string | undefined;
    for (;;) {
        const batch = await page(cursor);
        rows.push(...batch);
        if (batch.length < BATCH) return { rows, truncated: false };
        if (rows.length >= MAX_ROWS) return { rows, truncated: true };
        cursor = batch[batch.length - 1]!.id;
    }
}
const pageArgs = (cursor: string | undefined) => ({ take: BATCH, orderBy: { id: 'asc' as const }, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}) });

async function access(userId: string, orgId: string, scope: StatsScope, query: StatsQuery): Promise<ServiceResult<{ a: StatsAccess; members: string[]; period: StatsPeriod; now: Date }>> {
    const r = await resolveAccess(userId, orgId, scope);
    if (!r.ok) return r;
    const m = memberFilter(r.data, userId, query.members);
    if (!m.ok) return m;
    const now = new Date();
    return ok({ a: r.data, members: m.data, period: resolvePeriod(query, now), now });
}

const orgOnly = (scope: StatsScope) => (scope.kind === 'space' ? fail(400, 'Ces statistiques ne se lisent qu’à l’échelle de l’organisation.') : null);

/** Salons de la portée ; le nom d'un salon privé n'est rendu qu'à ses membres. */
async function scopeThreads(userId: string, orgId: string, scope: StatsScope, a: StatsAccess) {
    const threads = await prisma.thread.findMany({
        where: scope.kind === 'space' ? { workspaceId: scope.spaceId } : { workspace: { orgId } },
        select: { id: true, name: true, isPrivate: true, membersId: true, ownerId: true, workspaceId: true },
    });
    const readable = a.readableSpaceIds;
    const canName = (t: (typeof threads)[number]) =>
        (!t.isPrivate || t.ownerId === userId || t.membersId.includes(userId))
        && (!t.workspaceId || !readable || readable.has(t.workspaceId));
    return threads.map(t => ({ id: t.id, spaceId: t.workspaceId, name: canName(t) ? t.name : null }));
}

// ---------- Messages ----------

export async function getMessageStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery) {
    const r = await access(userId, orgId, scope, query);
    if (!r.ok) return r;
    const { a, members, period } = r.data;
    const threads = await scopeThreads(userId, orgId, scope, a);
    const threadIds = threads.map(t => t.id);
    const sender = members.length ? { senderId: { in: members } } : {};
    const prev = previousPeriod(period);

    const [{ rows, truncated }, previous, reactions] = await Promise.all([
        readAll(cursor => prisma.message.findMany({
            where: { threadId: { in: threadIds }, createdAt: between(period), ...sender },
            select: { id: true, threadId: true, senderId: true, createdAt: true, replyToId: true, isWebhook: true, pinnedAt: true },
            ...pageArgs(cursor),
        })),
        prisma.message.count({ where: { threadId: { in: threadIds }, createdAt: between(prev), isWebhook: false, ...sender } }),
        prisma.messageReaction.count({ where: { createdAt: between(period), message: { threadId: { in: threadIds } }, ...(members.length ? { userId: { in: members } } : {}) } }),
    ]);

    const computed = computeMessageStats({
        period, previous, reactions,
        rows: rows.map((m): MessageRow => ({
            threadId: m.threadId, senderId: m.senderId, createdAt: m.createdAt,
            isReply: !!m.replyToId, isWebhook: m.isWebhook, pinned: !!m.pinnedAt,
        })),
    });
    if (!a.canSeeMembers) computed.members = computed.members.filter(m => m.userId === userId);

    const byId = new Map(threads.map(t => [t.id, t]));
    const channels = computed.channels.map(c => ({ ...c, name: byId.get(c.threadId)?.name ?? null, spaceId: byId.get(c.threadId)?.spaceId ?? null }));
    const [users, spacesMeta] = await Promise.all([
        loadUsers(computed.members.map(m => m.userId)),
        loadSpaces(orgId, channels.map(c => c.spaceId)),
    ]);
    return ok({
        ...computed, channels, scope: scope.kind, period: periodInfo(period), canSeeMembers: a.canSeeMembers,
        channelCount: threads.length, memberCount: a.memberIds.length, truncated, users, spacesMeta,
    });
}

// ---------- Agenda ----------

export async function getAgendaStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery) {
    const r = await access(userId, orgId, scope, query);
    if (!r.ok) return r;
    const { a, members, period, now } = r.data;
    const base = {
        organizationId: orgId,
        source: 'NATIVE' as const,
        isCancelled: false,
        ...(scope.kind === 'space' ? { thread: { workspaceId: scope.spaceId } } : {}),
        ...(members.length ? { OR: [{ creatorId: { in: members } }, { attendees: { some: { userId: { in: members } } } }] } : {}),
    };
    const select = { id: true, title: true, creatorId: true, startAt: true, endAt: true, allDay: true, attendees: { select: { userId: true, status: true } } };
    const soon = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    const [rows, previous, upcoming, connections] = await Promise.all([
        prisma.calendarEvent.findMany({ where: { ...base, startAt: between(period) }, select, take: MAX_ROWS }),
        prisma.calendarEvent.count({ where: { ...base, startAt: between(previousPeriod(period)) } }),
        prisma.calendarEvent.findMany({ where: { ...base, startAt: { gt: now, lte: soon }, attendees: { some: { status: 'PENDING' } } }, select, orderBy: { startAt: 'asc' }, take: 200 }),
        scope.kind === 'org'
            ? prisma.externalCalendarConnection.findMany({ where: { organizationId: orgId, status: 'ACTIVE' }, select: { provider: true } })
            : Promise.resolve([]),
    ]);

    const computed = computeAgendaStats({ period, now, rows, previous, upcoming });
    if (!a.canSeeMembers) computed.organizers = computed.organizers.filter(o => o.userId === userId);

    // Titre d'un événement à relancer : seulement pour son créateur ou ses invités.
    const titleOf = new Map(upcoming.map(e => [e.id, (e.creatorId === userId || e.attendees.some(x => x.userId === userId)) ? e.title : null]));
    const byProvider: Record<string, number> = {};
    for (const c of connections) byProvider[c.provider] = (byProvider[c.provider] ?? 0) + 1;

    return ok({
        ...computed,
        pendingUpcoming: computed.pendingUpcoming.map(e => ({ ...e, startAt: e.startAt.toISOString(), title: titleOf.get(e.id) ?? null })),
        connections: { total: connections.length, byProvider },
        scope: scope.kind, period: periodInfo(period), canSeeMembers: a.canSeeMembers, memberCount: a.memberIds.length,
        users: await loadUsers(computed.organizers.map(o => o.userId)),
    });
}

// ---------- Synco AI ----------

/** Les 12 derniers mois « AAAA-MM » jusqu'au mois de `to`. */
function lastMonths(period: StatsPeriod): string[] {
    const [y, m] = monthsOf({ ...period, from: period.to })[0]!.split('-').map(Number) as [number, number];
    return Array.from({ length: 12 }, (_, i) => {
        const d = new Date(Date.UTC(y, m - 1 - (11 - i), 1));
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    });
}

export async function getAiStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery) {
    const refused = orgOnly(scope);
    if (refused) return refused;
    const r = await access(userId, orgId, scope, query);
    if (!r.ok) return r;
    const { a, period } = r.data;
    const months = lastMonths(period);
    const wanted = [...new Set([...months, ...monthsOf(period)])];
    const prev = previousPeriod(period);

    const [usage, sessions, previousSessions, plans] = await Promise.all([
        prisma.aiProviderUsage.findMany({
            where: { organizationId: orgId, month: { in: wanted } },
            select: { provider: true, month: true, requests: true, inputTokens: true, outputTokens: true, reasoningTokens: true },
        }),
        prisma.aiChatSession.findMany({
            where: { orgId, OR: [{ createdAt: between(period) }, { updatedAt: between(period) }] },
            select: { userId: true, createdAt: true, updatedAt: true },
            take: MAX_ROWS,
        }),
        prisma.aiChatSession.count({ where: { orgId, createdAt: between(prev) } }),
        prisma.aiActionPlan.findMany({ where: { orgId, createdAt: between(period) }, select: { status: true, createdAt: true }, take: MAX_ROWS }),
    ]);

    return ok({
        ...computeAiStats({ period, usage, lastMonths: months, sessions, previousSessions, plans }),
        scope: scope.kind, period: periodInfo(period), memberCount: a.memberIds.length,
    });
}

// ---------- Tableaux blancs ----------

export async function getWhiteboardStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery) {
    const refused = orgOnly(scope);
    if (refused) return refused;
    const r = await access(userId, orgId, scope, query);
    if (!r.ok) return r;
    const { a, period, now } = r.data;
    const rows = await prisma.whiteboard.findMany({ where: { orgId }, select: { userId: true, createdAt: true, updatedAt: true, sceneBytes: true }, take: MAX_ROWS });
    return ok({
        ...computeWhiteboardStats({ period, now, rows }),
        scope: scope.kind, period: periodInfo(period), memberCount: a.memberIds.length,
    });
}

// ---------- Vue d'ensemble ----------

export async function getOverviewStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery) {
    const r = await access(userId, orgId, scope, query);
    if (!r.ok) return r;
    const { a, members, period } = r.data;
    // Période et précédente d'un coup : la comparaison des membres actifs en a besoin.
    const span = { from: previousPeriod(period).from, to: period.to };
    const space = scope.kind === 'space' ? scope.spaceId : null;
    const who = <K extends string>(k: K) => (members.length ? { [k]: { in: members } } as Record<K, { in: string[] }> : {});

    const [msg, ev, files, events, ai] = await Promise.all([
        readAll(c => prisma.message.findMany({
            where: { createdAt: between(span), isWebhook: false, thread: space ? { workspaceId: space } : { workspace: { orgId } }, ...who('senderId') },
            select: { id: true, senderId: true, createdAt: true, thread: { select: { workspaceId: true } } }, ...pageArgs(c),
        })),
        readAll(c => prisma.taskEvent.findMany({
            where: { createdAt: between(span), ...(space ? { spaceId: space } : { organizationId: orgId }), ...who('actorId') },
            select: { id: true, actorId: true, spaceId: true, createdAt: true }, ...pageArgs(c),
        })),
        readAll(c => prisma.storedFile.findMany({
            where: { createdAt: between(span), ...(space ? { workspaceId: space } : { orgId }), ...who('ownerId') },
            select: { id: true, ownerId: true, workspaceId: true, createdAt: true }, ...pageArgs(c),
        })),
        prisma.calendarEvent.findMany({
            where: { organizationId: orgId, source: 'NATIVE', createdAt: between(span), ...(space ? { thread: { workspaceId: space } } : {}), ...who('creatorId') },
            select: { creatorId: true, createdAt: true, thread: { select: { workspaceId: true } } }, take: MAX_ROWS,
        }),
        space ? Promise.resolve([]) : prisma.aiChatSession.findMany({ where: { orgId, createdAt: between(span), ...who('userId') }, select: { userId: true, createdAt: true }, take: MAX_ROWS }),
    ]);

    const rows: ActivityRow[] = [
        ...msg.rows.map(m => ({ userId: m.senderId, spaceId: m.thread.workspaceId, at: m.createdAt })),
        ...ev.rows.map(e => ({ userId: e.actorId, spaceId: e.spaceId, at: e.createdAt })),
        ...files.rows.map(f => ({ userId: f.ownerId, spaceId: f.workspaceId, at: f.createdAt })),
        ...events.map(e => ({ userId: e.creatorId, spaceId: e.thread?.workspaceId ?? null, at: e.createdAt })),
        ...ai.map(s => ({ userId: s.userId, spaceId: null, at: s.createdAt })),
    ];
    const computed = computeOverview({ period, rows });
    return ok({
        ...computed,
        scope: scope.kind, period: periodInfo(period), memberCount: members.length || a.memberIds.length,
        truncated: msg.truncated || ev.truncated || files.truncated,
        spacesMeta: await loadSpaces(orgId, computed.spaces.map(s => s.spaceId)),
    });
}

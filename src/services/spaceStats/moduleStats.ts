import { bucketKeyFn, bucketKeys, inRange, localPartsReader, previousPeriod, type StatsPeriod } from './period.js';

/**
 * Calculs purs des statistiques par module ajoutées à Paramètres › Statistiques : messages, agenda, Synco AI,
 * tableaux blancs et vue d'ensemble. Les lectures en base sont dans moduleStatsService.ts ; ici, des lignes déjà
 * filtrées par droits, pour que les règles se testent sans base.
 *
 * Rien n'est lu du contenu : les messages, les conversations de Synco AI et les tableaux blancs sont chiffrés. On
 * compte des lignes, des dates et des tailles.
 */

const grid = (): number[][] => Array.from({ length: 7 }, () => Array<number>(24).fill(0));
const top = <T>(rows: T[], by: (r: T) => number, n: number): T[] => [...rows].sort((a, b) => by(b) - by(a)).slice(0, n);
const HOUR_MS = 60 * 60 * 1000;

// ---------- Messages ----------

export interface MessageRow {
    threadId: string;
    senderId: string | null;
    createdAt: Date;
    isReply: boolean;
    isWebhook: boolean;
    pinned: boolean;
}

export function computeMessageStats(input: {
    period: StatsPeriod;
    rows: MessageRow[];
    /** Messages de la période précédente, déjà comptés. */
    previous: number;
    reactions: number;
    topN?: number;
}) {
    const { period, rows } = input;
    const n = input.topN ?? 10;
    const key = bucketKeyFn(period);
    const read = localPartsReader(period.timezone);
    const series = new Map(bucketKeys(period).map(k => [k, 0]));
    const heatmap = grid();
    const byThread = new Map<string, number>();
    const bySender = new Map<string, number>();
    let replies = 0, webhook = 0, pinned = 0;

    for (const m of rows) {
        if (m.isWebhook) { webhook++; continue; }
        const k = key(m.createdAt);
        series.set(k, (series.get(k) ?? 0) + 1);
        const p = read(m.createdAt);
        heatmap[p.weekday - 1]![p.hour]!++;
        byThread.set(m.threadId, (byThread.get(m.threadId) ?? 0) + 1);
        if (m.senderId) bySender.set(m.senderId, (bySender.get(m.senderId) ?? 0) + 1);
        if (m.isReply) replies++;
        if (m.pinned) pinned++;
    }
    const messages = rows.length - webhook;

    return {
        kpis: {
            messages,
            previous: input.previous,
            authors: bySender.size,
            reactions: input.reactions,
            replies,
            webhookMessages: webhook,
            pinned,
            activeChannels: byThread.size,
        },
        series: [...series].map(([bucket, count]) => ({ bucket, messages: count })),
        heatmap,
        channels: top([...byThread].map(([threadId, count]) => ({ threadId, messages: count })), r => r.messages, n),
        members: top([...bySender].map(([userId, count]) => ({ userId, messages: count })), r => r.messages, n),
    };
}

// ---------- Agenda ----------

export interface EventRow {
    id: string;
    creatorId: string;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    attendees: Array<{ userId: string; status: string }>;
}

/** Durée comptée comme temps de réunion : les journées entières et les plages de plus de 12 h n'en sont pas. */
export function meetingHours(e: Pick<EventRow, 'startAt' | 'endAt' | 'allDay'>): number {
    if (e.allDay) return 0;
    const h = (e.endAt.getTime() - e.startAt.getTime()) / HOUR_MS;
    return h > 0 && h <= 12 ? h : 0;
}

export function computeAgendaStats(input: {
    period: StatsPeriod;
    now: Date;
    /** Événements commencés dans la période. */
    rows: EventRow[];
    previous: number;
    /** Événements à venir (après `now`) qui attendent encore des réponses. */
    upcoming: EventRow[];
    topN?: number;
}) {
    const { period, rows } = input;
    const n = input.topN ?? 10;
    const key = bucketKeyFn(period);
    const read = localPartsReader(period.timezone);
    const series = new Map(bucketKeys(period).map(k => [k, { events: 0, hours: 0 }]));
    const heatmap = grid();
    const organizers = new Map<string, { events: number; hours: number }>();
    const answers = { accepted: 0, declined: 0, tentative: 0, pending: 0 };
    let hours = 0;

    for (const e of rows) {
        const h = meetingHours(e);
        hours += h;
        const b = series.get(key(e.startAt));
        if (b) { b.events++; b.hours += h; }
        if (!e.allDay) { const p = read(e.startAt); heatmap[p.weekday - 1]![p.hour]!++; }
        const o = organizers.get(e.creatorId) ?? { events: 0, hours: 0 };
        o.events++; o.hours += h;
        organizers.set(e.creatorId, o);
        for (const a of e.attendees) {
            if (a.userId === e.creatorId) continue;
            if (a.status === 'ACCEPTED') answers.accepted++;
            else if (a.status === 'DECLINED') answers.declined++;
            else if (a.status === 'TENTATIVE') answers.tentative++;
            else answers.pending++;
        }
    }
    const round1 = (x: number) => Math.round(x * 10) / 10;

    return {
        kpis: {
            events: rows.length,
            previous: input.previous,
            meetingHours: round1(hours),
            invitations: answers.accepted + answers.declined + answers.tentative + answers.pending,
            ...answers,
        },
        series: [...series].map(([bucket, v]) => ({ bucket, events: v.events, hours: round1(v.hours) })),
        heatmap,
        organizers: top([...organizers].map(([userId, v]) => ({ userId, events: v.events, hours: round1(v.hours) })), r => r.hours || r.events / 100, n),
        pendingUpcoming: top(
            input.upcoming
                .filter(e => e.startAt.getTime() > input.now.getTime())
                .map(e => ({ id: e.id, startAt: e.startAt, pending: e.attendees.filter(a => a.userId !== e.creatorId && a.status === 'PENDING').length }))
                .filter(e => e.pending > 0),
            r => -r.startAt.getTime(), 5,
        ),
    };
}

// ---------- Synco AI ----------

export interface AiUsageRow { provider: string; month: string; requests: number; inputTokens: bigint; outputTokens: bigint; reasoningTokens: bigint }
export interface AiSessionRow { userId: string; createdAt: Date; updatedAt: Date }
export interface AiPlanRow { status: string; createdAt: Date }

/** Mois « AAAA-MM » couverts par la période, bornes comprises. */
export function monthsOf(period: Pick<StatsPeriod, 'from' | 'to' | 'timezone'>): string[] {
    const read = localPartsReader(period.timezone);
    const a = read(period.from), b = read(period.to);
    const out: string[] = [];
    for (let y = a.year, m = a.month; y < b.year || (y === b.year && m <= b.month); m === 12 ? (y++, m = 1) : m++) {
        out.push(`${y}-${String(m).padStart(2, '0')}`);
    }
    return out;
}

const PLAN_GROUPS: Record<string, 'done' | 'rejected' | 'expired' | 'open' | 'other'> = {
    done: 'done', rejected: 'rejected', expired: 'expired',
    proposed: 'open', accepted: 'open', executing: 'open',
    failed: 'other', interrupted: 'other', stopped: 'other',
};

export function computeAiStats(input: {
    period: StatsPeriod;
    usage: AiUsageRow[];
    /** Les 12 derniers mois « AAAA-MM », du plus ancien au plus récent. */
    lastMonths: string[];
    sessions: AiSessionRow[];
    previousSessions: number;
    plans: AiPlanRow[];
}) {
    const { period } = input;
    const periodMonths = new Set(monthsOf(period));
    const tokens = (r: AiUsageRow) => Number(r.inputTokens + r.outputTokens + r.reasoningTokens);

    const months = input.lastMonths.map(month => {
        const rows = input.usage.filter(r => r.month === month);
        return { month, requests: rows.reduce((s, r) => s + r.requests, 0), tokens: rows.reduce((s, r) => s + tokens(r), 0) };
    });
    const providers = new Map<string, { requests: number; tokens: number }>();
    let inputTokens = 0, outputTokens = 0, requests = 0;
    for (const r of input.usage) {
        if (!periodMonths.has(r.month)) continue;
        const p = providers.get(r.provider) ?? { requests: 0, tokens: 0 };
        p.requests += r.requests; p.tokens += tokens(r);
        providers.set(r.provider, p);
        requests += r.requests;
        inputTokens += Number(r.inputTokens);
        outputTokens += Number(r.outputTokens + r.reasoningTokens);
    }

    const key = bucketKeyFn(period);
    const series = new Map(bucketKeys(period).map(k => [k, 0]));
    const users = new Set<string>();
    let opened = 0;
    for (const s of input.sessions) {
        if (inRange(s.createdAt, period)) {
            opened++;
            const k = key(s.createdAt);
            series.set(k, (series.get(k) ?? 0) + 1);
        }
        if (inRange(s.updatedAt, period) || inRange(s.createdAt, period)) users.add(s.userId);
    }
    const plans = { done: 0, rejected: 0, expired: 0, open: 0, other: 0 };
    for (const p of input.plans) plans[PLAN_GROUPS[p.status] ?? 'other']++;

    return {
        /** Mois de la période : les compteurs de requêtes et de jetons n'existent que par mois. */
        usageMonths: [...periodMonths],
        kpis: { requests, inputTokens, outputTokens, users: users.size, conversations: opened, previousConversations: input.previousSessions },
        months,
        providers: [...providers].map(([provider, v]) => ({ provider, ...v })).sort((a, b) => b.requests - a.requests),
        series: [...series].map(([bucket, count]) => ({ bucket, conversations: count })),
        plans: { ...plans, total: input.plans.length },
    };
}

// ---------- Tableaux blancs ----------

export interface WhiteboardRow { userId: string; createdAt: Date; updatedAt: Date; sceneBytes: number }

const DAY_MS = 24 * HOUR_MS;

export function computeWhiteboardStats(input: { period: StatsPeriod; now: Date; rows: WhiteboardRow[] }) {
    const { period, rows, now } = input;
    const key = bucketKeyFn(period);
    const series = new Map(bucketKeys(period).map(k => [k, 0]));
    let created = 0, updated = 0, bytes = 0;
    const age = { week: 0, month: 0, quarter: 0, older: 0 };
    for (const w of rows) {
        bytes += w.sceneBytes;
        if (inRange(w.createdAt, period)) created++;
        if (inRange(w.updatedAt, period)) {
            updated++;
            const k = key(w.updatedAt);
            series.set(k, (series.get(k) ?? 0) + 1);
        }
        const days = (now.getTime() - w.updatedAt.getTime()) / DAY_MS;
        if (days <= 7) age.week++;
        else if (days <= 30) age.month++;
        else if (days <= 90) age.quarter++;
        else age.older++;
    }
    return {
        kpis: { boards: rows.length, created, updated, authors: new Set(rows.map(r => r.userId)).size, bytes },
        series: [...series].map(([bucket, count]) => ({ bucket, updated: count })),
        age,
    };
}

// ---------- Vue d'ensemble ----------

export interface ActivityRow { userId: string | null; spaceId: string | null; at: Date }

/** Membres actifs : au moins une action datée (message, tâche, fichier, événement, conversation) dans la tranche. */
export function computeOverview(input: { period: StatsPeriod; rows: ActivityRow[]; topSpaces?: number }) {
    const { period } = input;
    const key = bucketKeyFn(period);
    const prev = previousPeriod(period);
    const buckets = new Map(bucketKeys(period).map(k => [k, new Set<string>()]));
    const all = new Set<string>();
    const previous = new Set<string>();
    const spaces = new Map<string, number>();
    for (const r of input.rows) {
        if (inRange(r.at, period)) {
            if (r.userId) { buckets.get(key(r.at))?.add(r.userId); all.add(r.userId); }
            if (r.spaceId) spaces.set(r.spaceId, (spaces.get(r.spaceId) ?? 0) + 1);
        } else if (r.userId && inRange(r.at, prev)) previous.add(r.userId);
    }
    return {
        activeMembers: all.size,
        previousActiveMembers: previous.size,
        series: [...buckets].map(([bucket, set]) => ({ bucket, active: set.size })),
        spaces: top([...spaces].map(([spaceId, actions]) => ({ spaceId, actions })), r => r.actions, input.topSpaces ?? 5),
    };
}

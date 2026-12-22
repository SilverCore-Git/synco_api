import { describe, expect, test } from 'bun:test';
import { resolvePeriod } from './period.js';
import {
    computeAgendaStats, computeAiStats, computeMessageStats, computeOverview, computeWhiteboardStats, meetingHours, monthsOf,
} from './moduleStats.js';

const period = resolvePeriod({ from: '2026-11-02T00:00:00.000Z', to: '2026-11-15T23:00:00.000Z', tz: 'Europe/Paris' }, new Date('2026-11-16T10:00:00Z'));
const at = (iso: string) => new Date(iso);

describe('statistiques des messages', () => {
    test('les webhooks sont comptés à part ; auteurs, réponses, salons et heures', () => {
        const r = computeMessageStats({
            period, previous: 2, reactions: 5,
            rows: [
                { threadId: 't1', senderId: 'a', createdAt: at('2026-11-03T09:10:00Z'), isReply: false, isWebhook: false, pinned: false },
                { threadId: 't1', senderId: 'b', createdAt: at('2026-11-03T09:20:00Z'), isReply: true, isWebhook: false, pinned: true },
                { threadId: 't2', senderId: 'a', createdAt: at('2026-11-04T14:00:00Z'), isReply: false, isWebhook: false, pinned: false },
                { threadId: 't2', senderId: null, createdAt: at('2026-11-04T14:05:00Z'), isReply: false, isWebhook: true, pinned: false },
            ],
        });
        expect(r.kpis).toEqual({ messages: 3, previous: 2, authors: 2, reactions: 5, replies: 1, webhookMessages: 1, pinned: 1, activeChannels: 2 });
        expect(r.channels).toEqual([{ threadId: 't1', messages: 2 }, { threadId: 't2', messages: 1 }]);
        expect(r.series.reduce((s, b) => s + b.messages, 0)).toBe(3);
        // Mardi 3 novembre, 10 h à Paris (UTC+1).
        expect(r.heatmap[1]![10]).toBe(2);
    });
});

describe('statistiques de l’agenda', () => {
    test('heures de réunion : ni journée entière ni plage de plus de 12 h', () => {
        expect(meetingHours({ startAt: at('2026-11-03T09:00:00Z'), endAt: at('2026-11-03T10:30:00Z'), allDay: false })).toBe(1.5);
        expect(meetingHours({ startAt: at('2026-11-03T00:00:00Z'), endAt: at('2026-11-04T00:00:00Z'), allDay: true })).toBe(0);
        expect(meetingHours({ startAt: at('2026-11-03T08:00:00Z'), endAt: at('2026-11-04T08:00:00Z'), allDay: false })).toBe(0);
    });

    test('réponses aux invitations, sans l’organisateur ; à relancer, du plus proche au plus lointain', () => {
        const ev = (id: string, start: string, att: Array<[string, string]>) => ({
            id, creatorId: 'org', startAt: at(start), endAt: new Date(at(start).getTime() + 3_600_000), allDay: false,
            attendees: att.map(([userId, status]) => ({ userId, status })),
        });
        const r = computeAgendaStats({
            period, now: at('2026-11-16T10:00:00Z'), previous: 1,
            rows: [ev('e1', '2026-11-05T09:00:00Z', [['org', 'ACCEPTED'], ['a', 'ACCEPTED'], ['b', 'DECLINED'], ['c', 'PENDING']])],
            upcoming: [ev('u2', '2026-11-26T13:00:00Z', [['a', 'PENDING']]), ev('u1', '2026-11-23T09:00:00Z', [['a', 'PENDING'], ['b', 'PENDING']])],
        });
        expect(r.kpis).toEqual({ events: 1, previous: 1, meetingHours: 1, invitations: 3, accepted: 1, declined: 1, tentative: 0, pending: 1 });
        expect(r.pendingUpcoming.map(e => [e.id, e.pending])).toEqual([['u1', 2], ['u2', 1]]);
        expect(r.organizers).toEqual([{ userId: 'org', events: 1, hours: 1 }]);
    });
});

describe('statistiques de Synco AI', () => {
    test('mois de la période, fournisseurs, conversations et actions', () => {
        expect(monthsOf({ from: at('2026-10-17T00:00:00Z'), to: at('2026-11-16T00:00:00Z'), timezone: 'Europe/Paris' })).toEqual(['2026-10', '2026-11']);
        const u = (provider: string, month: string, requests: number) => ({ provider, month, requests, inputTokens: 100n, outputTokens: 40n, reasoningTokens: 10n });
        const r = computeAiStats({
            period,
            lastMonths: ['2026-10', '2026-11'],
            usage: [u('mistral', '2026-11', 7), u('anthropic', '2026-11', 3), u('mistral', '2026-10', 50)],
            sessions: [
                { userId: 'a', createdAt: at('2026-11-03T09:00:00Z'), updatedAt: at('2026-11-03T09:30:00Z') },
                { userId: 'b', createdAt: at('2026-10-01T09:00:00Z'), updatedAt: at('2026-11-10T09:00:00Z') },
            ],
            previousSessions: 4,
            plans: [{ status: 'done', createdAt: at('2026-11-03T00:00:00Z') }, { status: 'rejected', createdAt: at('2026-11-03T00:00:00Z') }, { status: 'proposed', createdAt: at('2026-11-03T00:00:00Z') }],
        });
        expect(r.kpis).toEqual({ requests: 10, inputTokens: 200, outputTokens: 100, users: 2, conversations: 1, previousConversations: 4 });
        expect(r.providers.map(p => [p.provider, p.requests])).toEqual([['mistral', 7], ['anthropic', 3]]);
        expect(r.months).toEqual([{ month: '2026-10', requests: 50, tokens: 150 }, { month: '2026-11', requests: 10, tokens: 300 }]);
        expect(r.plans).toEqual({ done: 1, rejected: 1, expired: 0, open: 1, other: 0, total: 3 });
    });
});

describe('statistiques des tableaux blancs et vue d’ensemble', () => {
    test('tableaux : créés, modifiés, auteurs, âge', () => {
        const r = computeWhiteboardStats({
            period, now: at('2026-11-16T10:00:00Z'),
            rows: [
                { userId: 'a', createdAt: at('2026-11-03T00:00:00Z'), updatedAt: at('2026-11-14T00:00:00Z'), sceneBytes: 1000 },
                { userId: 'a', createdAt: at('2026-06-01T00:00:00Z'), updatedAt: at('2026-06-02T00:00:00Z'), sceneBytes: 500 },
            ],
        });
        expect(r.kpis).toEqual({ boards: 2, created: 1, updated: 1, authors: 1, bytes: 1500 });
        expect(r.age).toEqual({ week: 1, month: 0, quarter: 0, older: 1 });
    });

    test('membres actifs : distincts par tranche, la période précédente comptée à part', () => {
        const r = computeOverview({
            period,
            rows: [
                { userId: 'a', spaceId: 's1', at: at('2026-11-03T09:00:00Z') },
                { userId: 'a', spaceId: 's1', at: at('2026-11-03T15:00:00Z') },
                { userId: 'b', spaceId: 's2', at: at('2026-11-03T16:00:00Z') },
                { userId: 'c', spaceId: 's2', at: at('2026-10-25T09:00:00Z') },
            ],
        });
        expect(r.activeMembers).toBe(2);
        expect(r.previousActiveMembers).toBe(1);
        expect(r.series.find(b => b.bucket === '2026-11-03')?.active).toBe(2);
        expect(r.spaces).toEqual([{ spaceId: 's1', actions: 2 }, { spaceId: 's2', actions: 1 }]);
    });
});

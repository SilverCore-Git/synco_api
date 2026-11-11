import { describe, test, expect } from 'bun:test';
import { bucketKeyFn, bucketKeys, granularityFor, parseIdList, percentiles, resolvePeriod, type StatsPeriod } from './period.js';
import { computeTaskStats, type TaskRow } from './tasksStats.js';
import { computeFileStats, fileFamily, type FileRow } from './filesStats.js';

const PARIS = 'Europe/Paris';
const NOW = new Date('2026-11-11T12:00:00Z');
const d = (iso: string) => new Date(iso);

describe('période', () => {
    test('30 derniers jours par défaut, au jour', () => {
        const p = resolvePeriod({}, NOW);
        expect(p.to).toEqual(NOW);
        expect(p.from).toEqual(d('2026-10-12T12:00:00Z'));
        expect(p.granularity).toBe('day');
        expect(p.timezone).toBe(PARIS);
    });

    test('bornes inversées, futur et fuseau invalide corrigés', () => {
        const p = resolvePeriod({ from: '2027-01-01T00:00:00Z', to: '2026-01-01T00:00:00Z', tz: 'Nulle/Part' }, NOW);
        expect(p.from).toEqual(d('2026-01-01T00:00:00Z'));
        expect(p.to).toEqual(NOW);
        expect(p.timezone).toBe(PARIS);
        expect(p.granularity).toBe('month');
    });

    test('granularité', () => {
        expect(granularityFor(31)).toBe('day');
        expect(granularityFor(90)).toBe('week');
        expect(granularityFor(365)).toBe('month');
    });

    test('clé de semaine = lundi local, même à minuit passé à Paris', () => {
        const p: StatsPeriod = { from: NOW, to: NOW, timezone: PARIS, granularity: 'week' };
        // Dimanche 15/11 à 23h30 UTC = lundi 16/11 à 0h30 à Paris.
        expect(bucketKeyFn(p)(d('2026-11-15T23:30:00Z'))).toBe('2026-11-16');
        expect(bucketKeyFn(p)(d('2026-11-15T22:30:00Z'))).toBe('2026-11-09');
    });

    test('tranches journalières continues malgré le passage à l\'heure d\'hiver', () => {
        const keys = bucketKeys({ from: d('2026-10-24T10:00:00Z'), to: d('2026-10-27T10:00:00Z'), timezone: PARIS, granularity: 'day' });
        expect(keys).toEqual(['2026-10-24', '2026-10-25', '2026-10-26', '2026-10-27']);
    });

    test('liste d\'identifiants et centiles', () => {
        expect(parseIdList(' a, b,,a ')).toEqual(['a', 'b']);
        expect(percentiles([])).toEqual({ median: null, p90: null });
        expect(percentiles([1, 2, 3, 4, 5])).toEqual({ median: 3, p90: 4.6 });
    });
});

function task(over: Partial<TaskRow> & { id: string }): TaskRow {
    return {
        title: over.id, status: 'TODO', statusChangedAt: d('2026-11-01T10:00:00Z'), createdAt: d('2026-11-01T10:00:00Z'),
        dueDate: null, archived: false, archivedAt: null, creatorId: 'alice', parentTaskId: null, todoListId: null, spaceId: 's1',
        assigneeIds: [], tagIds: [], hasFiles: false, ...over,
    };
}

describe('statistiques des tâches', () => {
    const period = resolvePeriod({ from: '2026-11-02T00:00:00Z', to: '2026-11-11T12:00:00Z' }, NOW);
    const tasks: TaskRow[] = [
        // Créée avant la période, terminée dedans, dans les temps.
        task({ id: 'a', status: 'DONE', createdAt: d('2026-10-20T08:00:00Z'), statusChangedAt: d('2026-11-03T08:00:00Z'),
            dueDate: d('2026-11-05T00:00:00Z'), assigneeIds: ['bob'], tagIds: ['t1'] }),
        // Créée dans la période, en cours depuis longtemps ? non : récente.
        task({ id: 'b', status: 'IN_PROGRESS', createdAt: d('2026-11-04T09:00:00Z'), statusChangedAt: d('2026-11-05T09:00:00Z'),
            assigneeIds: ['bob'], tagIds: ['t1'] }),
        // En retard, non assignée.
        task({ id: 'c', createdAt: d('2026-11-06T09:00:00Z'), dueDate: d('2026-11-08T00:00:00Z') }),
        // Bloquée « en cours » depuis plus de 14 jours.
        task({ id: 'd', status: 'IN_PROGRESS', createdAt: d('2026-09-01T09:00:00Z'), statusChangedAt: d('2026-09-02T09:00:00Z'),
            assigneeIds: ['carol'] }),
        // Archivée sans être terminée : sort du backlog à l'archivage.
        task({ id: 'e', archived: true, archivedAt: d('2026-11-07T09:00:00Z'), createdAt: d('2026-10-01T09:00:00Z') }),
    ];

    const stats = computeTaskStats({
        period, now: NOW, tasks, lists: [],
        statusEvents: [
            { taskId: 'a', fromStatus: 'TODO', toStatus: 'IN_PROGRESS', createdAt: d('2026-11-02T08:00:00Z') },
            { taskId: 'a', fromStatus: 'DONE', toStatus: 'TODO', createdAt: d('2026-11-02T20:00:00Z') },
        ],
        memberIds: ['alice', 'bob', 'carol', 'dave'],
        historySince: d('2026-11-01T00:00:00Z'),
    });

    test('indicateurs', () => {
        expect(stats.kpis.total).toBe(4);
        expect(stats.kpis.archived).toBe(1);
        expect(stats.kpis.done).toBe(1);
        expect(stats.kpis.inProgress).toBe(2);
        expect(stats.kpis.overdue).toBe(1);
        expect(stats.kpis.unassigned).toBe(1);
        expect(stats.kpis.created).toBe(2);
        expect(stats.kpis.completed).toBe(1);
        expect(stats.kpis.reopened).toBe(1);
        expect(stats.kpis.onTime).toEqual({ onTime: 1, late: 0, rate: 1 });
        expect(stats.kpis.leadTime.medianHours).toBe(14 * 24);
        expect(stats.kpis.cycleTime.medianHours).toBe(24);
    });

    test('backlog : ouvert avant la période, puis créations et clôtures', () => {
        // Avant la période : a, d, e ouvertes → 3.
        const byDay = Object.fromEntries(stats.flow.map(f => [f.bucket, f]));
        expect(byDay['2026-11-02']!.open).toBe(3);
        expect(byDay['2026-11-03']!.open).toBe(2); // a terminée
        expect(byDay['2026-11-04']!.open).toBe(3); // b créée
        expect(byDay['2026-11-06']!.open).toBe(4); // c créée
        expect(byDay['2026-11-07']!.open).toBe(3); // e archivée
        expect(stats.flow[stats.flow.length - 1]!.open).toBe(3);
        expect(stats.flow.reduce((n, f) => n + f.created, 0)).toBe(2);
    });

    test('vigilance, membres, tags', () => {
        expect(stats.stuck.map(s => s.id)).toEqual(['d']);
        expect(stats.overdueTasks.map(s => s.id)).toEqual(['c']);
        const bob = stats.members.find(m => m.userId === 'bob')!;
        expect(bob).toMatchObject({ open: 1, inProgress: 1, completed: 1 });
        expect(stats.members.find(m => m.userId === 'dave')).toMatchObject({ open: 0, completed: 0 });
        expect(stats.tags.find(t => t.tagId === 't1')).toMatchObject({ total: 2, open: 1, completed: 1 });
        expect(stats.tags.find(t => t.tagId === null)).toMatchObject({ total: 2, open: 2, overdue: 1 });
    });

    test('heatmap en heure locale', () => {
        // b créée le mercredi 4/11 à 10h à Paris.
        expect(stats.heatmap.created[2]![10]).toBe(1);
    });
});

describe('statistiques des fichiers', () => {
    const period = resolvePeriod({ from: '2026-11-02T00:00:00Z', to: '2026-11-11T12:00:00Z' }, NOW);
    const file = (over: Partial<FileRow> & { id: string }): FileRow => ({
        name: over.id, mimeType: 'application/octet-stream', size: 100, ownerId: 'alice', folderId: null,
        messageId: null, dmMessageId: null, taskId: null, spaceId: 's1', createdAt: d('2026-11-05T10:00:00Z'), updatedAt: d('2026-11-05T10:00:00Z'), ...over,
    });
    const stats = computeFileStats({
        period, now: NOW,
        files: [
            file({ id: 'f1', mimeType: 'image/png', size: 1000, folderId: 'sub' }),
            file({ id: 'f2', mimeType: 'application/pdf', size: 500, ownerId: 'bob', createdAt: d('2026-01-01T00:00:00Z'), updatedAt: d('2026-01-01T00:00:00Z') }),
            file({ id: 'f3', size: 50, taskId: 'task1' }),
        ],
        folders: [
            { id: 'top', name: 'Projets', color: null, parentId: null },
            { id: 'sub', name: 'Maquettes', color: null, parentId: 'top' },
        ],
        tasks: [{ id: 'task1', tagIds: ['t1'], fileIds: ['f3', 'f1', 'gone'] }],
        memberIds: ['alice', 'bob'],
        quota: null,
    });

    test('familles de types', () => {
        expect(fileFamily('image/webp')).toBe('image');
        expect(fileFamily('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('document');
        expect(fileFamily('application/x-7z-compressed')).toBe('archive');
        expect(fileFamily('application/json')).toBe('text');
        expect(fileFamily('application/octet-stream')).toBe('other');
    });

    test('indicateurs et évolution', () => {
        expect(stats.kpis).toMatchObject({ files: 3, bytes: 1550, added: 2, addedBytes: 1050 });
        expect(stats.kpis.dormant).toEqual({ files: 1, bytes: 500 });
        expect(stats.series[0]!.cumulativeBytes).toBe(500);
        expect(stats.series[stats.series.length - 1]!.cumulativeBytes).toBe(1550);
    });

    test('dossiers de premier niveau, origine, tâches et tags', () => {
        expect(stats.folders[0]).toMatchObject({ id: 'top', name: 'Projets', files: 1, bytes: 1000 });
        expect(stats.folders.find(f => f.id === null)).toMatchObject({ files: 2, bytes: 550 });
        expect(stats.origin.tasks).toEqual({ files: 1, bytes: 50 });
        expect(stats.tasks).toEqual({ filesLinkedToTasks: 2, tasksWithFiles: 1, tasksTotal: 1 });
        expect(stats.tags).toEqual([{ tagId: 't1', files: 2, bytes: 1050 }]);
        expect(stats.members.find(m => m.userId === 'bob')).toMatchObject({ files: 1, bytes: 500, added: 0 });
    });
});

describe('portée organisation', () => {
    const period = resolvePeriod({ from: '2026-11-02T00:00:00Z', to: '2026-11-11T12:00:00Z' }, NOW);

    test('tâches : ventilation par space, titres limités aux tâches lisibles', () => {
        const stats = computeTaskStats({
            period, now: NOW, lists: [], statusEvents: [], memberIds: [], historySince: null, bySpace: true,
            tasks: [
                task({ id: 'mine', spaceId: 's1', dueDate: d('2026-11-03T00:00:00Z') }),
                task({ id: 'secret', spaceId: 's2', dueDate: d('2026-11-01T00:00:00Z') }),
                task({ id: 'home', spaceId: null }),
            ],
            listableTaskIds: new Set(['mine']),
        });
        expect(stats.spaces.map(s => [s.spaceId, s.total, s.overdue])).toEqual([['s1', 1, 1], ['s2', 1, 1], [null, 1, 0]]);
        expect(stats.kpis.overdue).toBe(2);
        expect(stats.overdueTasks.map(t => t.id)).toEqual(['mine']);
    });

    test('portée space : pas de ventilation', () => {
        const stats = computeTaskStats({ period, now: NOW, lists: [], statusEvents: [], memberIds: [], historySince: null, tasks: [task({ id: 'a' })] });
        expect(stats.spaces).toEqual([]);
    });

    test('fichiers : par space, DM comptés en messages, gros fichiers lisibles seulement', () => {
        const base = { mimeType: 'image/png', ownerId: 'alice', folderId: null, messageId: null, dmMessageId: null, taskId: null,
            createdAt: d('2026-11-05T10:00:00Z'), updatedAt: d('2026-11-05T10:00:00Z') };
        const stats = computeFileStats({
            period, now: NOW, folders: [], tasks: [], memberIds: [], quota: null, bySpace: true,
            files: [
                { ...base, id: 'a', name: 'a', size: 300, spaceId: 's1' },
                { ...base, id: 'b', name: 'b', size: 900, spaceId: 's2' },
                { ...base, id: 'dm', name: 'dm', size: 50, spaceId: null, dmMessageId: 'm1' },
            ],
            listableFileIds: new Set(['a']),
        });
        expect(stats.spaces).toEqual([{ spaceId: 's2', files: 1, bytes: 900 }, { spaceId: 's1', files: 1, bytes: 300 }, { spaceId: null, files: 1, bytes: 50 }]);
        expect(stats.origin.messages).toEqual({ files: 1, bytes: 50 });
        expect(stats.largest.map(f => f.id)).toEqual(['a']);
        expect(stats.folders).toEqual([]);
    });
});

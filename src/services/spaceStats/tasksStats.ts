import { bucketKeyFn, bucketKeys, inRange, localPartsReader, percentiles, previousPeriod, type StatsPeriod } from './period.js';
import type { DurationStats, TaskStatsResponse } from './types.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const STUCK_AFTER_DAYS = 14;
const DUE_SOON_DAYS = 7;
const LIST_LIMIT = 8;

export interface TaskRow {
    id: string;
    title: string;
    status: string;
    statusChangedAt: Date;
    createdAt: Date;
    dueDate: Date | null;
    archived: boolean;
    archivedAt: Date | null;
    creatorId: string;
    parentTaskId: string | null;
    todoListId: string | null;
    spaceId: string | null;
    assigneeIds: string[];
    tagIds: string[];
    hasFiles: boolean;
}

export interface StatusEventRow {
    taskId: string;
    fromStatus: string | null;
    toStatus: string | null;
    createdAt: Date;
}

export interface TaskStatsInput {
    period: StatsPeriod;
    now: Date;
    tasks: TaskRow[];
    /** Évènements CREATED / STATUS_CHANGED des tâches de l'espace, dans l'ordre chronologique. */
    statusEvents: StatusEventRow[];
    lists: Array<{ id: string; title: string }>;
    /** Membres à faire figurer même sans activité. */
    memberIds: string[];
    historySince: Date | null;
    /** Ventiler par space (portée organisation). */
    bySpace?: boolean;
    /** Tâches dont le titre peut apparaître dans les listes (null = toutes). */
    listableTaskIds?: Set<string> | null;
}

type Computed = Omit<TaskStatsResponse, 'scope' | 'canSeeMembers' | 'users' | 'tagsMeta' | 'spacesMeta'>;

const isOpen = (t: TaskRow) => !t.archived && t.status !== 'DONE';
/** Instant de complétion : statusChangedAt est le dernier changement, donc le passage à DONE. */
const completedAt = (t: TaskRow): Date | null => (t.status === 'DONE' ? t.statusChangedAt : null);
/** Fin de vie dans le backlog : terminée, ou archivée sans être terminée. */
const closedAt = (t: TaskRow): Date | null => completedAt(t) ?? (t.archived ? (t.archivedAt ?? t.statusChangedAt) : null);

function duration(valuesMs: number[]): DurationStats {
    const { median, p90 } = percentiles(valuesMs.map(v => v / HOUR_MS));
    return { medianHours: median, p90Hours: p90, sample: valuesMs.length };
}

const grid = () => Array.from({ length: 7 }, () => new Array<number>(24).fill(0));

export function computeTaskStats(input: TaskStatsInput): Computed {
    const { period, now, tasks } = input;
    const prev = previousPeriod(period);
    const keyOf = bucketKeyFn(period);
    const keys = bucketKeys(period);
    const keyIndex = new Map(keys.map((k, i) => [k, i]));
    const readLocal = localPartsReader(period.timezone);

    const live = tasks.filter(t => !t.archived);
    const overdue = (t: TaskRow) => isOpen(t) && !!t.dueDate && t.dueDate.getTime() < now.getTime();
    const completedInPeriod = (t: TaskRow) => inRange(completedAt(t), period);

    // ── Indicateurs ─────────────────────────────────────────────────────────
    const completedTasks = tasks.filter(completedInPeriod);
    const leadTimes = completedTasks.map(t => t.statusChangedAt.getTime() - t.createdAt.getTime());

    // Temps de cycle : du premier passage « en cours » à la complétion.
    const startedAt = new Map<string, Date>();
    for (const e of input.statusEvents) {
        if (e.toStatus === 'IN_PROGRESS' && !startedAt.has(e.taskId)) startedAt.set(e.taskId, e.createdAt);
    }
    const cycleTimes: number[] = [];
    for (const t of completedTasks) {
        const start = startedAt.get(t.id);
        if (start && start.getTime() <= t.statusChangedAt.getTime()) cycleTimes.push(t.statusChangedAt.getTime() - start.getTime());
    }

    const taskIds = new Set(tasks.map(t => t.id));
    const reopened = input.statusEvents.filter(e =>
        taskIds.has(e.taskId) && e.fromStatus === 'DONE' && e.toStatus !== 'DONE' && inRange(e.createdAt, period)).length;

    let onTime = 0;
    let late = 0;
    for (const t of completedTasks) {
        if (!t.dueDate) continue;
        if (t.statusChangedAt.getTime() <= t.dueDate.getTime()) onTime++;
        else late++;
    }

    const open = live.filter(isOpen);
    const kpis: Computed['kpis'] = {
        total: live.length,
        todo: live.filter(t => t.status === 'TODO').length,
        inProgress: live.filter(t => t.status === 'IN_PROGRESS').length,
        done: live.filter(t => t.status === 'DONE').length,
        archived: tasks.length - live.length,
        overdue: open.filter(overdue).length,
        dueSoon: open.filter(t => !!t.dueDate && t.dueDate.getTime() >= now.getTime() && t.dueDate.getTime() <= now.getTime() + DUE_SOON_DAYS * DAY_MS).length,
        unassigned: open.filter(t => t.assigneeIds.length === 0).length,
        noDueDate: open.filter(t => !t.dueDate).length,
        created: tasks.filter(t => inRange(t.createdAt, period)).length,
        completed: completedTasks.length,
        reopened,
        previous: {
            created: tasks.filter(t => inRange(t.createdAt, prev)).length,
            completed: tasks.filter(t => inRange(completedAt(t), prev)).length,
        },
        leadTime: duration(leadTimes),
        cycleTime: duration(cycleTimes),
        onTime: { onTime, late, rate: onTime + late > 0 ? onTime / (onTime + late) : null },
        withFiles: live.filter(t => t.hasFiles).length,
        subtasks: {
            total: live.filter(t => t.parentTaskId).length,
            done: live.filter(t => t.parentTaskId && t.status === 'DONE').length,
        },
    };

    // ── Flux par tranche + backlog en fin de tranche ────────────────────────
    // Index de tranche d'une date : -1 avant la période, null après (ignorée).
    const indexOf = (d: Date | null): number | null => {
        if (!d) return null;
        if (d.getTime() < period.from.getTime()) return -1;
        if (d.getTime() > period.to.getTime()) return null;
        return keyIndex.get(keyOf(d)) ?? null;
    };
    const created = new Array<number>(keys.length).fill(0);
    const completed = new Array<number>(keys.length).fill(0);
    const openDelta = new Array<number>(keys.length).fill(0);
    let openBefore = 0;
    for (const t of tasks) {
        const ci = indexOf(t.createdAt);
        if (ci === null) continue;
        if (ci >= 0) created[ci]!++;
        if (ci === -1) openBefore++;
        else openDelta[ci]!++;

        const done = indexOf(completedAt(t));
        if (done !== null && done >= 0) completed[done]!++;
        const closed = indexOf(closedAt(t));
        if (closed === -1) openBefore--;
        else if (closed !== null) openDelta[closed]!--;
    }
    let running = openBefore;
    const flow = keys.map((bucket, i) => {
        running += openDelta[i]!;
        return { bucket, created: created[i]!, completed: completed[i]!, open: running };
    });

    // ── Âge des tâches ouvertes ─────────────────────────────────────────────
    const ageBands: Array<{ label: string; max: number }> = [
        { label: '< 7 j', max: 7 },
        { label: '7 – 30 j', max: 30 },
        { label: '30 – 90 j', max: 90 },
        { label: '> 90 j', max: Infinity },
    ];
    const age = ageBands.map(b => ({ label: b.label, count: 0 }));
    for (const t of open) {
        const days = (now.getTime() - t.createdAt.getTime()) / DAY_MS;
        age[ageBands.findIndex(b => days < b.max)]!.count++;
    }

    // ── Listes de vigilance ─────────────────────────────────────────────────
    const listable = (t: TaskRow) => !input.listableTaskIds || input.listableTaskIds.has(t.id);
    const stuck = live
        .filter(listable)
        .filter(t => t.status === 'IN_PROGRESS' && now.getTime() - t.statusChangedAt.getTime() > STUCK_AFTER_DAYS * DAY_MS)
        .sort((a, b) => a.statusChangedAt.getTime() - b.statusChangedAt.getTime())
        .slice(0, LIST_LIMIT)
        .map(t => ({ id: t.id, title: t.title, spaceId: t.spaceId, since: t.statusChangedAt.toISOString(), assigneeIds: t.assigneeIds }));

    const overdueTasks = open
        .filter(listable)
        .filter(overdue)
        .sort((a, b) => a.dueDate!.getTime() - b.dueDate!.getTime())
        .slice(0, LIST_LIMIT)
        .map(t => ({ id: t.id, title: t.title, spaceId: t.spaceId, dueDate: t.dueDate!.toISOString(), assigneeIds: t.assigneeIds }));

    // ── Par membre ──────────────────────────────────────────────────────────
    const memberIds = new Set(input.memberIds);
    for (const t of tasks) {
        t.assigneeIds.forEach(id => memberIds.add(id));
        if (inRange(t.createdAt, period)) memberIds.add(t.creatorId);
    }
    const members = [...memberIds].map(userId => {
        const mine = tasks.filter(t => t.assigneeIds.includes(userId));
        const mineCompleted = mine.filter(completedInPeriod);
        return {
            userId,
            open: mine.filter(isOpen).length,
            inProgress: mine.filter(t => !t.archived && t.status === 'IN_PROGRESS').length,
            completed: mineCompleted.length,
            overdue: mine.filter(overdue).length,
            created: tasks.filter(t => t.creatorId === userId && inRange(t.createdAt, period)).length,
            leadTimeMedianHours: duration(mineCompleted.map(t => t.statusChangedAt.getTime() - t.createdAt.getTime())).medianHours,
        };
    });

    // ── Par tag ─────────────────────────────────────────────────────────────
    const tagRows = new Map<string | null, Computed['tags'][number]>();
    const tagRow = (tagId: string | null) => {
        let row = tagRows.get(tagId);
        if (!row) tagRows.set(tagId, row = { tagId, total: 0, open: 0, completed: 0, overdue: 0 });
        return row;
    };
    for (const t of tasks) {
        const ids: Array<string | null> = t.tagIds.length > 0 ? t.tagIds : [null];
        for (const id of ids) {
            const row = tagRow(id);
            if (!t.archived) row.total++;
            if (isOpen(t)) row.open++;
            if (completedInPeriod(t)) row.completed++;
            if (overdue(t)) row.overdue++;
        }
    }
    const tags = [...tagRows.values()].sort((a, b) => b.total - a.total);

    // ── Listes de tâches ────────────────────────────────────────────────────
    const lists = input.lists.map(l => {
        const inList = live.filter(t => t.todoListId === l.id);
        return { id: l.id, title: l.title, total: inList.length, done: inList.filter(t => t.status === 'DONE').length };
    });

    // ── Par space (portée organisation) ────────────────────────────────────
    const spaceRows = new Map<string | null, Computed['spaces'][number]>();
    if (input.bySpace) {
        for (const t of tasks) {
            let row = spaceRows.get(t.spaceId);
            if (!row) spaceRows.set(t.spaceId, row = { spaceId: t.spaceId, total: 0, open: 0, completed: 0, overdue: 0 });
            if (!t.archived) row.total++;
            if (isOpen(t)) row.open++;
            if (completedInPeriod(t)) row.completed++;
            if (overdue(t)) row.overdue++;
        }
    }
    const spaces = [...spaceRows.values()].sort((a, b) => b.total - a.total);

    // ── Rythme (jour × heure, heure locale) ─────────────────────────────────
    const heatmap = { created: grid(), completed: grid() };
    for (const t of tasks) {
        if (inRange(t.createdAt, period)) {
            const p = readLocal(t.createdAt);
            heatmap.created[p.weekday - 1]![p.hour]!++;
        }
        const done = completedAt(t);
        if (inRange(done, period)) {
            const p = readLocal(done);
            heatmap.completed[p.weekday - 1]![p.hour]!++;
        }
    }

    return {
        period: { from: period.from.toISOString(), to: period.to.toISOString(), timezone: period.timezone, granularity: period.granularity, buckets: keys },
        historySince: input.historySince ? input.historySince.toISOString() : null,
        kpis,
        flow,
        age,
        stuck,
        overdueTasks,
        members,
        tags,
        lists,
        spaces,
        heatmap,
    };
}

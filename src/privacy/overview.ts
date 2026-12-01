import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { DATA_CATALOG } from './catalog.js';
import type { DataType } from './catalogTypes.js';
import { delegateOf, inChunks, orgColumnOf } from './modelAccess.js';
import { DAY_MS, resolveRetention, type PurgeTask } from './purgeEngine.js';
import { latestStudyTotals } from './sizeStudy.js';

/**
 * Tableau de bord des données (R3, C2 §5 et §6) : agrégats, surveillance des purges, alertes.
 * Aucune donnée de contenu, aucune personne : des effectifs, des octets estimés et des dates de passage.
 */

const CATALOG: readonly DataType[] = DATA_CATALOG;

/** Tâche d'entretien qui n'est pas une purge : mesure de taille nocturne (`privacyMaintenance.ts`). */
export const SIZE_JOB_ID = 'privacy.sizeSnapshot';
export const SIZE_JOB_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface OverviewItem {
    dataTypeId: string;
    label: string;
    theme: string;
    protection: readonly string[];
    purgeStatus: string;
    purgeJob: string | null;
    retention: string;
    /** Durée appliquée (globale), en jours ; `null` pour une durée « vie de X ». */
    effectiveDays: number | null;
    /** Mesure de la nuit (global) : lignes, octets estimés (≈ ±30 %), date de mesure. */
    rows: number | null;
    estimatedBytes: number | null;
    measuredAt: string | null;
    /** Plus ancien élément présent + durée : prochaine suppression par la durée. */
    nextDeletionAt: string | null;
    /** Avec `orgId` : lignes de cette org (comptées en direct) ; `null` si le type n'est pas rattaché à une org. */
    orgRows?: number | null;
    orgEstimatedBytes?: number | null;
    /** Totaux EXACTS de la dernière étude de taille (PC125), s'il y en a une ; `preciseExact` faux = clé composée, estimation. */
    preciseRows?: number;
    preciseBytes?: number;
    preciseExact?: boolean;
}

export interface Overview {
    orgId: string | null;
    measuredAt: string | null;
    totals: { estimatedBytes: number; fileBytes: number };
    /** Dernière étude de taille terminée (totaux exacts globaux), `null` si aucune. */
    study: { id: string; finishedAt: string } | null;
    items: OverviewItem[];
}

const ORG_COUNT_CHUNK = 6;

export async function buildOverview(db: Db, orgId: string | null): Promise<Overview> {
    const latest = await db.privacySizeSnapshot.findFirst({ orderBy: { measuredAt: 'desc' }, select: { measuredAt: true } });
    const snapshots = latest
        ? await db.privacySizeSnapshot.findMany({ where: { measuredAt: latest.measuredAt }, take: 500 })
        : [];
    const byType = new Map(snapshots.map((snapshot) => [snapshot.dataTypeId, snapshot]));

    const study = await latestStudyTotals(db);
    const base = await inChunks(CATALOG, ORG_COUNT_CHUNK, async (entry): Promise<OverviewItem> => {
        const snapshot = byType.get(entry.id);
        const plan = entry.retention.days === undefined ? null : await resolveRetention(db, entry.id);
        const days = plan?.globalDays ?? null;
        const item: OverviewItem = {
            dataTypeId: entry.id,
            label: entry.label,
            theme: entry.theme,
            protection: entry.protection,
            purgeStatus: entry.purgeStatus,
            purgeJob: entry.purgeJob ?? null,
            retention: entry.retention.summary,
            effectiveDays: days,
            rows: snapshot?.rows ?? null,
            estimatedBytes: snapshot ? Number(snapshot.estimatedBytes) : null,
            measuredAt: snapshot?.measuredAt.toISOString() ?? null,
            nextDeletionAt: snapshot?.oldestAt && days !== null ? new Date(snapshot.oldestAt.getTime() + days * DAY_MS).toISOString() : null,
        };
        const precise = study?.results[entry.id];
        if (precise) {
            item.preciseRows = precise.rows;
            item.preciseBytes = precise.bytes;
            item.preciseExact = precise.exact;
        }
        if (orgId !== null) {
            const columns = entry.models.map((model) => ({ model, column: orgColumnOf(model) }));
            if (columns.length === 0 || columns.some((entryColumn) => entryColumn.column === null)) {
                item.orgRows = null;
                item.orgEstimatedBytes = null;
            } else {
                let rows = 0;
                for (const { model, column } of columns) {
                    const delegate = delegateOf(db, model);
                    if (delegate && column) rows += await delegate.count({ where: { [column]: orgId } });
                }
                item.orgRows = rows;
                item.orgEstimatedBytes = snapshot ? rows * snapshot.avgRowBytes : null;
            }
        }
        return item;
    });

    const files = await db.storedFile.aggregate({ _sum: { size: true }, ...(orgId !== null ? { where: { orgId } } : {}) });
    const totals = {
        estimatedBytes: base.reduce((sum, item) => sum + (orgId === null ? (item.estimatedBytes ?? 0) : (item.orgEstimatedBytes ?? 0)), 0),
        fileBytes: Number(files._sum.size ?? 0n),
    };
    return { orgId, measuredAt: latest?.measuredAt.toISOString() ?? null, totals, study: study ? { id: study.id, finishedAt: study.finishedAt } : null, items: base };
}

// ───────────────────────── Surveillance des purges ─────────────────────────

export interface JobStatus {
    jobId: string;
    dataTypeId: string | null;
    intervalMs: number;
    lastStartedAt: string | null;
    lastSuccessAt: string | null;
    lastDeleted: number;
    lastErrorCode: string | null;
    consecutiveFailures: number;
    backlog: number;
    running: boolean;
}

export async function listJobs(db: Db, tasks: readonly PurgeTask[], now: Date): Promise<JobStatus[]> {
    const known = [
        ...tasks.map((task) => ({ jobId: task.id, dataTypeId: task.dataTypeId as string | null, intervalMs: task.intervalMs })),
        { jobId: SIZE_JOB_ID, dataTypeId: null, intervalMs: SIZE_JOB_INTERVAL_MS },
    ];
    const rows = await db.privacyJobRun.findMany({ where: { jobId: { in: known.map((job) => job.jobId) } }, take: known.length });
    const byId = new Map(rows.map((row) => [row.jobId, row]));
    return known.map((job) => {
        const row = byId.get(job.jobId);
        return {
            jobId: job.jobId,
            dataTypeId: job.dataTypeId,
            intervalMs: job.intervalMs,
            lastStartedAt: row?.lastStartedAt?.toISOString() ?? null,
            lastSuccessAt: row?.lastSuccessAt?.toISOString() ?? null,
            lastDeleted: row?.lastDeleted ?? 0,
            lastErrorCode: row?.lastErrorCode ?? null,
            consecutiveFailures: row?.consecutiveFailures ?? 0,
            backlog: row?.backlog ?? 0,
            running: Boolean(row?.leaseUntil && row.leaseUntil.getTime() >= now.getTime()),
        };
    });
}

// ───────────────────────── Alertes ─────────────────────────

export type AlertCode = 'no_success' | 'consecutive_failures' | 'backlog_growing' | 'request_late' | 'request_due_2d' | 'request_due_7d';

export interface Alert {
    level: 'red' | 'orange';
    code: AlertCode;
    jobId?: string;
    /** Numéro affiché de la demande (« R-12 »), jamais la personne. */
    request?: string;
    dueAt?: string;
}

export const FAILURES_ALERT = 3;
export const NO_SUCCESS_INTERVALS = 3;

export async function jobAlerts(db: Db, tasks: readonly PurgeTask[], now: Date): Promise<Alert[]> {
    const rows = await db.privacyJobRun.findMany({ take: 200 });
    const intervals = new Map<string, number>([...tasks.map((task) => [task.id, task.intervalMs] as const), [SIZE_JOB_ID, SIZE_JOB_INTERVAL_MS]]);
    const alerts: Alert[] = [];
    for (const row of rows) {
        const interval = intervals.get(row.jobId);
        if (interval === undefined) continue;
        // « Aucun succès depuis 3 intervalles » : seulement une tâche déjà tentée (sinon elle n'a jamais dû passer).
        const reference = row.lastSuccessAt ?? row.lastStartedAt;
        if (reference && now.getTime() - reference.getTime() > NO_SUCCESS_INTERVALS * interval) alerts.push({ level: 'red', code: 'no_success', jobId: row.jobId });
        if (row.consecutiveFailures >= FAILURES_ALERT) alerts.push({ level: 'red', code: 'consecutive_failures', jobId: row.jobId });
        if (row.backlogDayAgo !== null && row.backlog > row.backlogDayAgo) alerts.push({ level: 'orange', code: 'backlog_growing', jobId: row.jobId });
    }
    return alerts;
}

export const OPEN_STATUSES = ['RECEIVED', 'IDENTITY_PENDING', 'IN_PROGRESS', 'BLOCKED'] as const;
const REQUEST_ALERT_PAGE = 200;

/** Demandes ouvertes en retard ou à échéance dans 7 jours (J-7, J-2, retard : C2 §10). */
export async function requestAlerts(db: Db, now: Date): Promise<Alert[]> {
    const horizon = new Date(now.getTime() + 7 * DAY_MS);
    const rows = await db.privacyRequest.findMany({
        where: {
            status: { in: [...OPEN_STATUSES] },
            OR: [{ extendedDueAt: null, dueAt: { lt: horizon } }, { extendedDueAt: { lt: horizon } }],
        },
        orderBy: { dueAt: 'asc' },
        take: REQUEST_ALERT_PAGE,
    });
    return rows.map((row): Alert => {
        const due = row.extendedDueAt ?? row.dueAt;
        const left = due.getTime() - now.getTime();
        const code: AlertCode = left < 0 ? 'request_late' : left <= 2 * DAY_MS ? 'request_due_2d' : 'request_due_7d';
        return { level: code === 'request_due_7d' ? 'orange' : 'red', code, request: `R-${row.number}`, dueAt: due.toISOString() };
    });
}

export async function allAlerts(db: Db, tasks: readonly PurgeTask[], now: Date): Promise<Alert[]> {
    return [...(await jobAlerts(db, tasks, now)), ...(await requestAlerts(db, now))];
}

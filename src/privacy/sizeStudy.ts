import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { logAdminAction } from './adminLog.js';
import { DATA_CATALOG } from './catalog.js';
import type { DataType, ModelName } from './catalogTypes.js';
import { delegateOf, fieldsOf, scalarFieldsOf, type Row } from './modelAccess.js';
import { acquireLease, errorCodeOf } from './purgeEngine.js';
import { theoreticalRowBytes } from './sizeSnapshots.js';

/**
 * Étude de taille PRÉCISE (PC125) : un référent la lance, elle compte exactement les octets de toutes
 * les données, en tâche de fond.
 *
 * - Parcours PAR CURSEUR sur l'identifiant (jamais d'OFFSET), pages de 500, `select` limité aux colonnes
 *   mesurées, sur le client SANS extension de chiffrement : on mesure le chiffré tel que stocké, on ne
 *   déchiffre rien. Une pause entre deux pages limite la charge.
 * - Rien n'est conservé ni journalisé hors des TOTAUX par type (lignes, octets) : jamais une valeur,
 *   jamais un identifiant de ligne. Les erreurs ne gardent qu'un code machine.
 * - UNE SEULE étude à la fois (bail `PrivacyJobRun('privacy.sizeStudy')`, prolongé à chaque page ;
 *   une étude dont le cœur ne bat plus depuis 2 minutes est déclarée en échec).
 * - ANNULABLE (`cancelRequested`, lu entre deux pages). Progression lisible (`studyProgress`).
 * - Journalisée dans `PrivacyAdminLog` (démarrage, annulation, fin).
 * - Un modèle sans identifiant simple (clé composée) n'a pas de curseur possible : son total reste
 *   une estimation (`exact: false`).
 */

export const STUDY_JOB_ID = 'privacy.sizeStudy';
export const STUDY_PAGE_SIZE = 500;
export const STUDY_PAUSE_MS = 25;
export const STUDY_LEASE_MS = 2 * 60_000;

export type StudyErrorCode = 'already_running' | 'not_running';

export class StudyRefused extends Error {
    constructor(readonly code: StudyErrorCode) {
        super(code);
        this.name = 'StudyRefused';
    }
}

/** Ce que l'étude lit : pages par curseur, comptage pour les modèles sans curseur. */
export interface StudySource {
    page(model: ModelName, idField: string, after: string | number | null, take: number, columns: readonly string[]): Promise<Row[]>;
    count(model: ModelName): Promise<number>;
}

export function studySource(client: object): StudySource {
    const need = (model: ModelName) => {
        const delegate = delegateOf(client, model);
        if (!delegate) throw new Error(`study: modèle inconnu ${model}`);
        return delegate;
    };
    return {
        page: (model, idField, after, take, columns) => need(model).findMany({
            take,
            orderBy: { [idField]: 'asc' },
            select: Object.fromEntries(columns.map((column) => [column, true])),
            ...(after === null ? {} : { cursor: { [idField]: after }, skip: 1 }),
        }),
        count: (model) => need(model).count(),
    };
}

/** Octets d'une valeur de colonne telle que stockée. */
export function valueBytes(value: unknown): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'string') return Buffer.byteLength(value);
    if (typeof value === 'number' || typeof value === 'bigint' || value instanceof Date) return 8;
    if (typeof value === 'boolean') return 1;
    if (value instanceof Uint8Array) return value.byteLength;
    return Buffer.byteLength(JSON.stringify(value, (_key, inner: unknown) => (typeof inner === 'bigint' ? inner.toString() : inner)) ?? '');
}

export const rowBytes = (row: Row): number => Object.values(row).reduce<number>((sum, value) => sum + valueBytes(value), 0);

export interface StudyDeps {
    db: Db;
    source: StudySource;
    now(): Date;
    /** Identifiant aléatoire de l'instance (bail). */
    holder: string;
    pause?(ms: number): Promise<void>;
    pageSize?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Types mesurés : en base, avec au moins une table. */
const studyEntries = (): DataType[] => (DATA_CATALOG as readonly DataType[]).filter((entry) => entry.theme !== 'outside' && entry.models.length > 0);

/** Déclare en échec une étude dont le cœur ne bat plus (instance arrêtée en cours de route). */
async function failStale(db: Db, now: Date): Promise<void> {
    await db.privacySizeStudy.updateMany({
        where: { status: 'RUNNING', heartbeatAt: { lt: new Date(now.getTime() - STUDY_LEASE_MS) } },
        data: { status: 'FAILED', finishedAt: now, errorCode: 'stale' },
    });
}

export async function startStudy(deps: StudyDeps, actorId: string): Promise<{ id: string }> {
    const { db } = deps;
    const now = deps.now();
    await failStale(db, now);
    if ((await db.privacySizeStudy.count({ where: { status: 'RUNNING' } })) > 0) throw new StudyRefused('already_running');
    if (!(await acquireLease(db, STUDY_JOB_ID, deps.holder, now, STUDY_LEASE_MS))) throw new StudyRefused('already_running');
    const row = await db.privacySizeStudy.create({ data: { startedById: actorId, startedAt: now, heartbeatAt: now, typesTotal: studyEntries().length } });
    await logAdminAction(db, { actorId, action: 'study.start' }, now);
    return { id: row.id };
}

export async function cancelStudy(deps: Pick<StudyDeps, 'db' | 'now'>, actorId: string): Promise<void> {
    const { db } = deps;
    const canceled = await db.privacySizeStudy.updateMany({ where: { status: 'RUNNING' }, data: { cancelRequested: true } });
    if (canceled.count === 0) throw new StudyRefused('not_running');
    await logAdminAction(db, { actorId, action: 'study.cancel' }, deps.now());
}

interface TypeTotal {
    rows: number;
    bytes: number;
    exact: boolean;
}

/** Mesure d'un modèle : (lignes, octets, exact). */
async function measureModel(deps: StudyDeps, model: ModelName, beat: (rows: number, bytes: number) => Promise<boolean>): Promise<TypeTotal | 'stopped'> {
    const idFields = fieldsOf(model).filter((field) => field.isId);
    const idField = idFields.length === 1 && idFields[0]!.kind === 'scalar' ? idFields[0]! : null;
    if (!idField) {
        const rows = await deps.source.count(model);
        return { rows, bytes: rows * theoreticalRowBytes(model), exact: false };
    }
    const columns = scalarFieldsOf(model).map((field) => field.name);
    const size = deps.pageSize ?? STUDY_PAGE_SIZE;
    let after: string | number | null = null;
    let rows = 0;
    let bytes = 0;
    for (;;) {
        const page = await deps.source.page(model, idField.name, after, size, columns);
        let pageBytes = 0;
        for (const row of page) pageBytes += rowBytes(row);
        rows += page.length;
        bytes += pageBytes;
        if (!(await beat(page.length, pageBytes))) return 'stopped';
        if (page.length < size) return { rows, bytes, exact: true };
        const last = page[page.length - 1]![idField.name];
        if (typeof last !== 'string' && typeof last !== 'number') return { rows, bytes, exact: false };
        after = last;
        await (deps.pause ?? sleep)(STUDY_PAUSE_MS);
    }
}

/** Exécute l'étude `studyId` (créée par `startStudy`). Ne lève jamais : un échec devient `FAILED` avec un code machine. */
export async function runStudy(deps: StudyDeps, studyId: string): Promise<void> {
    const { db } = deps;
    const study = await db.privacySizeStudy.findUnique({ where: { id: studyId } });
    if (!study || study.status !== 'RUNNING') return;
    const results: Record<string, TypeTotal> = {};
    let totalRows = 0n;
    let totalBytes = 0n;
    let outcome: 'DONE' | 'CANCELED' | 'FAILED' = 'DONE';
    let errorCode: string | null = null;
    try {
        const entries = studyEntries();
        for (const [index, entry] of entries.entries()) {
            await db.privacySizeStudy.updateMany({ where: { id: studyId }, data: { currentType: entry.id, typesDone: index } });
            const total: TypeTotal = { rows: 0, bytes: 0, exact: true };
            for (const model of entry.models) {
                const measured = await measureModel(deps, model, async (rows, bytes) => {
                    totalRows += BigInt(rows);
                    totalBytes += BigInt(bytes);
                    const now = deps.now();
                    // Le bail suit l'étude : s'il est perdu, une autre instance a pris la main, on s'arrête.
                    const renewed = await db.privacyJobRun.updateMany({ where: { jobId: STUDY_JOB_ID, leaseHolder: deps.holder }, data: { leaseUntil: new Date(now.getTime() + STUDY_LEASE_MS) } });
                    if (renewed.count !== 1) {
                        errorCode = 'lease_lost';
                        return false;
                    }
                    await db.privacySizeStudy.updateMany({ where: { id: studyId }, data: { heartbeatAt: now, rowsMeasured: totalRows, bytesMeasured: totalBytes } });
                    const state = await db.privacySizeStudy.findUnique({ where: { id: studyId }, select: { cancelRequested: true } });
                    return !state?.cancelRequested;
                });
                if (measured === 'stopped') {
                    outcome = errorCode ? 'FAILED' : 'CANCELED';
                    break;
                }
                total.rows += measured.rows;
                total.bytes += measured.bytes;
                total.exact = total.exact && measured.exact;
            }
            if (outcome !== 'DONE') break;
            results[entry.id] = total;
        }
    } catch (error) {
        outcome = 'FAILED';
        errorCode = errorCodeOf(error);
    }
    const now = deps.now();
    await db.privacySizeStudy.updateMany({
        where: { id: studyId },
        data: { status: outcome, finishedAt: now, currentType: null, typesDone: Object.keys(results).length, rowsMeasured: totalRows, bytesMeasured: totalBytes, results, errorCode },
    });
    await db.privacyJobRun.updateMany({ where: { jobId: STUDY_JOB_ID, leaseHolder: deps.holder }, data: { leaseUntil: null, leaseHolder: null } });
    await logAdminAction(db, { actorId: study.startedById, action: 'study.finish', count: Number(totalRows) }, now);
}

export interface StudyView {
    id: string;
    status: 'RUNNING' | 'DONE' | 'CANCELED' | 'FAILED';
    startedAt: string;
    finishedAt: string | null;
    cancelRequested: boolean;
    currentType: string | null;
    typesDone: number;
    typesTotal: number;
    rowsMeasured: number;
    bytesMeasured: number;
    errorCode: string | null;
    results: Record<string, TypeTotal> | null;
}

const isTotals = (value: unknown): value is Record<string, TypeTotal> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function studyView(row: {
    id: string; status: StudyView['status']; startedAt: Date; finishedAt: Date | null; cancelRequested: boolean; currentType: string | null;
    typesDone: number; typesTotal: number; rowsMeasured: bigint; bytesMeasured: bigint; errorCode: string | null; results: unknown;
}): StudyView {
    return {
        id: row.id, status: row.status, startedAt: row.startedAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
        cancelRequested: row.cancelRequested, currentType: row.currentType, typesDone: row.typesDone, typesTotal: row.typesTotal,
        rowsMeasured: Number(row.rowsMeasured), bytesMeasured: Number(row.bytesMeasured), errorCode: row.errorCode,
        results: isTotals(row.results) ? row.results : null,
    };
}

/** Dernière étude (en cours ou terminée), progression lisible. */
export async function studyProgress(db: Db, now: Date): Promise<StudyView | null> {
    await failStale(db, now);
    const row = await db.privacySizeStudy.findFirst({ orderBy: { startedAt: 'desc' } });
    return row ? studyView(row) : null;
}

/** Totaux exacts de la dernière étude terminée (affichés à côté de l'estimation). */
export async function latestStudyTotals(db: Db): Promise<{ id: string; finishedAt: string; results: Record<string, TypeTotal> } | null> {
    const row = await db.privacySizeStudy.findFirst({ where: { status: 'DONE' }, orderBy: { startedAt: 'desc' } });
    if (!row || !row.finishedAt || !isTotals(row.results)) return null;
    return { id: row.id, finishedAt: row.finishedAt.toISOString(), results: row.results };
}

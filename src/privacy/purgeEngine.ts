import { randomUUID } from 'crypto';
import type { Db } from '../services/aiRuntime/conversationDeps.js';
import { defaultConversationDeps, type ConversationDeps } from '../services/aiRuntime/conversationDeps.js';
import { makeCtx, type ServiceCtx } from '../services/aiRuntime/conversationResult.js';
import { DATA_CATALOG } from './catalog.js';
import type { DataType } from './catalogTypes.js';

/**
 * Moteur de purge RGPD (conception C2 §5, lot R1).
 *
 * - Une TÂCHE par `purgeJob` du catalogue (`purgeTasks.ts`) : elle supprime ce qui est échu, par lots bornés.
 * - Un BAIL par tâche (`PrivacyJobRun.leaseUntil`, pris par `updateMany` conditionné, jamais de SQL brut) :
 *   deux instances de l'API ne purgent pas la même chose en même temps.
 * - Chaque passage est tracé dans `PrivacyJobRun` : compteurs et code machine seulement, jamais de donnée
 *   personnelle ni de texte libre.
 * - Durées : lues dans le catalogue, réglables par org seulement si `orgOverridable` et dans les bornes
 *   (`resolveRetention`). Une durée décidée (PC22, PC29, PC48, PC68…) n'est jamais réglable.
 * - Orgs de 1 000 membres au moins : jamais de requête non bornée (`purgeBatches`).
 */

/** Taille d'un lot, nombre de lots par clause et par passage, durée maximale d'un passage. */
export const PURGE_BATCH_SIZE = 1_000;
export const PURGE_MAX_BATCHES = 5;
export const PURGE_MAX_RUN_MS = 60_000;
/** Un bail dure plus longtemps qu'un passage : s'il n'est pas relâché (plantage), il expire seul. */
export const PURGE_LEASE_MS = PURGE_MAX_RUN_MS + 60_000;
/** Cadence du moteur ; une tâche en arriéré repasse à chaque tick, les autres à leur intervalle. */
export const PURGE_TICK_MS = 5 * 60_000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export interface PurgeCtx {
    svc: ServiceCtx;
    db: Db;
    now: Date;
    batchSize: number;
    maxBatches: number;
    /** Horloge monotone injectable (tests de la borne de temps). */
    clock: () => number;
    deadlineAt: number;
    /**
     * Appelée avant CHAQUE lot (aussi par les purges enveloppées, via leur option `gate`) : faux dès que
     * l'échéance est dépassée ou que le bail est perdu. Le moteur y prolonge aussi son bail.
     */
    gate: () => Promise<boolean>;
    /** Aperçu (R3) : rien n'est supprimé, les tâches ne font que COMPTER ce qui est échu (`backlog`). */
    dryRun?: boolean;
    /** Purge manuelle (R3) : nombre restant de suppressions permises, partagé par toutes les clauses de la tâche. */
    budget?: { remaining: number };
}

/** Durée (0 pour un type sans durée en jours) et périmètre d'un passage. `orgIds` / `excludeOrgIds` ne sont donnés qu'aux tâches `orgScoped`. */
export interface PurgeRun {
    days: number;
    orgIds?: readonly string[];
    excludeOrgIds?: readonly string[];
}

export interface PurgeResult {
    deleted: number;
    /** Éléments échus restant après le passage (0 si tout est traité). */
    backlog: number;
}

export interface PurgeTask {
    /** `purgeJob` du catalogue. */
    id: string;
    /** Entrée du catalogue dont la tâche applique la durée. */
    dataTypeId: string;
    intervalMs: number;
    /** Tâche réglable par org : elle accepte `orgIds` / `excludeOrgIds`. */
    orgScoped?: boolean;
    run(ctx: PurgeCtx, run: PurgeRun): Promise<PurgeResult>;
}

export const NO_RESULT: PurgeResult = { deleted: 0, backlog: 0 };
export const addResults = (a: PurgeResult, b: PurgeResult): PurgeResult => ({ deleted: a.deleted + b.deleted, backlog: a.backlog + b.backlog });

/** Une clause de purge : lire des identifiants échus, les supprimer, compter ce qui reste. */
export interface PurgeStep {
    ids(take: number): Promise<string[]>;
    remove(ids: string[]): Promise<number>;
    remaining(): Promise<number>;
}

/**
 * Boucle bornée : au plus `maxBatches` lots de `batchSize`, et jamais au-delà de l'échéance. S'arrête
 * dès qu'un lot n'est pas plein. Le reste échu est compté (`remaining`) seulement si une borne a coupé.
 */
export async function purgeBatches(ctx: PurgeCtx, step: PurgeStep): Promise<PurgeResult> {
    let deleted = 0;
    if (ctx.dryRun) return { deleted: 0, backlog: await step.remaining() };
    for (let i = 0; i < ctx.maxBatches; i++) {
        if (!(await ctx.gate())) return { deleted, backlog: await step.remaining() };
        // Purge manuelle : jamais plus que le nombre annoncé par l'aperçu, toutes clauses confondues.
        const take = Math.min(ctx.batchSize, ctx.budget?.remaining ?? ctx.batchSize);
        if (take <= 0) return { deleted, backlog: await step.remaining() };
        const ids = await step.ids(take);
        if (!ids.length) return { deleted, backlog: 0 };
        const removed = await step.remove(ids);
        deleted += removed;
        if (ctx.budget) ctx.budget.remaining -= removed;
        if (ids.length < take) return { deleted, backlog: 0 };
    }
    return { deleted, backlog: await step.remaining() };
}

// ───────────────────────── Durées ─────────────────────────

const ENTRIES: ReadonlyMap<string, DataType> = new Map((DATA_CATALOG as readonly DataType[]).map((entry) => [entry.id, entry]));

export function catalogEntry(dataTypeId: string): DataType {
    const entry = ENTRIES.get(dataTypeId);
    if (!entry) throw new Error(`privacy: type inconnu « ${dataTypeId} »`);
    return entry;
}

/** Durée du catalogue, en jours (jamais une valeur écrite dans le code d'une tâche). */
export function catalogDays(dataTypeId: string): number {
    const days = catalogEntry(dataTypeId).retention.days;
    if (days === undefined) throw new Error(`privacy: « ${dataTypeId} » n'a pas de durée en jours`);
    return days;
}

/** Durée d'une variante du catalogue (« non lue », « en échec »…), repérée par un extrait de `when`. */
export function catalogVariantDays(dataTypeId: string, whenIncludes: string): number {
    const variant = catalogEntry(dataTypeId).retention.variants?.find((candidate) => candidate.when.includes(whenIncludes));
    if (!variant) throw new Error(`privacy: « ${dataTypeId} » n'a pas de variante « ${whenIncludes} »`);
    return variant.days;
}

export const cutoffOf = (now: Date, days: number): Date => new Date(now.getTime() - days * DAY_MS);

export interface RetentionPlan {
    /** Durée pour toutes les orgs sans réglage propre. */
    globalDays: number;
    /** Orgs qui ont un réglage propre, par durée. */
    perOrg: ReadonlyMap<string, number>;
}

function clampDays(entry: DataType, days: number): number {
    const { minDays, maxDays } = entry.retention;
    let out = days;
    if (minDays !== undefined) out = Math.max(out, minDays);
    if (maxDays !== undefined) out = Math.min(out, maxDays);
    return out;
}

const OVERRIDE_PAGE = 1_000;

/**
 * `clamp( override(org) ?? override(global) ?? catalogue.days , minDays , maxDays )` (C2 §5).
 * Sans effet (durée du catalogue) tant que le type n'est pas `orgOverridable` ou porte une décision.
 * Lit TOUS les réglages par pages : une org qui garde plus longtemps ne doit jamais retomber sur la
 * durée globale. Une erreur de lecture fait échouer la passe (rien n'est supprimé).
 */
export async function resolveRetention(db: Db, dataTypeId: string): Promise<RetentionPlan> {
    const entry = catalogEntry(dataTypeId);
    // Un type « vie de X » n'a pas de durée en jours : ses tâches lisent leurs variantes (`catalogVariantDays`).
    const base = entry.retention.days ?? 0;
    const { orgOverridable, decision } = entry.retention;
    if (!orgOverridable || decision !== undefined) return { globalDays: base, perOrg: new Map() };

    let globalDays = base;
    // `@@unique([dataTypeId, orgId])` n'empêche pas deux lignes `orgId = null` (NULL est distinct en SQL) :
    // « un seul réglage global par type » est contrôlé ici. S'il y en a plusieurs, la plus longue l'emporte (on garde).
    let globalSeen = false;
    const perOrg = new Map<string, number>();
    let cursor: string | undefined;
    for (;;) {
        const rows = await db.privacyRetentionOverride.findMany({
            where: { dataTypeId },
            orderBy: { id: 'asc' },
            take: OVERRIDE_PAGE,
            ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
            select: { id: true, orgId: true, days: true },
        });
        for (const row of rows) {
            if (!Number.isInteger(row.days)) continue;
            if (row.orgId === null) {
                const days = clampDays(entry, row.days);
                globalDays = globalSeen ? Math.max(globalDays, days) : days;
                globalSeen = true;
            }
            else perOrg.set(row.orgId, clampDays(entry, row.days));
        }
        if (rows.length < OVERRIDE_PAGE) break;
        cursor = rows[rows.length - 1].id;
    }
    // Un réglage global n'écrase pas la durée d'une org qui a le sien ; le global lui-même est clampé.
    return { globalDays: clampDays(entry, globalDays), perOrg };
}

const EXCLUDE_CHUNK = 500;

/** `orgId` hors de la liste, en tranches (`AND` de `notIn`) pour ne jamais dépasser la taille d'un paramètre. */
export function orgNotIn(orgIds: readonly string[] | undefined): { AND?: Array<{ orgId: { notIn: string[] } }> } {
    if (!orgIds?.length) return {};
    const chunks: string[][] = [];
    for (let i = 0; i < orgIds.length; i += EXCLUDE_CHUNK) chunks.push(orgIds.slice(i, i + EXCLUDE_CHUNK));
    return { AND: chunks.map((notIn) => ({ orgId: { notIn } })) };
}

/** `orgId` dans la liste, en tranches (`OR` de `in`) pour ne jamais dépasser la limite de paramètres d'une requête. */
export function orgIn(orgIds: readonly string[] | undefined): { OR?: Array<{ orgId: { in: string[] } }> } {
    if (!orgIds) return {};
    const chunks: string[][] = [];
    for (let i = 0; i < orgIds.length; i += EXCLUDE_CHUNK) chunks.push(orgIds.slice(i, i + EXCLUDE_CHUNK));
    return { OR: (chunks.length ? chunks : [[]]).map((chunk) => ({ orgId: { in: chunk } })) };
}

/** Passages d'une tâche : un par org réglée (durée propre), puis le reste (durée globale). */
export async function planRuns(db: Db, task: PurgeTask): Promise<PurgeRun[]> {
    const plan = await resolveRetention(db, task.dataTypeId);
    // Périmètre (C2 §5) : un réglage par org ne vaut que pour une tâche `orgScoped` ; sinon la durée globale seule s'applique.
    if (!task.orgScoped || plan.perOrg.size === 0) return [{ days: plan.globalDays }];
    const byDays = new Map<number, string[]>();
    for (const [orgId, days] of plan.perOrg) byDays.set(days, [...(byDays.get(days) ?? []), orgId]);
    // Ordre déterministe (durée croissante, identifiants triés) : mêmes passages d'une instance à l'autre.
    const runs: PurgeRun[] = [...byDays].sort(([a], [b]) => a - b).map(([days, orgIds]) => ({ days, orgIds: orgIds.sort() }));
    runs.push({ days: plan.globalDays, excludeOrgIds: [...plan.perOrg.keys()].sort() });
    return runs;
}

// ───────────────────────── Bail et trace ─────────────────────────

/** Code machine d'une erreur : jamais son message (il pourrait contenir une donnée). */
export function errorCodeOf(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(code)) return code;
        const name = (error as { name?: unknown }).name;
        if (typeof name === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(name)) return name;
    }
    return 'error';
}

/** Un doublon à la création du suivi (P2002) : une autre instance vient de le créer et tient le bail. */
function isUniqueViolation(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/** Réserve le bail de `jobId`. Vrai si CETTE instance le tient. */
export async function acquireLease(db: Db, jobId: string, holder: string, now: Date, leaseMs = PURGE_LEASE_MS): Promise<boolean> {
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const taken = await db.privacyJobRun.updateMany({
        where: { jobId, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        data: { leaseUntil, leaseHolder: holder, lastStartedAt: now },
    });
    if (taken.count === 1) return true;
    try {
        await db.privacyJobRun.create({ data: { jobId, leaseUntil, leaseHolder: holder, lastStartedAt: now } });
        return true;
    } catch (error) {
        if (isUniqueViolation(error)) return false;
        throw error;
    }
}

export type PurgeOutcome =
    | { status: 'ran'; deleted: number; backlog: number }
    | { status: 'busy' }
    | { status: 'failed'; code: string };

export interface PurgeEngineOptions {
    batchSize?: number;
    maxBatches?: number;
    maxRunMs?: number;
    clock?: () => number;
    holder?: string;
    /** Aperçu : compte sans supprimer (la barrière refuse tout lot, les tâches enveloppées ne suppriment rien). */
    dryRun?: boolean;
    /** Plafond de suppressions d'une purge manuelle (R3). */
    budget?: number;
}

/** Identifiant aléatoire de cette instance de l'API (aucun lien avec une personne). */
const INSTANCE_ID = randomUUID();

export function makePurgeCtx(svc: ServiceCtx, options: PurgeEngineOptions = {}): PurgeCtx {
    const clock = options.clock ?? Date.now;
    const deadlineAt = clock() + (options.maxRunMs ?? PURGE_MAX_RUN_MS);
    return {
        svc,
        db: svc.db,
        now: svc.now,
        batchSize: options.batchSize ?? PURGE_BATCH_SIZE,
        maxBatches: options.maxBatches ?? PURGE_MAX_BATCHES,
        clock,
        deadlineAt,
        gate: async () => !options.dryRun && clock() < deadlineAt,
        ...(options.dryRun ? { dryRun: true } : {}),
        ...(options.budget !== undefined ? { budget: { remaining: options.budget } } : {}),
    };
}

/** Un passage de `task` : bail, passages par durée, trace. Ne lève jamais. */
export async function runPurgeTask(task: PurgeTask, svc: ServiceCtx, options: PurgeEngineOptions = {}): Promise<PurgeOutcome> {
    const holder = options.holder ?? INSTANCE_ID;
    const ctx = makePurgeCtx(svc, options);
    try {
        if (!(await acquireLease(ctx.db, task.id, holder, ctx.now))) return { status: 'busy' };
    } catch (error) {
        return { status: 'failed', code: errorCodeOf(error) };
    }
    let leaseLost = false;
    const startedAt = ctx.clock();
    const hasTime = ctx.gate;
    // Entre deux lots : échéance, puis prolongation du bail (`updateMany` sur le porteur) ; perdu = on s'arrête.
    ctx.gate = async () => {
        if (leaseLost) return false;
        if (!(await hasTime())) return false;
        const renewed = await ctx.db.privacyJobRun.updateMany({
            where: { jobId: task.id, leaseHolder: holder },
            data: { leaseUntil: new Date(ctx.now.getTime() + (ctx.clock() - startedAt) + PURGE_LEASE_MS) },
        });
        if (renewed.count !== 1) leaseLost = true;
        return !leaseLost;
    };
    try {
        let total = NO_RESULT;
        for (const run of await planRuns(ctx.db, task)) {
            total = addResults(total, await task.run(ctx, run));
            if (leaseLost) return { status: 'busy' };
        }
        // Relâche le bail seulement s'il est encore à nous (sinon une autre instance l'a repris).
        await ctx.db.privacyJobRun.updateMany({
            where: { jobId: task.id, leaseHolder: holder },
            data: {
                leaseUntil: null, leaseHolder: null, lastSuccessAt: ctx.now, lastDeleted: total.deleted,
                lastErrorCode: null, consecutiveFailures: 0, backlog: total.backlog,
            },
        });
        return { status: 'ran', ...total };
    } catch (error) {
        const code = errorCodeOf(error);
        try {
            await ctx.db.privacyJobRun.updateMany({
                where: { jobId: task.id, leaseHolder: holder },
                data: { leaseUntil: null, leaseHolder: null, lastErrorCode: code, consecutiveFailures: { increment: 1 } },
            });
        } catch {
            // Le bail expirera seul.
        }
        return { status: 'failed', code };
    }
}

/** Vrai si la tâche doit repasser : jamais passée, intervalle écoulé, ou arriéré à résorber. */
export async function isDue(db: Db, task: PurgeTask, now: Date): Promise<boolean> {
    const run = await db.privacyJobRun.findUnique({ where: { jobId: task.id }, select: { lastStartedAt: true, backlog: true, leaseUntil: true } });
    if (!run) return true;
    if (run.leaseUntil && run.leaseUntil.getTime() >= now.getTime()) return false;
    if (run.backlog > 0) return true;
    return !run.lastStartedAt || now.getTime() - run.lastStartedAt.getTime() >= task.intervalMs;
}

/** Un tick : les tâches échues, l'une après l'autre. */
export async function runDuePurges(tasks: readonly PurgeTask[], deps: ConversationDeps = defaultConversationDeps, options: PurgeEngineOptions = {}): Promise<Record<string, PurgeOutcome>> {
    const outcomes: Record<string, PurgeOutcome> = {};
    for (const task of tasks) {
        try {
            const svc = await makeCtx(deps);
            if (!(await isDue(svc.db, task, svc.now))) continue;
            outcomes[task.id] = await runPurgeTask(task, svc, options);
        } catch (error) {
            outcomes[task.id] = { status: 'failed', code: errorCodeOf(error) };
        }
    }
    return outcomes;
}

/** Démarre le moteur au lancement de l'API (comme `startCdnMaintenance`). */
export function startPrivacyPurges(
    tasks: readonly PurgeTask[],
    deps: ConversationDeps = defaultConversationDeps,
    timing: { firstDelayMs: number; tickMs: number } = { firstDelayMs: 2 * 60_000, tickMs: PURGE_TICK_MS },
): NodeJS.Timeout {
    // Un tick plus long que 5 minutes ne doit pas être doublé par le suivant dans la même instance.
    let running = false;
    const tick = (): void => {
        if (running) return;
        running = true;
        runDuePurges(tasks, deps)
            .catch((error: unknown) => {
                console.error('[privacyPurges] échec :', errorCodeOf(error));
            })
            .finally(() => { running = false; });
    };
    // Premier passage après 2 minutes : le démarrage de l'API ne doit pas attendre les purges.
    setTimeout(tick, timing.firstDelayMs).unref?.();
    const timer = setInterval(tick, timing.tickMs);
    timer.unref?.();
    return timer;
}

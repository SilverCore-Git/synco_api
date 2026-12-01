import { createHash, randomUUID } from 'node:crypto';
import { isUniqueViolation } from '@/services/aiRuntime/conversationResult.js';
import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { logAdminAction } from './adminLog.js';
import {
    PURGE_BATCH_SIZE,
    acquireLease,
    catalogEntry,
    errorCodeOf,
    makePurgeCtx,
    planRuns,
    resolveRetention,
    type PurgeCtx,
    type PurgeRun,
    type PurgeTask,
} from './purgeEngine.js';
import { PREVIEW_TTL_MS, signPreview, verifyPreview } from './previewToken.js';

/**
 * Aperçu puis exécution d'une purge manuelle (R3, C2 §6) : `POST purge/preview`, `POST purge/execute`.
 *
 * - L'aperçu compte ce qui est échu SANS rien supprimer (`dryRun` : les tâches ne font que compter).
 * - Le jeton (HMAC, 10 min, lié à la personne) fige le type, l'org, le nombre et la date de coupure.
 * - L'exécution reprend la même date de coupure et ne supprime JAMAIS plus que le nombre annoncé
 *   (plafond partagé par toutes les clauses d'une tâche, lots limités pour les tâches enveloppées).
 *   Elle prend le même bail que le moteur : jamais deux purges du même type en même temps.
 * - Seules les tâches de durée sont purgeables à la main ; la reprise des effacements incomplets
 *   (`privacy.tombstoneReplay`) efface des comptes et n'est jamais lancée d'ici.
 */

export interface PurgeOpsDeps {
    svc: ServiceCtx;
    tasks: readonly PurgeTask[];
}

export type ManualPurgeError =
    | 'unknown_type'
    | 'not_purgeable'
    | 'org_not_supported'
    | 'unknown_org'
    | 'reason_required'
    | 'invalid_preview'
    | 'retention_changed'
    | 'nothing_to_purge'
    | 'busy'
    | 'failed';

export class ManualPurgeRefused extends Error {
    constructor(readonly code: ManualPurgeError) {
        super(code);
        this.name = 'ManualPurgeRefused';
    }
}

/** Tâches de durée d'un type du catalogue (jamais la reprise d'effacements). */
export function purgeableTasks(tasks: readonly PurgeTask[], dataTypeId: string): PurgeTask[] {
    return tasks.filter((task) => task.dataTypeId === dataTypeId && task.id !== 'privacy.tombstoneReplay');
}

function knownType(dataTypeId: string): void {
    try {
        catalogEntry(dataTypeId);
    } catch {
        throw new ManualPurgeRefused('unknown_type');
    }
}

/** Passages d'une tâche pour un périmètre : toutes les orgs, ou une seule (durée de cette org). */
export async function runsFor(svc: ServiceCtx, task: PurgeTask, orgId: string | null, overrideDays?: number): Promise<PurgeRun[]> {
    if (orgId === null) return planRuns(svc.db, task);
    const plan = await resolveRetention(svc.db, task.dataTypeId);
    return [{ days: overrideDays ?? plan.perOrg.get(orgId) ?? plan.globalDays, orgIds: [orgId] }];
}

/** Compte, sans rien supprimer, ce que `tasks` supprimeraient aux passages `runsOf(task)`. */
export async function countDue(svc: ServiceCtx, tasks: readonly PurgeTask[], runsOf: (task: PurgeTask) => Promise<PurgeRun[]>): Promise<number> {
    let total = 0;
    for (const task of tasks) {
        const ctx = makePurgeCtx(svc, { dryRun: true });
        for (const run of await runsOf(task)) {
            const result = await task.run(ctx, run);
            total += result.backlog;
        }
    }
    return total;
}

export interface PurgePreview {
    count: number;
    /** Estimation (±30 %), `null` tant qu'aucune mesure de taille n'existe. */
    estimatedBytes: number | null;
    cutoff: string;
    previewToken: string;
    expiresAt: string;
}

async function averageRowBytes(svc: ServiceCtx, dataTypeId: string): Promise<number | null> {
    const latest = await svc.db.privacySizeSnapshot.findFirst({ where: { dataTypeId }, orderBy: { measuredAt: 'desc' }, select: { avgRowBytes: true } });
    return latest ? latest.avgRowBytes : null;
}

async function checkScope(svc: ServiceCtx, tasks: readonly PurgeTask[], orgId: string | null): Promise<void> {
    if (tasks.length === 0) throw new ManualPurgeRefused('not_purgeable');
    if (orgId === null) return;
    if (!tasks.every((task) => task.orgScoped)) throw new ManualPurgeRefused('org_not_supported');
    if (!(await svc.db.organization.findUnique({ where: { id: orgId }, select: { id: true } }))) throw new ManualPurgeRefused('unknown_org');
}

/**
 * Empreinte des durées et périmètres que l'exécution appliquerait (passages de chaque tâche) : figée dans le
 * jeton à l'aperçu. Si un réglage de durée change entre l'aperçu et l'exécution, l'exécution refuse (on
 * ne supprime jamais selon d'autres durées que celles qui ont été annoncées).
 */
export async function planFingerprint(svc: ServiceCtx, tasks: readonly PurgeTask[], orgId: string | null): Promise<string> {
    const plan: Array<[string, PurgeRun[]]> = [];
    for (const task of tasks) plan.push([task.id, await runsFor(svc, task, orgId)]);
    return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

export async function previewPurge(deps: PurgeOpsDeps, input: { dataTypeId: string; orgId: string | null }, actorId: string): Promise<PurgePreview> {
    const { svc } = deps;
    knownType(input.dataTypeId);
    const tasks = purgeableTasks(deps.tasks, input.dataTypeId);
    await checkScope(svc, tasks, input.orgId);
    const count = await countDue(svc, tasks, (task) => runsFor(svc, task, input.orgId));
    const avg = await averageRowBytes(svc, input.dataTypeId);
    const plan = await planFingerprint(svc, tasks, input.orgId);
    const { token, expiresAt } = signPreview({ kind: 'purge', actorId, dataTypeId: input.dataTypeId, orgId: input.orgId, count, cutoff: svc.now.toISOString(), plan }, svc.now);
    await logAdminAction(svc.db, { actorId, action: 'purge.preview', dataTypeId: input.dataTypeId, ...(input.orgId ? { orgId: input.orgId } : {}), count }, svc.now);
    return { count, estimatedBytes: avg === null ? null : count * avg, cutoff: svc.now.toISOString(), previewToken: token, expiresAt: expiresAt.toISOString() };
}

export interface PurgeExecution {
    deleted: number;
    /** Éléments échus restant après l'exécution (au-delà de ce que l'aperçu annonçait, ou limite de lot). */
    remaining: number;
}

export async function executePurge(deps: PurgeOpsDeps, input: { previewToken: unknown; reason: unknown }, actorId: string): Promise<PurgeExecution> {
    const { svc } = deps;
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) throw new ManualPurgeRefused('reason_required');
    const claims = verifyPreview(input.previewToken, 'purge', actorId, svc.now);
    if (!claims || claims.cutoff === undefined) throw new ManualPurgeRefused('invalid_preview');
    if (claims.count <= 0) throw new ManualPurgeRefused('nothing_to_purge');
    knownType(claims.dataTypeId);
    const tasks = purgeableTasks(deps.tasks, claims.dataTypeId);
    await checkScope(svc, tasks, claims.orgId);
    // Durées figées à l'aperçu : refus si un réglage a changé depuis.
    if (claims.plan === undefined || claims.plan !== (await planFingerprint(svc, tasks, claims.orgId))) throw new ManualPurgeRefused('retention_changed');
    // Usage unique : la ligne de journal porte l'identifiant du jeton ; une seconde exécution du même jeton échoue à la création.
    const tokenRow = `tok:${claims.jti}`;
    try {
        await logAdminAction(svc.db, { id: tokenRow, actorId, action: 'purge.execute', dataTypeId: claims.dataTypeId, ...(claims.orgId ? { orgId: claims.orgId } : {}), reason }, svc.now);
    } catch (error) {
        if (isUniqueViolation(error)) throw new ManualPurgeRefused('invalid_preview');
        throw error;
    }

    // Même date de coupure que l'aperçu : ce qui est devenu échu depuis n'est pas touché.
    const frozen: ServiceCtx = { ...svc, now: new Date(claims.cutoff) };
    const batchSize = Math.min(PURGE_BATCH_SIZE, claims.count);
    const maxBatches = Math.max(1, Math.floor(claims.count / batchSize));
    const budget = { remaining: claims.count };
    const holder = randomUUID();
    let deleted = 0;
    let remaining = 0;
    for (const task of tasks) {
        if (!(await acquireLease(svc.db, task.id, holder, svc.now))) throw new ManualPurgeRefused('busy');
        try {
            const ctx: PurgeCtx = { ...makePurgeCtx(frozen, { batchSize, maxBatches }), budget };
            for (const run of await runsFor(frozen, task, claims.orgId)) {
                const result = await task.run(ctx, run);
                deleted += result.deleted;
                remaining += result.backlog;
            }
        } catch (error) {
            if (error instanceof ManualPurgeRefused) throw error;
            console.error('[privacy] purge manuelle :', errorCodeOf(error));
            throw new ManualPurgeRefused('failed');
        } finally {
            // Libère seulement le bail pris ici ; la trace de surveillance du moteur n'est pas modifiée.
            await svc.db.privacyJobRun.updateMany({ where: { jobId: task.id, leaseHolder: holder }, data: { leaseUntil: null, leaseHolder: null } });
        }
    }
    await svc.db.privacyAdminLog.update({ where: { id: tokenRow }, data: { count: deleted } });
    return { deleted, remaining };
}

export { PREVIEW_TTL_MS };

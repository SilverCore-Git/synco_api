import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { logAdminAction } from './adminLog.js';
import { ManualPurgeRefused, countDue, purgeableTasks, runsFor, type PurgeOpsDeps } from './manualPurge.js';
import { catalogEntry, resolveRetention } from './purgeEngine.js';
import { signPreview, verifyPreview } from './previewToken.js';
import type { DataType } from './catalogTypes.js';

/**
 * Durées de conservation réglables (R3, C2 §5 et §6) : `GET/PUT/DELETE retention/:dataTypeId[/orgs/:orgId]`.
 *
 * Seul un type `orgOverridable` du catalogue est réglable, toujours dans ses bornes (`minDays`,
 * `maxDays`) ; une durée décidée (PC22, PC68…) ne l'est jamais. Un réglage par org demande de
 * plus que la tâche soit `orgScoped`. RACCOURCIR passe par l'aperçu : combien d'éléments partiront
 * en plus à la prochaine passe, puis confirmation avec le jeton. Allonger ne ressuscite rien et
 * s'écrit directement. Tout est journalisé.
 */

export type RetentionError =
    | 'unknown_type'
    | 'not_adjustable'
    | 'org_not_supported'
    | 'unknown_org'
    | 'days_invalid'
    | 'out_of_bounds'
    | 'reason_required'
    | 'invalid_preview';

export class RetentionRefused extends Error {
    constructor(readonly code: RetentionError) {
        super(code);
        this.name = 'RetentionRefused';
    }
}

function entryOf(dataTypeId: string): DataType {
    try {
        return catalogEntry(dataTypeId);
    } catch {
        throw new RetentionRefused('unknown_type');
    }
}

function adjustableEntry(dataTypeId: string): DataType {
    const entry = entryOf(dataTypeId);
    if (!entry.retention.orgOverridable || entry.retention.decision !== undefined) throw new RetentionRefused('not_adjustable');
    return entry;
}

export interface RetentionView {
    dataTypeId: string;
    label: string;
    orgOverridable: boolean;
    catalogDays: number | null;
    minDays: number | null;
    maxDays: number | null;
    /** Durée appliquée aux orgs sans réglage propre. */
    effectiveDays: number | null;
    global: { days: number; setAt: string; reason: string } | null;
    orgs: Array<{ orgId: string; days: number; setAt: string }>;
    nextCursor: string | null;
}

const ORG_PAGE = 50;

export async function describeRetention(svc: ServiceCtx, dataTypeId: string, cursor?: string): Promise<RetentionView> {
    const entry = entryOf(dataTypeId);
    const plan = await resolveRetention(svc.db, dataTypeId);
    const global = await svc.db.privacyRetentionOverride.findFirst({ where: { dataTypeId, orgId: null }, orderBy: { setAt: 'desc' } });
    const rows = await svc.db.privacyRetentionOverride.findMany({
        where: { dataTypeId, orgId: { not: null } },
        orderBy: { id: 'asc' },
        take: ORG_PAGE + 1,
        ...(cursor ? { cursor: { id: cursor } } : {}),
    });
    const page = rows.slice(0, ORG_PAGE);
    return {
        dataTypeId,
        label: entry.label,
        orgOverridable: entry.retention.orgOverridable,
        catalogDays: entry.retention.days ?? null,
        minDays: entry.retention.minDays ?? null,
        maxDays: entry.retention.maxDays ?? null,
        effectiveDays: entry.retention.days === undefined ? null : plan.globalDays,
        global: global ? { days: global.days, setAt: global.setAt.toISOString(), reason: global.reason } : null,
        orgs: page.flatMap((row) => (row.orgId === null ? [] : [{ orgId: row.orgId, days: row.days, setAt: row.setAt.toISOString() }])),
        nextCursor: rows.length > ORG_PAGE ? rows[ORG_PAGE]!.id : null,
    };
}

export interface OrgRetentionView {
    dataTypeId: string;
    orgId: string;
    effectiveDays: number | null;
    override: { days: number; setAt: string; reason: string } | null;
}

export async function describeOrgRetention(svc: ServiceCtx, dataTypeId: string, orgId: string): Promise<OrgRetentionView> {
    const entry = entryOf(dataTypeId);
    const plan = await resolveRetention(svc.db, dataTypeId);
    const own = await svc.db.privacyRetentionOverride.findUnique({ where: { dataTypeId_orgId: { dataTypeId, orgId } } });
    return {
        dataTypeId,
        orgId,
        effectiveDays: entry.retention.days === undefined ? null : (plan.perOrg.get(orgId) ?? plan.globalDays),
        override: own ? { days: own.days, setAt: own.setAt.toISOString(), reason: own.reason } : null,
    };
}

export type SetRetentionResult =
    | { status: 'saved'; days: number }
    | { status: 'preview_required'; count: number; previewToken: string; expiresAt: string; currentDays: number; newDays: number };

async function validateScope(svc: ServiceCtx, tasksOk: boolean, orgId: string | null): Promise<void> {
    if (orgId === null) return;
    if (!tasksOk) throw new RetentionRefused('org_not_supported');
    if (!(await svc.db.organization.findUnique({ where: { id: orgId }, select: { id: true } }))) throw new RetentionRefused('unknown_org');
}

export async function setRetention(
    deps: PurgeOpsDeps,
    input: { dataTypeId: string; orgId: string | null; days: unknown; reason: unknown; previewToken?: unknown },
    actorId: string,
): Promise<SetRetentionResult> {
    const { svc } = deps;
    const entry = adjustableEntry(input.dataTypeId);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) throw new RetentionRefused('reason_required');
    const { days } = input;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1) throw new RetentionRefused('days_invalid');
    const { minDays, maxDays } = entry.retention;
    if ((minDays !== undefined && days < minDays) || (maxDays !== undefined && days > maxDays)) throw new RetentionRefused('out_of_bounds');
    const tasks = purgeableTasks(deps.tasks, input.dataTypeId);
    await validateScope(svc, tasks.length > 0 && tasks.every((task) => task.orgScoped), input.orgId);

    const plan = await resolveRetention(svc.db, input.dataTypeId);
    const currentDays = input.orgId === null ? plan.globalDays : (plan.perOrg.get(input.orgId) ?? plan.globalDays);
    let announced = 0;
    if (days < currentDays) {
        const claims = verifyPreview(input.previewToken, 'retention', actorId, svc.now);
        const confirmed = claims !== null && claims.dataTypeId === input.dataTypeId && claims.orgId === input.orgId && claims.days === days;
        if (!confirmed) {
            const count = await additionalDue(deps, input.dataTypeId, input.orgId, days);
            const { token, expiresAt } = signPreview({ kind: 'retention', actorId, dataTypeId: input.dataTypeId, orgId: input.orgId, count, days }, svc.now);
            await logAdminAction(svc.db, { actorId, action: 'retention.preview', dataTypeId: input.dataTypeId, ...(input.orgId ? { orgId: input.orgId } : {}), reason, count }, svc.now);
            return { status: 'preview_required', count, previewToken: token, expiresAt: expiresAt.toISOString(), currentDays, newDays: days };
        }
        announced = claims.count;
    }

    const existing = await svc.db.privacyRetentionOverride.findFirst({ where: { dataTypeId: input.dataTypeId, orgId: input.orgId }, select: { id: true } });
    if (existing) {
        await svc.db.privacyRetentionOverride.update({ where: { id: existing.id }, data: { days, setById: actorId, setAt: svc.now, reason } });
    } else {
        await svc.db.privacyRetentionOverride.create({ data: { dataTypeId: input.dataTypeId, orgId: input.orgId, days, setById: actorId, setAt: svc.now, reason } });
    }
    await logAdminAction(svc.db, {
        actorId, action: 'retention.set', dataTypeId: input.dataTypeId, ...(input.orgId ? { orgId: input.orgId } : {}), reason, count: announced,
    }, svc.now);
    return { status: 'saved', days };
}

/** Éléments qui partiraient EN PLUS à la prochaine passe avec la nouvelle durée (aperçu, rien n'est supprimé). */
async function additionalDue(deps: PurgeOpsDeps, dataTypeId: string, orgId: string | null, newDays: number): Promise<number> {
    const { svc } = deps;
    const tasks = purgeableTasks(deps.tasks, dataTypeId);
    const plan = await resolveRetention(svc.db, dataTypeId);
    const withNew = await countDue(svc, tasks, async () => {
        if (orgId !== null) return [{ days: newDays, orgIds: [orgId] }];
        return [{ days: newDays, ...(plan.perOrg.size > 0 ? { excludeOrgIds: [...plan.perOrg.keys()].sort() } : {}) }];
    });
    const withCurrent = await countDue(svc, tasks, async (task) => {
        if (orgId !== null) return runsFor(svc, task, orgId);
        return [{ days: plan.globalDays, ...(plan.perOrg.size > 0 ? { excludeOrgIds: [...plan.perOrg.keys()].sort() } : {}) }];
    });
    return Math.max(0, withNew - withCurrent);
}

export type ResetRetentionResult = { status: 'reset'; removed: number } | Extract<SetRetentionResult, { status: 'preview_required' }>;

/**
 * Retour à la durée du catalogue (ou à la durée globale, pour une org). Si la durée EFFECTIVE raccourcit
 * (le réglage retiré était plus long), même règle que `setRetention` : aperçu d'abord, puis confirmation
 * avec un jeton dont `days` vaut la durée résultante (PC126).
 */
export async function resetRetention(
    deps: PurgeOpsDeps,
    input: { dataTypeId: string; orgId: string | null; reason: unknown; previewToken?: unknown },
    actorId: string,
): Promise<ResetRetentionResult> {
    const { svc } = deps;
    const entry = adjustableEntry(input.dataTypeId);
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 3 || reason.length > 500) throw new RetentionRefused('reason_required');
    const plan = await resolveRetention(svc.db, input.dataTypeId);
    const currentDays = input.orgId === null ? plan.globalDays : (plan.perOrg.get(input.orgId) ?? plan.globalDays);
    // Durée une fois le réglage retiré : la globale pour une org, celle du catalogue pour le réglage global.
    const resultingDays = input.orgId === null ? (entry.retention.days ?? currentDays) : plan.globalDays;
    if (resultingDays < currentDays) {
        const claims = verifyPreview(input.previewToken, 'retention', actorId, svc.now);
        const confirmed = claims !== null && claims.dataTypeId === input.dataTypeId && claims.orgId === input.orgId && claims.days === resultingDays;
        if (!confirmed) {
            const count = await additionalDue(deps, input.dataTypeId, input.orgId, resultingDays);
            const { token, expiresAt } = signPreview({ kind: 'retention', actorId, dataTypeId: input.dataTypeId, orgId: input.orgId, count, days: resultingDays }, svc.now);
            await logAdminAction(svc.db, { actorId, action: 'retention.preview', dataTypeId: input.dataTypeId, ...(input.orgId ? { orgId: input.orgId } : {}), reason, count }, svc.now);
            return { status: 'preview_required', count, previewToken: token, expiresAt: expiresAt.toISOString(), currentDays, newDays: resultingDays };
        }
    }
    const { count } = await svc.db.privacyRetentionOverride.deleteMany({ where: { dataTypeId: input.dataTypeId, orgId: input.orgId } });
    await logAdminAction(svc.db, { actorId, action: 'retention.reset', dataTypeId: input.dataTypeId, ...(input.orgId ? { orgId: input.orgId } : {}), reason, count }, svc.now);
    return { status: 'reset', removed: count };
}

export { ManualPurgeRefused };

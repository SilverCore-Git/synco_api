import { Prisma } from '@prisma/client';
import type { BatchGate } from '../purgeGate.js';
import { TERMINAL_PLAN_STATUSES } from './actionPlanGraph.js';
import {
    LIVE_PLAN_STATUSES,
    PLAN_SELECT,
    purgePlanOutputs,
    recordPlanEvent,
    releaseExpiredClaim,
    settlePlan,
    skipDependents,
    transitionAction,
} from './actionPlanState.js';
import type { ServiceCtx } from './conversationResult.js';
import { findActiveAuthorization, pushApiTransition, recordStatusChange } from './conversationLifecycle.js';

/**
 * Passes de maintenance des plans d'action (synco_ai_runtime/docs/plan/07 §9 passes 7, 8 et 10 ; 12 §7.1, §8.5),
 * idempotentes (plusieurs instances de l'API peuvent les lancer) et BORNÉES :
 *   7. `expireActionPlans` : plans `proposed` / `accepted` / `executing` dont `expiresAt ≤ maintenant` (PC62) ;
 *   8. `interruptActionPlans` : claim expiré → actions d'appareil `executing` en `unknown_outcome` ; action d'agent
 *      restée `executing` trop longtemps (appel interrompu, jamais relancé), ou action d'appareil `executing` d'un plan
 *      `stopped` (claim déjà libéré) → `unknown_outcome` ;
 *  10. `purgeClosedPlanLinks` : rattrapage du lien objet ↔ action d'un plan clos (PC56).
 */

export const PLAN_PASS_BATCH = 200;
/** Une action d'agent n'est pas censée rester `executing` plus longtemps qu'un appel d'outil. */
export const AGENT_ACTION_STALE_MS = 10 * 60 * 1000;
export const PLAN_LINK_PURGE_BATCH = 1_000;
export const PLAN_LINK_PURGE_MAX_BATCHES = 5;

/** Conversation qui attendait (`awaiting_confirmation`) → `queued` : le worker ferme `propose_actions` avec le bilan. */
async function queueWaitingSession(ctx: ServiceCtx, sessionId: string): Promise<void> {
    const s = await ctx.db.aiChatSession.findUnique({ where: { id: sessionId }, select: { userId: true, orgId: true, runtimeId: true } });
    if (!s) return;
    const moved = await ctx.db.aiChatSession.updateMany({
        where: { id: sessionId, regime: 'runtime', status: 'awaiting_confirmation' },
        data: { status: 'queued', statusChangedAt: ctx.now, lastErrorCode: null, awaitingKey: null },
    });
    if (moved.count !== 1) return;
    await recordStatusChange(ctx, { sessionId, userId: s.userId, orgId: s.orgId, from: 'awaiting_confirmation', to: 'queued', actor: 'api', code: null, regime: 'runtime' });
    if (!s.runtimeId) return;
    const auth = await findActiveAuthorization(ctx, sessionId);
    if (auth) await ctx.deps.notifyRuntime(s.runtimeId, { type: 'conversation.wake', sessionId, authId: auth.id, reason: 'decision' });
}

/**
 * Expiration (12 §7.1, PC62) : aucune action ne démarre après `expiresAt`. Plan jamais décidé : `expired`, la
 * conversation suit la transition existante (`failed`, `confirmation_timeout`). Plan accepté : les `pending` passent
 * `skipped` ; `expired` dès qu'aucune action n'est `executing` (les autres vont à leur terme) ; la conversation qui
 * attendait repasse `queued` et le worker ferme `propose_actions` avec le bilan.
 */
export async function expireActionPlans(ctx: ServiceCtx, batch = PLAN_PASS_BATCH): Promise<number> {
    const due = await ctx.db.aiActionPlan.findMany({
        where: { status: { in: [...LIVE_PLAN_STATUSES] }, expiresAt: { lte: ctx.now } },
        orderBy: { expiresAt: 'asc' },
        take: batch,
        select: PLAN_SELECT,
    });
    let count = 0;
    for (const plan of due) {
        if (plan.status === 'proposed') {
            const closed = await ctx.db.$transaction(async (tx) => {
                const { count: n } = await tx.aiActionPlan.updateMany({ where: { id: plan.id, status: 'proposed' }, data: { status: 'expired' } });
                if (n !== 1) return false;
                await tx.aiActionPlanAction.updateMany({ where: { planId: plan.id, state: 'pending' }, data: { state: 'skipped' } });
                await purgePlanOutputs(tx, plan.id);
                await recordPlanEvent(tx, plan.sessionId, 'plan_status', 'api', 'expired');
                return true;
            });
            if (!closed) continue;
            count++;
            const failed = await ctx.db.aiChatSession.updateMany({
                where: { id: plan.sessionId, regime: 'runtime', status: 'awaiting_confirmation' },
                data: { status: 'failed', lastErrorCode: 'confirmation_timeout', awaitingKey: null, statusChangedAt: ctx.now },
            });
            if (failed.count === 1) {
                await recordStatusChange(ctx, {
                    sessionId: plan.sessionId, userId: plan.userId, orgId: plan.orgId, from: 'awaiting_confirmation', to: 'failed',
                    actor: 'api', code: 'confirmation_timeout', regime: 'runtime',
                });
                await pushApiTransition(ctx, { id: plan.sessionId, userId: plan.userId, orgId: plan.orgId }, 'failed', 'confirmation_timeout');
            }
            continue;
        }
        const settled = await ctx.db.$transaction(async (tx) => settlePlan(tx, plan.id, ctx.now));
        count++;
        if (settled.closed) await queueWaitingSession(ctx, plan.sessionId);
    }
    return count;
}

/**
 * Interruptions : claim expiré (12 §8.2) → actions d'appareil `executing` en `unknown_outcome`, dépendantes `skipped`,
 * claim libéré ; action d'agent `executing` depuis plus de `AGENT_ACTION_STALE_MS` → `unknown_outcome` (jamais relancée).
 * Le statut du plan est recalculé ; un plan clos réveille la conversation qui attendait.
 */
export async function interruptActionPlans(ctx: ServiceCtx, batch = PLAN_PASS_BATCH): Promise<number> {
    let count = 0;
    const claims = await ctx.db.aiActionPlan.findMany({
        where: { status: { in: ['accepted', 'executing'] }, claimExpiresAt: { lte: ctx.now } },
        take: batch,
        select: PLAN_SELECT,
    });
    for (const plan of claims) {
        const done = await ctx.db.$transaction(async (tx) => {
            if (!(await releaseExpiredClaim(tx, plan, ctx.now))) return null;
            return tx.aiActionPlan.findUnique({ where: { id: plan.id }, select: { status: true } });
        });
        if (!done) continue;
        count++;
        if (!['accepted', 'executing'].includes(done.status)) await queueWaitingSession(ctx, plan.sessionId);
    }

    const staleBefore = new Date(ctx.now.getTime() - AGENT_ACTION_STALE_MS);
    const staleAgent = await ctx.db.aiActionPlanAction.findMany({
        where: { executor: 'agent', state: 'executing', updatedAt: { lt: staleBefore } },
        take: batch,
        select: { planId: true, n: true },
    });
    // Plan `stopped` (arrêt, cancel, sortie du régime runtime) : le claim a été libéré, donc plus rien ne ferme une action
    // d'appareil restée `executing` ; même délai que pour l'agent, puis `unknown_outcome`.
    const staleDevice = await ctx.db.aiActionPlanAction.findMany({
        where: { executor: 'device', state: 'executing', updatedAt: { lt: staleBefore }, plan: { status: 'stopped' } },
        take: batch,
        select: { planId: true, n: true },
    });
    const stale = [...staleAgent, ...staleDevice];
    for (const a of stale) {
        const result = await ctx.db.$transaction(async (tx) => {
            if (!(await transitionAction(tx, a.planId, a.n, 'executing', 'unknown_outcome'))) return null;
            await skipDependents(tx, a.planId, [a.n]);
            const plan = await tx.aiActionPlan.findUnique({ where: { id: a.planId }, select: { sessionId: true } });
            const settled = await settlePlan(tx, a.planId, ctx.now);
            return { sessionId: plan?.sessionId ?? null, closed: settled.closed };
        });
        if (!result) continue;
        count++;
        if (result.closed && result.sessionId) await queueWaitingSession(ctx, result.sessionId);
    }
    return count;
}

/**
 * Rattrapage du lien objet ↔ action (PC56) : `output` non nul d'un plan en état terminal → `null`, au plus
 * `PLAN_LINK_PURGE_BATCH` lignes lues par lot. L'effacement normal se fait dans la transaction de clôture (`settlePlan`).
 */
export async function purgeClosedPlanLinks(
    ctx: ServiceCtx,
    { batchSize = PLAN_LINK_PURGE_BATCH, maxBatches = PLAN_LINK_PURGE_MAX_BATCHES, gate }: { batchSize?: number; maxBatches?: number; gate?: BatchGate } = {},
): Promise<number> {
    let purged = 0;
    // Les lignes purgées sortent du filtre « output ou déclaration non nuls » : on ne saute que celles qui y restent (plans en cours).
    let kept = 0;
    for (let i = 0; i < maxBatches; i++) {
        if (gate && !(await gate())) break;
        const rows = await ctx.db.aiActionPlanAction.findMany({
            // `textDeclaration` (L00j, PC94) suit la même règle que `output` : effacée à la clôture, même rattrapage (07 §10).
            where: { OR: [{ output: { not: Prisma.DbNull } }, { textDeclaration: { not: null } }] },
            orderBy: [{ updatedAt: 'asc' }, { planId: 'asc' }, { n: 'asc' }],
            skip: kept,
            take: batchSize,
            select: { planId: true },
        });
        if (!rows.length) break;
        const planIds = [...new Set(rows.map((r) => r.planId))];
        const closed = await ctx.db.aiActionPlan.findMany({
            where: { id: { in: planIds }, status: { in: [...TERMINAL_PLAN_STATUSES] } },
            select: { id: true },
        });
        const closedIds = new Set(closed.map((p) => p.id));
        kept += rows.filter((r) => !closedIds.has(r.planId)).length;
        for (const p of closed) purged += await purgePlanOutputs(ctx.db, p.id);
        if (rows.length < batchSize) break;
    }
    return purged;
}

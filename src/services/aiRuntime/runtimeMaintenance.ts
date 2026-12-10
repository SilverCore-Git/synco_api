import type { BatchGate } from '../purgeGate.js';
import { errorTag } from './conversationResult.js';
import { defaultConversationDeps, type ConversationDeps } from './conversationDeps.js';
import { makeCtx, type ServiceCtx } from './conversationResult.js';
import {
    revokeDelegations,
    sweepBannedUserDelegations,
    sweepOrphanAuthorizations,
    sweepOrphanDelegations,
    sweepPolicyViolations,
} from './delegationService.js';
import { pushApiTransition, recordStatusChange } from './conversationLifecycle.js';
import { DEFAULT_ORG_RUNTIME_LIMITS } from './runtimePolicyContract.js';
import { orgWaitLimits } from './orgWaitLimits.js';
import { expireActionPlans, interruptActionPlans } from './actionPlanMaintenance.js';
import { hasRunningPlan } from './actionPlanState.js';

/**
 * Tâche périodique du mode runtime (synco_ai_runtime/docs/plan/07 §9, 08 §2, 09 §3), sur le modèle de
 * `src/cdn/cdnMaintenance.ts`, idempotente (plusieurs instances de l'API peuvent la lancer) :
 *   1. délégations actives expirées → `expired` (activeKey = null), autorisations révoquées,
 *      conversations repassées en local (08 §3), runtime notifié ;
 *   2. délais d'attente : `awaiting_confirmation` / `awaiting_user` depuis `confirmationTimeoutSecs`
 *      → `failed` (`confirmation_timeout`) ; `awaiting_key` depuis `keyTimeoutSecs` → `failed`
 *      (`key_timeout`), push. Délais lus dans `aiConfig.runtime.limits` de l'org (7 jours par
 *      défaut, abaissables seulement : 09 §3, 00 §6 Q14 a = A, L03c ; jamais sous 1 h : Q19, L03d) ;
 *   1 bis. délégations d'un ex-membre, autorisations pointant vers une délégation inactive
 *      (révocation interrompue, course) → révoquées / conversations repassées en local ;
 *   1 ter. délégations que l'état IA de l'org ne permet plus (org bannie, module IA ou mode runtime
 *      coupé, membre retiré des membres autorisés : L03b, M2) → révoquées (filet de
 *      `onOrgAiStateChanged`, appelé par les routes qui modifient cet état) ;
 *   1 quater. délégations d'un utilisateur banni de la plateforme → révoquées (`user_banned`,
 *      filet de `onUserBanned`, L03c, 00 §6 Q17) ;
 *   3. éléments de boîte consommés depuis plus de 7 jours supprimés ;
 *   4. évènements du journal des conversations de plus de 90 jours supprimés (Q20, L03d) ;
 *   5. évènements `AiThreadEnvelopeEvent` de plus d'un an supprimés (PC29, L03e) ;
 *   6. journal des politiques d'org (`AiFeaturePolicyEvent`) de plus d'un an supprimé, 1 000 lignes par passe (PC48, L03h) ;
 *   7. plans d'action expirés (`expireActionPlans`, PC62), claims expirés et appels d'agent interrompus
 *      (`interruptActionPlans`), rattrapage du lien objet ↔ action des plans clos (`purgeClosedPlanLinks`, PC56) :
 *      actionPlanMaintenance.ts.
 *
 * SIGNATURE GELÉE : index.ts appelle `startAiRuntimeMaintenance()` une fois au démarrage.
 */

const INTERVAL_MS = 60 * 1000;
/** Délai d'attente par défaut (09 §3) : plafond des délais réglables par l'org. */
export const WAIT_TIMEOUT_MS = DEFAULT_ORG_RUNTIME_LIMITS.confirmationTimeoutSecs * 1000;
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export async function expireDelegations(ctx: ServiceCtx): Promise<number> {
    return (await revokeDelegations(ctx, { expiredOnly: true }, 'expired')).length;
}

const TIMEOUTS: Array<{ statuses: string[]; code: string; limit: 'confirmationTimeoutSecs' | 'keyTimeoutSecs' }> = [
    { statuses: ['awaiting_confirmation', 'awaiting_user'], code: 'confirmation_timeout', limit: 'confirmationTimeoutSecs' },
    { statuses: ['awaiting_key'], code: 'key_timeout', limit: 'keyTimeoutSecs' },
];
const WAIT_STATUSES = TIMEOUTS.flatMap((t) => t.statuses);

export async function failTimedOutWaits(ctx: ServiceCtx): Promise<number> {
    const waiting = await ctx.db.aiChatSession.findMany({
        where: { regime: 'runtime', status: { in: WAIT_STATUSES } },
        select: { orgId: true },
    });
    let failed = 0;
    for (const orgId of new Set(waiting.map((w) => w.orgId))) {
        const limits = await orgWaitLimits(ctx, orgId);
        for (const t of TIMEOUTS) failed += await failOrgWaits(ctx, orgId, t.statuses, t.code, new Date(ctx.now.getTime() - limits[t.limit] * 1000));
    }
    return failed;
}

async function failOrgWaits(ctx: ServiceCtx, orgId: string, statuses: string[], code: string, limit: Date): Promise<number> {
    const sessions = await ctx.db.aiChatSession.findMany({
        where: { orgId, regime: 'runtime', status: { in: statuses }, statusChangedAt: { lt: limit } },
        select: { id: true, userId: true, orgId: true, status: true },
    });
    let failed = 0;
    for (const s of sessions) {
        // Conversation qui attend l'appareil pour un plan ACCEPTÉ : son attente est bornée par `expiresAt` du plan
        // (`expireActionPlans`, 12 §7.1, PC55), pas par `confirmationTimeoutSecs`.
        if (s.status === 'awaiting_confirmation' && (await hasRunningPlan(ctx.db, s.id))) continue;
        const moved = await ctx.db.aiChatSession.updateMany({
            where: { id: s.id, regime: 'runtime', status: s.status, statusChangedAt: { lt: limit } },
            data: { status: 'failed', lastErrorCode: code, awaitingKey: null, statusChangedAt: ctx.now },
        });
        if (moved.count !== 1) continue;
        failed++;
        await recordStatusChange(ctx, {
            sessionId: s.id, userId: s.userId, orgId: s.orgId, from: s.status, to: 'failed', actor: 'api', code, regime: 'runtime',
        });
        await pushApiTransition(ctx, s, 'failed', code);
    }
    return failed;
}

export async function purgeConsumedInbox(
    ctx: ServiceCtx,
    { batchSize = SESSION_EVENT_PURGE_BATCH, maxBatches = SESSION_EVENT_PURGE_MAX_BATCHES, gate }: { batchSize?: number; maxBatches?: number; gate?: BatchGate } = {},
): Promise<number> {
    const before = new Date(ctx.now.getTime() - INBOX_RETENTION_MS);
    let total = 0;
    // Purge BORNÉE (R1) : la clé est (sessionId, id), la suppression vise donc les paires lues.
    for (let i = 0; i < maxBatches; i++) {
        if (gate && !(await gate())) break;
        const batch = await ctx.db.aiChatInboxItem.findMany({
            where: { consumedAt: { lt: before } },
            orderBy: [{ consumedAt: 'asc' }, { sessionId: 'asc' }, { id: 'asc' }],
            take: batchSize,
            select: { sessionId: true, id: true },
        });
        if (!batch.length) break;
        const { count } = await ctx.db.aiChatInboxItem.deleteMany({ where: { OR: batch.map(({ sessionId, id }) => ({ sessionId, id })) } });
        total += count;
        if (batch.length < batchSize) break;
    }
    return total;
}

/**
 * Rétention du journal d'évènements des conversations (`AiChatSessionEvent`) : 90 jours (00 §6 Q20,
 * décision PC22, L03d). Le journal ne porte aucun contenu (types, états, codes machine) ; au-delà, il
 * n'est plus utile au diagnostic. Les évènements sont aussi supprimés avec leur conversation.
 */
export const SESSION_EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Purge BORNÉE (relecture M5) : au plus `maxBatches` lots de `batchSize` évènements par passe (5 000 /
 * min par défaut), les plus anciens d'abord, par l'index `createdAt` ; un arriéré se résorbe en
 * plusieurs passes sans jamais tenir un gros verrou.
 */
export const SESSION_EVENT_PURGE_BATCH = 1_000;
export const SESSION_EVENT_PURGE_MAX_BATCHES = 5;

export async function purgeOldSessionEvents(
    ctx: ServiceCtx,
    { batchSize = SESSION_EVENT_PURGE_BATCH, maxBatches = SESSION_EVENT_PURGE_MAX_BATCHES, gate }: { batchSize?: number; maxBatches?: number; gate?: BatchGate } = {},
): Promise<number> {
    const before = new Date(ctx.now.getTime() - SESSION_EVENT_RETENTION_MS);
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
        if (gate && !(await gate())) break;
        const batch = await ctx.db.aiChatSessionEvent.findMany({
            where: { createdAt: { lt: before } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: batchSize,
            select: { id: true },
        });
        if (!batch.length) break;
        const { count } = await ctx.db.aiChatSessionEvent.deleteMany({ where: { id: { in: batch.map((e) => e.id) } } });
        total += count;
        if (batch.length < batchSize) break;
    }
    return total;
}

/**
 * Rétention du journal des réinitialisations / nouvelles poses d'enveloppe (`AiThreadEnvelopeEvent`) :
 * UN AN (PC29, L03e). Même purge bornée que le journal des conversations, par l'index `createdAt`.
 */
export const THREAD_ENVELOPE_EVENT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

export async function purgeOldThreadEnvelopeEvents(
    ctx: ServiceCtx,
    { batchSize = SESSION_EVENT_PURGE_BATCH, maxBatches = SESSION_EVENT_PURGE_MAX_BATCHES, gate }: { batchSize?: number; maxBatches?: number; gate?: BatchGate } = {},
): Promise<number> {
    const before = new Date(ctx.now.getTime() - THREAD_ENVELOPE_EVENT_RETENTION_MS);
    let total = 0;
    for (let i = 0; i < maxBatches; i++) {
        if (gate && !(await gate())) break;
        const batch = await ctx.db.aiThreadEnvelopeEvent.findMany({
            where: { createdAt: { lt: before } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: batchSize,
            select: { id: true },
        });
        if (!batch.length) break;
        const { count } = await ctx.db.aiThreadEnvelopeEvent.deleteMany({ where: { id: { in: batch.map((e) => e.id) } } });
        total += count;
        if (batch.length < batchSize) break;
    }
    return total;
}

/**
 * Rétention du journal des politiques d'org (`AiFeaturePolicyEvent`) : UN AN (PC48, RGPD ; 07 §9, passe 9), puis purge
 * bornée : au plus 1 000 lignes par passe (`deleteMany` sur les identifiants lus, les plus anciens d'abord, par l'index
 * `createdAt`), même principe que `AiThreadEnvelopeEvent` (PC29) ; un arriéré se résorbe en plusieurs passes.
 */
export const FEATURE_POLICY_EVENT_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
export const FEATURE_POLICY_EVENT_PURGE_BATCH = 1_000;

export async function purgeOldFeaturePolicyEvents(ctx: ServiceCtx, { batchSize = FEATURE_POLICY_EVENT_PURGE_BATCH, gate }: { batchSize?: number; gate?: BatchGate } = {}): Promise<number> {
    if (gate && !(await gate())) return 0;
    const before = new Date(ctx.now.getTime() - FEATURE_POLICY_EVENT_RETENTION_MS);
    const batch = await ctx.db.aiFeaturePolicyEvent.findMany({
        where: { createdAt: { lt: before } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
        select: { id: true },
    });
    if (!batch.length) return 0;
    const { count } = await ctx.db.aiFeaturePolicyEvent.deleteMany({ where: { id: { in: batch.map((e) => e.id) } } });
    return count;
}

export async function runAiRuntimeMaintenance(deps: ConversationDeps = defaultConversationDeps): Promise<void> {
    const ctx = await makeCtx(deps);
    await expireDelegations(ctx);
    await sweepOrphanDelegations(ctx);
    await sweepPolicyViolations(ctx);
    await sweepBannedUserDelegations(ctx);
    await sweepOrphanAuthorizations(ctx);
    await failTimedOutWaits(ctx);
    await expireActionPlans(ctx);
    await interruptActionPlans(ctx);
    // Les purges (journaux, boîte de réception, liens de plans) ne sont plus appelées ici : le moteur de purge
    // (`src/privacy/purgeEngine.ts`) est seul à les lancer, avec bail et échéance. Les fonctions restent exportées.
}

export function startAiRuntimeMaintenance(): NodeJS.Timeout | null {
    const tick = () => {
        runAiRuntimeMaintenance().catch((error: unknown) => {
            console.error('[aiRuntimeMaintenance] échec:', errorTag(error));
        });
    };
    const timer = setInterval(tick, INTERVAL_MS);
    timer.unref?.();
    return timer;
}

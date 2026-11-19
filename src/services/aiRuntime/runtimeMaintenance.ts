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

/**
 * Tâche périodique du mode runtime (synco_ai_runtime/docs/plan/07 §9, 08 §2, 09 §3), sur le modèle de
 * `src/cdn/cdnMaintenance.ts`, idempotente (plusieurs instances de l'API peuvent la lancer) :
 *   1. délégations actives expirées → `expired` (activeKey = null), autorisations révoquées,
 *      conversations repassées en local (08 §3), runtime notifié ;
 *   2. délais d'attente : `awaiting_confirmation` / `awaiting_user` depuis 7 jours → `failed`
 *      (`confirmation_timeout`) ; `awaiting_key` depuis 7 jours → `failed` (`key_timeout`), push ;
 *   1 bis. délégations d'un ex-membre, autorisations pointant vers une délégation inactive
 *      (révocation interrompue, course) → révoquées / conversations repassées en local ;
 *   1 ter. délégations que l'état IA de l'org ne permet plus (org bannie, module IA ou mode runtime
 *      coupé, membre retiré des membres autorisés : L03b, M2) → révoquées (filet de
 *      `onOrgAiStateChanged`, appelé par les routes qui modifient cet état) ;
 *   1 quater. délégations d'un utilisateur banni de la plateforme → révoquées (`user_banned`,
 *      filet de `onUserBanned`, L03c, 00 §6 Q17) ;
 *   3. éléments de boîte consommés depuis plus de 7 jours supprimés.
 *
 * SIGNATURE GELÉE : index.ts appelle `startAiRuntimeMaintenance()` une fois au démarrage.
 */

const INTERVAL_MS = 60 * 1000;
export const WAIT_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
export const INBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export async function expireDelegations(ctx: ServiceCtx): Promise<number> {
    return (await revokeDelegations(ctx, { expiredOnly: true }, 'expired')).length;
}

const TIMEOUTS: Array<{ statuses: string[]; code: string }> = [
    { statuses: ['awaiting_confirmation', 'awaiting_user'], code: 'confirmation_timeout' },
    { statuses: ['awaiting_key'], code: 'key_timeout' },
];

export async function failTimedOutWaits(ctx: ServiceCtx): Promise<number> {
    const limit = new Date(ctx.now.getTime() - WAIT_TIMEOUT_MS);
    let failed = 0;
    for (const { statuses, code } of TIMEOUTS) {
        const sessions = await ctx.db.aiChatSession.findMany({
            where: { regime: 'runtime', status: { in: statuses }, statusChangedAt: { lt: limit } },
            select: { id: true, userId: true, orgId: true, status: true },
        });
        for (const s of sessions) {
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
    }
    return failed;
}

export async function purgeConsumedInbox(ctx: ServiceCtx): Promise<number> {
    const { count } = await ctx.db.aiChatInboxItem.deleteMany({
        where: { consumedAt: { lt: new Date(ctx.now.getTime() - INBOX_RETENTION_MS) } },
    });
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
    await purgeConsumedInbox(ctx);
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

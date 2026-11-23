import type { ServiceCtx } from './conversationResult.js';

/** Plus longue liste de plans en attente renvoyée (la fenêtre n'en affiche qu'une poignée). */
export const PLAN_SUMMARY_PENDING_LIMIT = 20;

export interface PendingPlanSummary {
    id: string;
    conversationId: string;
    expiresAt: string;
    actionCount: number;
}

export interface PlanSummary {
    /** Plans de l'utilisateur dans l'org, à valider (proposed), non expirés. */
    toValidate: number;
    /** Plans acceptés ou en cours d'exécution. */
    inProgress: number;
    /** Les plus proches de l'expiration d'abord, bornés. */
    pending: PendingPlanSummary[];
}

/**
 * Résumé des plans d'action d'un utilisateur dans une org (L13b). Aucun contenu : un plan n'a ici que son
 * identifiant, sa conversation, son expiration et son nombre d'actions (le détail est chiffré, jamais lu).
 * Requêtes bornées : deux comptages et une liste de 20 lignes au plus, filtrées par utilisateur ET org.
 */
export async function planSummary(ctx: ServiceCtx, scope: { userId: string; orgId: string }): Promise<PlanSummary> {
    const base = { userId: scope.userId, orgId: scope.orgId };
    const toValidateWhere = { ...base, status: 'proposed', expiresAt: { gt: ctx.now } };
    const [toValidate, inProgress, rows] = await Promise.all([
        ctx.db.aiActionPlan.count({ where: toValidateWhere }),
        ctx.db.aiActionPlan.count({ where: { ...base, status: { in: ['accepted', 'executing'] } } }),
        ctx.db.aiActionPlan.findMany({
            where: toValidateWhere,
            select: { id: true, sessionId: true, expiresAt: true, actionCount: true },
            orderBy: { expiresAt: 'asc' },
            take: PLAN_SUMMARY_PENDING_LIMIT,
        }),
    ]);
    return {
        toValidate,
        inProgress,
        pending: rows.map((r) => ({
            id: r.id,
            conversationId: r.sessionId,
            expiresAt: r.expiresAt.toISOString(),
            actionCount: r.actionCount,
        })),
    };
}

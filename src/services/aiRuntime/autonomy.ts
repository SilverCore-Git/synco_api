import { err, ok, type Result, type ServiceCtx } from './conversationResult.js';

/**
 * Conditions `auto` côté API (synco_ai_runtime/docs/plan/12 §10.4). Une délégation est autonome quand son
 * mandat est v2 avec `mode = auto` ; l'API relit ces deux colonnes en base (stockées au dépôt), jamais le
 * corps d'une requête. Le runtime, lui, se fie au mandat VÉRIFIÉ : ces colonnes ne servent qu'à refuser
 * côté serveur (second verrou et routes `rt1`).
 */
export interface DelegationModeRow {
    mandateVersion: number;
    mode: string;
}

export const isAutoDelegation = (d: DelegationModeRow): boolean => d.mandateVersion === 2 && d.mode === 'auto';

/** « Autorisé et activé » (12 §11.2). */
export async function isAutonomyPermitted(ctx: ServiceCtx, orgId: string, userId: string): Promise<boolean> {
    const decision = await ctx.deps.isFeatureAllowed(orgId, userId, 'autonomous_mode');
    return decision.allowed && decision.enabled;
}

/**
 * Condition des routes `rt1` : délégation `auto` (sinon `403 autonomy_required`) ET fonctionnalité
 * `autonomous_mode` autorisée et activée (sinon `403 feature_not_allowed`). La délégation est relue en base.
 */
export async function checkAutonomy(ctx: ServiceCtx, delegationId: string, orgId: string, userId: string): Promise<Result<null>> {
    const d = await ctx.db.aiRuntimeDelegation.findFirst({
        where: { id: delegationId, orgId, userId },
        select: { mandateVersion: true, mode: true },
    });
    if (!d || !isAutoDelegation(d)) return err('autonomy_required');
    if (!(await isAutonomyPermitted(ctx, orgId, userId))) return err('feature_not_allowed');
    return ok(null);
}

import { errorTag, type ServiceCtx } from './conversationResult.js';
import { DEFAULT_ORG_RUNTIME_LIMITS, RUNTIME_WAIT_TIMEOUT_MIN_SECS, type OrgRuntimeLimits } from './runtimePolicyContract.js';

/**
 * Délais d'attente de l'org (09 §3) : `aiConfig.runtime.limits` normalisé par `readPolicy`
 * (entier ≥ 1, jamais au-delà du défaut de 7 jours). Politique illisible : défaut, jamais plus long.
 */
export async function orgWaitLimits(ctx: ServiceCtx, orgId: string): Promise<Pick<OrgRuntimeLimits, 'confirmationTimeoutSecs' | 'keyTimeoutSecs'>> {
    try {
        const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { activeModules: true } });
        const modules = (org?.activeModules ?? {}) as Record<string, unknown>;
        const { limits } = await ctx.deps.readPolicy(modules.aiConfig);
        // Bornes réappliquées ici (Q19, L03d) : jamais sous 1 h ni au-delà de 7 jours, quelle que soit la
        // valeur lue (ancienne valeur en base, lecteur de politique remplacé).
        const clamp = (v: number, max: number) => Math.max(RUNTIME_WAIT_TIMEOUT_MIN_SECS, Math.min(v, max));
        return {
            confirmationTimeoutSecs: clamp(limits.confirmationTimeoutSecs, DEFAULT_ORG_RUNTIME_LIMITS.confirmationTimeoutSecs),
            keyTimeoutSecs: clamp(limits.keyTimeoutSecs, DEFAULT_ORG_RUNTIME_LIMITS.keyTimeoutSecs),
        };
    } catch (error) {
        console.error('[aiRuntimeMaintenance] délais de l’org illisibles, défaut appliqué:', errorTag(error));
        return DEFAULT_ORG_RUNTIME_LIMITS;
    }
}


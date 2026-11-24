import { isHiddenFromRuntime, requiresConfirmation, type RuntimeToolSpec as ToolSpec } from '@/services/ai/toolSpec.js';
import { err, ok, type Result, type ServiceCtx } from './conversationResult.js';
import type { RuntimeToolPolicy } from './runtimePolicyContract.js';
import { beginAgentAction, finishAgentAction, type ServerCallInput } from './actionPlanExec.js';
import type { PlanRef } from './actionPlanSchemas.js';

/**
 * Outils `server` pour le runtime (04 §5) : même manifeste que `GET /api/orgs/:orgId/ai/tools` et
 * même exécution que `POST /api/orgs/:orgId/ai/tools/:name/execute` (aiChat.ts) — mêmes services,
 * donc exactement les permissions de l'utilisateur.
 */

export { buildToolManifest, type ToolManifestEntry } from '@/services/ai/toolManifest.js';

export type ToolOutcome = { ok: true; data: unknown } | { ok: false; status: number; message: string };

export interface ToolLease {
    sessionId: string;
    authId: string;
    runtimeId: string;
    leaseEpoch: number;
}

/**
 * Conditions communes à toute action d'outil faite pour le runtime (outils `server` de 04 §5, et
 * actions des outils du worker qui passent par une route dédiée : `create_thread` →
 * `POST /e2ee/threads`, `create_file` → `POST /e2ee/cdn/uploads`) :
 *   1. module IA actif dans l'org (`ai_disabled`) ;
 *   2. D5 : un outil `deny` dans la politique de l'org n'est jamais exécuté, même si le worker
 *      l'ignore (`tool_denied_by_policy`) ; `ask` reste du ressort du worker ;
 *   3. canal runtime : seul le worker qui détient le bail courant fait agir l'utilisateur (07 §4,
 *      `lease_conflict`).
 * Rend la table `toolPolicy` de l'org (la politique effective d'un outil sert au verrou des plans, 12 §8.4).
 */
export async function checkToolGate(
    ctx: ServiceCtx,
    orgId: string,
    name: string,
    lease?: ToolLease,
): Promise<Result<{ toolPolicy: Readonly<Record<string, RuntimeToolPolicy>> }>> {
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    const features = Array.isArray(org?.features) ? (org.features as unknown[]) : [];
    const modules = (org?.activeModules ?? {}) as Record<string, unknown>;
    if (!org || !features.includes('ai') || modules.ai !== true) return err('ai_disabled');

    const policy = await ctx.deps.readPolicy(modules.aiConfig);
    if (policy.toolPolicy[name] === 'deny') return err('tool_denied_by_policy');

    if (lease) {
        const held = await ctx.db.aiChatSession.findFirst({
            where: {
                id: lease.sessionId,
                regime: 'runtime',
                leaseHolder: lease.runtimeId,
                leaseEpoch: lease.leaseEpoch,
                leaseExpiresAt: { gt: ctx.now },
            },
            select: { id: true },
        });
        if (!held) return err('lease_conflict');
    }
    return ok({ toolPolicy: policy.toolPolicy });
}

/**
 * Politique effective d'un outil (12 §2, règle du worker) : `toolPolicy[name]` de l'org si présent, sinon `ask` pour un
 * outil `mutating`, `auto` sinon. Un outil interactif reste hors plan. Spécification inconnue : `ask` (défaut sûr).
 */
export function effectiveToolPolicy(
    toolPolicy: Readonly<Record<string, RuntimeToolPolicy>>,
    name: string,
    spec: Pick<ToolSpec, 'mutating' | 'interactive' | 'risk' | 'defaultPolicy' | 'sensitiveAutoAllowed'> | undefined,
): RuntimeToolPolicy {
    const configured = toolPolicy[name];
    // Outil inconnu : jamais `auto` effectif (un `auto` en base pour un outil retiré ou exclu est lu `ask`).
    if (spec === undefined) return configured === 'deny' ? 'deny' : 'ask';
    const confirm = requiresConfirmation(spec);
    // PC86, 12 §4.1 règle 2 : un `auto` sur un outil sensible (écrit avant le garde-fou, ou outil devenu sensible) est lu `ask`.
    if (configured === 'auto' && confirm) return 'ask';
    if (configured) return configured;
    if (spec.interactive) return 'auto';
    if (confirm) return 'ask';
    // PC89 : un geste personnel (R2p) est `mutating` mais `auto` par défaut ; web_search/web_fetch : exception explicite.
    if (spec.defaultPolicy === 'auto') return 'auto';
    return spec.mutating ? 'ask' : 'auto';
}

export interface PlanCall {
    plan?: PlanRef;
    argsRefs?: Record<string, string>;
    refs?: Record<string, string>;
}

/**
 * `userId` et `orgId` viennent de l'autorisation, jamais du corps. Le résultat (ou l'erreur métier
 * destinée au modèle) est renvoyé en clair au runtime ; le worker le chiffre avant de l'enregistrer.
 *
 * Plans d'action (12 §8.4) : un outil dont la politique effective est `ask` (hors outils interactifs) exige
 * `plan: { planId, n }` et passe par le verrou `action_not_accepted` ; un `plan` fourni pour un outil `auto` est
 * contrôlé de la même façon. L'action passe `executing` puis `done` / `failed` dans la même requête, sa sortie
 * (`data.id` quand c'est un identifiant) est enregistrée par l'API (12 §8.5). Un appel interrompu laisse
 * `unknown_outcome`, jamais relancé.
 */
export async function executeServerTool(
    ctx: ServiceCtx,
    orgId: string,
    userId: string,
    name: string,
    args: unknown,
    lease?: ToolLease,
    planCall: PlanCall = {},
): Promise<Result<ToolOutcome>> {
    const gate = await checkToolGate(ctx, orgId, name, lease);
    if (!gate.ok) return gate;

    const perm = await ctx.deps.getPermission(userId, { orgId });
    if (!perm) return err('forbidden');

    const spec = await ctx.deps.getToolSpec(name);
    if (!spec || spec.category !== 'server' || !spec.execute) return err('not_found');
    // EX-13 et outils d'appareil : `device_only` n'existe pas pour le runtime.
    if (isHiddenFromRuntime(spec)) return err('not_found');
    const denied = new Set(Object.entries(gate.value.toolPolicy).filter(([, v]) => v === 'deny').map(([k]) => k));

    const needsPlan = !spec.interactive && effectiveToolPolicy(gate.value.toolPolicy, name, spec) === 'ask';
    if (!planCall.plan) {
        if (needsPlan) return err('action_not_accepted');
        // `argsRefs` / `refs` n'ont de sens que dans un plan.
        if (planCall.argsRefs !== undefined || planCall.refs !== undefined) return err('invalid_body');
        const result = await spec.execute({ orgId, userId, args: args ?? {}, runtime: true, denied });
        if (!result.ok) return ok({ ok: false, status: result.status, message: result.error });
        return ok({ ok: true, data: result.data });
    }

    // Plan : le runtime est le seul appelant (le bail a été vérifié par la porte), l'autorisation donne la session.
    if (!lease) return err('action_not_accepted');
    const rawArgs = args ?? {};
    if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return err('invalid_body');
    const callArgs = rawArgs as Record<string, unknown>;
    if (planCall.refs && Object.keys(planCall.refs).some((k) => Object.prototype.hasOwnProperty.call(callArgs, k))) return err('invalid_body');
    const call: ServerCallInput = { tool: name, args: callArgs, argsRefs: planCall.argsRefs, refs: planCall.refs };
    const locked = await beginAgentAction(ctx, { sessionId: lease.sessionId, userId, orgId, authId: lease.authId, runtimeId: lease.runtimeId }, planCall.plan, 'server_call', call);
    if (!locked.ok) return locked;

    let result: Awaited<ReturnType<NonNullable<ToolSpec['execute']>>>;
    try {
        result = await spec.execute({ orgId, userId, args: locked.value.effectiveArgs, runtime: true, denied });
    } catch (error) {
        // Exécution interrompue : issue inconnue, jamais relancée (08 §5).
        await finishAgentAction(ctx, locked.value, { state: 'unknown_outcome' });
        throw error;
    }
    if (!result.ok) {
        await finishAgentAction(ctx, locked.value, { state: 'failed' });
        return ok({ ok: false, status: result.status, message: result.error });
    }
    const data = result.data;
    const id = typeof data === 'object' && data !== null && typeof (data as { id?: unknown }).id === 'string' ? (data as { id: string }).id : undefined;
    await finishAgentAction(ctx, locked.value, { state: 'done', output: id === undefined ? null : { id } });
    return ok({ ok: true, data });
}

import { z } from 'zod';
import type { ToolSpec } from '@/services/ai/toolRegistry.js';
import { err, ok, type Result, type ServiceCtx } from './conversationResult.js';

/**
 * Outils `server` pour le runtime (04 §5) : même manifeste que `GET /api/orgs/:orgId/ai/tools` et
 * même exécution que `POST /api/orgs/:orgId/ai/tools/:name/execute` (aiChat.ts) — mêmes services,
 * donc exactement les permissions de l'utilisateur.
 */

export interface ToolManifestEntry {
    name: string;
    description: string;
    category: ToolSpec['category'];
    mutating: boolean;
    interactive: boolean;
    parameters: unknown;
}

export function buildToolManifest(tools: readonly ToolSpec[]): ToolManifestEntry[] {
    return tools.map(({ name, description, category, mutating, interactive, parameters }) => ({
        name,
        description,
        category,
        mutating,
        interactive: !!interactive,
        parameters: z.toJSONSchema(parameters),
    }));
}

export type ToolOutcome = { ok: true; data: unknown } | { ok: false; status: number; message: string };

/**
 * `userId` et `orgId` viennent de l'autorisation, jamais du corps. Le résultat (ou l'erreur métier
 * destinée au modèle) est renvoyé en clair au runtime ; le worker le chiffre avant de l'enregistrer.
 */
export async function executeServerTool(
    ctx: ServiceCtx,
    orgId: string,
    userId: string,
    name: string,
    args: unknown,
    lease?: { sessionId: string; runtimeId: string; leaseEpoch: number },
): Promise<Result<ToolOutcome>> {
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    const features = Array.isArray(org?.features) ? (org.features as unknown[]) : [];
    const modules = (org?.activeModules ?? {}) as Record<string, unknown>;
    if (!org || !features.includes('ai') || modules.ai !== true) return err('ai_disabled');

    // D5 appliquée aussi par l'API : un outil `deny` n'est jamais exécuté, même si le worker l'ignore.
    const policy = await ctx.deps.readPolicy(modules.aiConfig);
    if (policy.toolPolicy[name] === 'deny') return err('tool_denied_by_policy');

    // Canal runtime : seul le worker qui détient le bail courant fait agir l'utilisateur (07 §4).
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

    const perm = await ctx.deps.getPermission(userId, { orgId });
    if (!perm) return err('forbidden');

    const spec = await ctx.deps.getToolSpec(name);
    if (!spec || spec.category !== 'server' || !spec.execute) return err('not_found');

    const result = await spec.execute({ orgId, userId, args: args ?? {} });
    if (!result.ok) return ok({ ok: false, status: result.status, message: result.error });
    return ok({ ok: true, data: result.data });
}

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
): Promise<Result<ToolOutcome>> {
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    const features = Array.isArray(org?.features) ? (org.features as unknown[]) : [];
    const modules = (org?.activeModules ?? {}) as Record<string, unknown>;
    if (!org || !features.includes('ai') || modules.ai !== true) return err('ai_disabled');

    const perm = await ctx.deps.getPermission(userId, { orgId });
    if (!perm) return err('forbidden');

    const spec = await ctx.deps.getToolSpec(name);
    if (!spec || spec.category !== 'server' || !spec.execute) return err('not_found');

    const result = await spec.execute({ orgId, userId, args: args ?? {} });
    if (!result.ok) return ok({ ok: false, status: result.status, message: result.error });
    return ok({ ok: true, data: result.data });
}

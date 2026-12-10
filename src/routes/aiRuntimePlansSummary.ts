import { Router, type Request, type Response } from 'express';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { planSummary } from '@/services/aiRuntime/planSummary.js';

/**
 * `GET /api/orgs/:orgId/ai/plans/summary` (L13b) : compteurs des plans de l'utilisateur dans l'org et liste courte des
 * plans à valider ({ id, conversationId, expiresAt, actionCount }). Jamais de contenu. Garde de membre : celle d'aiChat
 * (montage juste après `/api/orgs/:orgId/ai`, cf. aiRuntimeMounts.ts).
 */
export function createAiRuntimePlansSummaryRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });
    router.get('/summary', async (req: Request, res: Response) => {
        try {
            const ctx = await makeCtx(deps);
            res.json(await planSummary(ctx, { userId: req.user!.sub, orgId: String(req.params.orgId) }));
        } catch (error) {
            console.error('[aiRuntimePlansSummary] GET /summary:', errorTag(error));
            if (!res.headersSent) res.status(500).json({ error: 'internal' });
        }
    });
    return router;
}

export default createAiRuntimePlansSummaryRouter();

import type { Request, Response, Router } from 'express';
import { claimPlan, decidePlan, getDevicePhaseResults, getPlanView, progressAction, stopPlan, type UserScope } from '@/services/aiRuntime/actionPlanService.js';
import { claimSchema, decisionSchema, progressSchema, stopSchema } from '@/services/aiRuntime/actionPlanSchemas.js';
import type { ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { ID_PATTERN } from '@/services/aiRuntime/conversationValidation.js';

/**
 * Plans d'action, côté utilisateur (synco_ai_runtime/docs/plan/12 §12.1). Montées par `aiRuntimeSessions.ts` sous
 * `/api/orgs/:orgId/ai/sessions/:sessionId` (après `checkOrgMember` d'aiSessions). PROPRIÉTAIRE seulement : la
 * conversation, le plan, l'utilisateur et l'org sont croisés dans chaque requête (service) ; un plan d'un autre
 * membre ou d'une autre conversation répond 404. Débit : compteur « mode runtime » des routes utilisateur
 * (120 / min, runtimeHttpPolicy.ts).
 *
 *   GET  /plans/:planId            → 200 PlanView
 *   GET  /plans/:planId/device-results → 200 { results: [{ phase, value }] } (plan_result scellés déjà déposés, reprise)
 *   POST /plans/:planId/decision   → 200 PlanView   { decision: 'accept', accepted: [n…] } | { decision: 'reject', reason? }
 *   POST /plans/:planId/claim      → 200 { phase, claimExpiresAt }   { deviceId, phase }
 *   POST /plans/:planId/progress   → 200 PlanView   { deviceId, n, state: 'executing' | 'done' | 'failed' }
 *   POST /plans/:planId/stop       → 200 PlanView   {}
 *
 * Le dépôt de `plan_result` passe par `POST /inbox` (aiRuntimeSessions.ts).
 */
export function registerPlanRoutes(router: Router, deps: ConversationDeps): void {
    const scope = (req: Request): UserScope => ({
        userId: req.user!.sub,
        orgId: String(req.params.orgId),
        sessionId: String(req.params.sessionId),
    });
    const planIdOf = (req: Request): string | null => {
        const id = String(req.params.planId);
        return ID_PATTERN.test(id) ? id : null;
    };
    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[aiRuntimePlans] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    router.get('/plans/:planId', async (req: Request, res: Response) => {
        try {
            const planId = planIdOf(req);
            if (!planId) return sendL03Error(res, 'not_found');
            const r = await getPlanView(await makeCtx(deps), scope(req), planId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /plans/:planId', error);
        }
    });

    router.get('/plans/:planId/device-results', async (req: Request, res: Response) => {
        try {
            const planId = planIdOf(req);
            if (!planId) return sendL03Error(res, 'not_found');
            const r = await getDevicePhaseResults(await makeCtx(deps), scope(req), planId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json({ results: r.value });
        } catch (error) {
            fail(res, 'GET /plans/:planId/device-results', error);
        }
    });

    router.post('/plans/:planId/decision', async (req: Request, res: Response) => {
        try {
            const planId = planIdOf(req);
            if (!planId) return sendL03Error(res, 'not_found');
            const body = decisionSchema.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await decidePlan(await makeCtx(deps), scope(req), planId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /plans/:planId/decision', error);
        }
    });

    router.post('/plans/:planId/claim', async (req: Request, res: Response) => {
        try {
            const planId = planIdOf(req);
            if (!planId) return sendL03Error(res, 'not_found');
            const body = claimSchema.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await claimPlan(await makeCtx(deps), scope(req), planId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /plans/:planId/claim', error);
        }
    });

    router.post('/plans/:planId/progress', async (req: Request, res: Response) => {
        try {
            const planId = planIdOf(req);
            if (!planId) return sendL03Error(res, 'not_found');
            const body = progressSchema.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await progressAction(await makeCtx(deps), scope(req), planId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /plans/:planId/progress', error);
        }
    });

    router.post('/plans/:planId/stop', async (req: Request, res: Response) => {
        try {
            const planId = planIdOf(req);
            if (!planId) return sendL03Error(res, 'not_found');
            if (!stopSchema.safeParse(req.body ?? {}).success) return sendL03Error(res, 'invalid_body');
            const r = await stopPlan(await makeCtx(deps), scope(req), planId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /plans/:planId/stop', error);
        }
    });
}

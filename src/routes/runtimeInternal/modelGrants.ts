import { Router, type Request, type Response } from 'express';
import { errorTag, makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { getRuntimeContext, getSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuthContract.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { loadAuthorizedConversation } from '@/services/aiRuntime/conversationLease.js';
import { readOrgAiConfig } from '@/services/aiRuntime/featurePolicy.js';
import { GrantError, consumeGrant, listForRuntime } from '@/services/ai/modelGrants.js';

/**
 * Canal interne `/api/runtime/v1` — Accords de modèle (04 §4, 15 §6.6, 07 §14, PC140, PC151). LECTURE SEULE : le runtime
 * ne crée, ne modifie ni ne supprime jamais un accord (seul l'appareil écrit, routes utilisateur de aiModelGrants.ts).
 *
 *   GET  /conversations/:sessionId/model-grants               S+A  ?provider&modelId → { grants: [{ id, provider, modelId, scope,
 *                                                                  sessionId, userId }] } (non consommés : ceux de la conversation
 *                                                                  et les `always` du propriétaire, dans l'org, encore dans la liste
 *                                                                  de l'admin ; `sessionId` nul pour `always`). Le superviseur
 *                                                                  recompare la portée et refuse un accord sans `userId`.
 *   POST /conversations/:sessionId/model-grants/:id/consume   S+A  `once` : consommé une fois → 200 ; 409 grant_consumed ; 404
 */

const ID = /^[A-Za-z0-9_:.@+-]{1,200}$/;

export function createRuntimeModelGrantsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const fail = (res: Response, route: string, error: unknown): void => {
        if (error instanceof GrantError) {
            if (error.code === 'not_found') return sendRuntimeError(res, 'not_found');
            res.status(error.status).json({ error: error.code });
            return;
        }
        console.error(`[runtime] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    const authorized = async (req: Request, res: Response) => {
        const ctx = await makeCtx(deps);
        const conv = await loadAuthorizedConversation(ctx, getRuntimeContext(req), getSessionAuthorization(req), String(req.params.sessionId));
        if (!conv.ok) {
            sendL03Error(res, conv.code);
            return null;
        }
        return { ctx, session: { id: conv.value.session.id, orgId: conv.value.session.orgId, userId: conv.value.session.userId } };
    };

    router.get('/conversations/:sessionId/model-grants', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorized(req, res);
            if (!a) return;
            const one = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : undefined);
            if ((req.query.provider !== undefined && !one(req.query.provider)) || (req.query.modelId !== undefined && !one(req.query.modelId))) {
                return sendRuntimeError(res, 'invalid_body');
            }
            const aiConfig = await readOrgAiConfig(a.ctx.db, a.session.orgId);
            const grants = await listForRuntime(a.ctx.db, aiConfig, a.session, { provider: one(req.query.provider), modelId: one(req.query.modelId) });
            res.json({ grants });
        } catch (error) {
            fail(res, 'GET /conversations/:sessionId/model-grants', error);
        }
    });

    router.post('/conversations/:sessionId/model-grants/:id/consume', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorized(req, res);
            if (!a) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return sendRuntimeError(res, 'not_found');
            const aiConfig = await readOrgAiConfig(a.ctx.db, a.session.orgId);
            await consumeGrant(a.ctx.db, aiConfig, a.session, id, a.ctx.now);
            res.json({ ok: true });
        } catch (error) {
            fail(res, 'POST /conversations/:sessionId/model-grants/:id/consume', error);
        }
    });

    return router;
}

export default createRuntimeModelGrantsRouter();

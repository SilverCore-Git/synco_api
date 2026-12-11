import { Router, type Request, type Response } from 'express';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { registerPlanRoutes } from './aiRuntimePlans.js';
import { registerArtifactRoutes } from './aiRuntimeArtifacts.js';
import { depositInbox } from '@/services/aiRuntime/actionPlanService.js';
import { switchToLocal, switchToRuntime, switchToRuntimeSchema, upgradeConversationEnvelope, upgradeEnvelopeSchema } from '@/services/aiRuntime/conversationLifecycle.js';
import { ID_PATTERN, inboxFrameSchema } from '@/services/aiRuntime/conversationValidation.js';
import { inboxDepositLimiter } from '@/services/aiRuntime/conversationRateLimit.js';

/**
 * Conversation en mode runtime, côté utilisateur (synco_ai_runtime/docs/plan/03 §6, 04 §5, 05 §6.2, 08).
 *
 * Monté sur `/api/orgs/:orgId/ai/sessions/:sessionId` par aiRuntimeMounts.ts (après aiSessionsRouter,
 * dont la garde `checkOrgMember` — membre + `features` contient `ai` — s'applique déjà). Gardes au
 * niveau des routes ; PROPRIÉTAIRE seulement : une conversation d'un autre membre répond 404.
 *
 *   GET    /key                 → { encryptedKey, version, creatorId, commitment, signature } (CK scellée, 03 §6.2)
 *   PUT    /key/envelope        → 200 { envelopeCtxVersion: 2 } (L00h, 14 §8.4) · 409 envelope_exists
 *   POST   /switch-to-runtime   → 200 { sessionId, regime, status, rev, runtimeId, authId, encryptionScheme, expiresAt }
 *   POST   /switch-to-local     → 200 { sessionId, regime: 'client', status: 'idle' }
 *   POST   /inbox               → 201 (nouveau) | 200 (doublon) { id, status } — trame de 05 §6.2 ({ t, … }), `plan_result` compris
 *   /plans/…                    → plans d'action (aiRuntimePlans.ts, 12 §12.1)
 *
 * Erreurs `{ error: <code> }` : not_found 404, invalid_body 400, already_runtime 409,
 * not_runtime 409, session_busy 409, encryption_scheme_conflict 409, rev_conflict 409,
 * runtime_unavailable 409, delegation_not_allowed 403, delegation_expired/revoked 403,
 * ai_disabled 403, inbox_full 429, rate_limited 429.
 */
export function createAiRuntimeSessionsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const ids = (req: Request) => ({
        userId: req.user!.sub,
        orgId: String(req.params.orgId),
        sessionId: String(req.params.sessionId),
    });

    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[aiRuntimeSessions] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    router.get('/key', async (req: Request, res: Response) => {
        try {
            const { userId, orgId, sessionId } = ids(req);
            const ctx = await makeCtx(deps);
            const session = await ctx.db.aiChatSession.findFirst({ where: { id: sessionId, userId, orgId }, select: { id: true } });
            if (!session) return sendL03Error(res, 'not_found');
            const key = await ctx.db.aiConversationKey.findFirst({
                where: { sessionId, userId },
                orderBy: { version: 'desc' },
                select: { encryptedKey: true, version: true, creatorId: true, commitment: true, signature: true, envelopeCtxVersion: true },
            });
            if (!key) return sendL03Error(res, 'not_found');
            res.json(key);
        } catch (error) {
            fail(res, 'GET /key', error);
        }
    });

    // L00h (docs/plan/14 §8.4) : mise à niveau de l'enveloppe d'une CK ancienne vers le contexte v2.
    router.put('/key/envelope', async (req: Request, res: Response) => {
        try {
            const { userId, orgId, sessionId } = ids(req);
            const body = upgradeEnvelopeSchema.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await upgradeConversationEnvelope(await makeCtx(deps), userId, orgId, sessionId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'PUT /key/envelope', error);
        }
    });

    router.post('/switch-to-runtime', async (req: Request, res: Response) => {
        try {
            const { userId, orgId, sessionId } = ids(req);
            if (!ID_PATTERN.test(sessionId)) return sendL03Error(res, 'invalid_body');
            const body = switchToRuntimeSchema.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const r = await switchToRuntime(ctx, userId, orgId, sessionId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /switch-to-runtime', error);
        }
    });

    router.post('/switch-to-local', async (req: Request, res: Response) => {
        try {
            const { userId, orgId, sessionId } = ids(req);
            const ctx = await makeCtx(deps);
            const r = await switchToLocal(ctx, userId, orgId, sessionId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /switch-to-local', error);
        }
    });

    router.post('/inbox', async (req: Request, res: Response) => {
        try {
            const { userId, orgId, sessionId } = ids(req);
            const frame = inboxFrameSchema.safeParse(req.body);
            if (!frame.success) return sendL03Error(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const session = await ctx.db.aiChatSession.findFirst({
                where: { id: sessionId, userId, orgId },
                select: { id: true, userId: true, orgId: true, regime: true },
            });
            if (!session) return sendL03Error(res, 'not_found');
            if (session.regime !== 'runtime') return sendL03Error(res, 'not_runtime');
            if (!inboxDepositLimiter.take(`api:${sessionId}`, ctx.now.getTime())) return sendL03Error(res, 'rate_limited');
            const r = await depositInbox(ctx, session, frame.data, 'api');
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(r.value.duplicate ? 200 : 201).json({ id: r.value.id, status: r.value.status });
        } catch (error) {
            fail(res, 'POST /inbox', error);
        }
    });

    // Plans d'action (12 §12.1) : GET plan, decision, claim, progress, stop.
    registerPlanRoutes(router, deps);

    // Artefacts (13 §5.2) : liste et lecture, propriétaire seulement.
    registerArtifactRoutes(router, deps);

    return router;
}

export default createAiRuntimeSessionsRouter();

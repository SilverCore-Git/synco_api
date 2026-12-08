import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { readOrgAiConfig } from '@/services/aiRuntime/featurePolicy.js';
import { GrantError, createGrant, deleteSessionGrant, listAlways, listSessionGrants, revokeAlways } from '@/services/ai/modelGrants.js';

/**
 * Accords « autre fournisseur ou modèle pour une sous-tâche » (synco_ai_runtime/docs/plan/15 §6.6, 07 §14, PC140, PC151).
 * Routes UTILISATEUR : c'est l'appareil qui écrit un accord, jamais le runtime (voir runtimeInternal/modelGrants.ts, lecture seule).
 *
 * Monté sur `/api/orgs/:orgId/ai` (aiRuntimeMounts.ts, après le garde d'appartenance d'aiChat.ts) :
 *
 *   POST   /sessions/:sessionId/model-grants       propriétaire de la conversation { provider, modelId, scope, toolCallId } → 201 { id }
 *   GET    /sessions/:sessionId/model-grants       propriétaire : accords once/conversation de la conversation → { grants } (L20 SR5)
 *   DELETE /sessions/:sessionId/model-grants/:id   propriétaire → 204
 *   GET    /model-grants                           l'utilisateur : ses accords `always` dans l'org → { grants }
 *   DELETE /model-grants/:id                       l'utilisateur : révocation d'un accord `always` → 204
 */

const ID = /^[A-Za-z0-9_:.@+-]{1,200}$/;
const createBody = z.object({
    provider: z.string().max(32),
    modelId: z.string().min(1).max(512),
    scope: z.enum(['once', 'conversation', 'always']),
    toolCallId: z.string().regex(ID),
}).strict();

export function createAiModelGrantsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });
    const orgOf = (req: Request): string => String(req.params.orgId);
    const userOf = (req: Request): string => req.user!.sub;

    const fail = (res: Response, route: string, error: unknown): void => {
        if (error instanceof GrantError) {
            res.status(error.status).json({ error: error.code });
            return;
        }
        console.error(`[aiModelGrants] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    const member = async (req: Request, res: Response): Promise<boolean> => {
        const perm = await deps.getPermission(userOf(req), { orgId: orgOf(req) });
        if (!perm) res.status(403).json({ error: 'forbidden' });
        return !!perm;
    };

    router.post('/sessions/:sessionId/model-grants', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const sessionId = String(req.params.sessionId);
            if (!ID.test(sessionId)) return void res.status(404).json({ error: 'not_found' });
            const body = createBody.safeParse(req.body);
            if (!body.success) return void res.status(400).json({ error: 'invalid_body' });
            const db = await deps.db();
            // Seul le propriétaire de la conversation décide pour ses données.
            const session = await db.aiChatSession.findFirst({
                where: { id: sessionId, userId: userOf(req), orgId: orgOf(req) },
                select: { id: true, orgId: true, userId: true },
            });
            if (!session) return void res.status(404).json({ error: 'not_found' });
            const created = await createGrant(db, await readOrgAiConfig(db, orgOf(req)), session, body.data);
            res.status(201).json(created);
        } catch (error) {
            fail(res, 'POST /sessions/:sessionId/model-grants', error);
        }
    });

    router.get('/sessions/:sessionId/model-grants', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const sessionId = String(req.params.sessionId);
            if (!ID.test(sessionId)) return void res.status(404).json({ error: 'not_found' });
            const db = await deps.db();
            // Propriétaire seulement : la conversation d'un autre membre répond comme une conversation inconnue.
            const session = await db.aiChatSession.findFirst({
                where: { id: sessionId, userId: userOf(req), orgId: orgOf(req) },
                select: { id: true, orgId: true, userId: true },
            });
            if (!session) return void res.status(404).json({ error: 'not_found' });
            res.json({ grants: await listSessionGrants(db, session) });
        } catch (error) {
            fail(res, 'GET /sessions/:sessionId/model-grants', error);
        }
    });

    router.delete('/sessions/:sessionId/model-grants/:id', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const sessionId = String(req.params.sessionId);
            const id = String(req.params.id);
            if (!ID.test(sessionId) || !ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            await deleteSessionGrant(await deps.db(), { id: sessionId, orgId: orgOf(req), userId: userOf(req) }, id);
            res.status(204).end();
        } catch (error) {
            fail(res, 'DELETE /sessions/:sessionId/model-grants/:id', error);
        }
    });

    router.get('/model-grants', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const db = await deps.db();
            res.json({ grants: await listAlways(db, await readOrgAiConfig(db, orgOf(req)), orgOf(req), userOf(req)) });
        } catch (error) {
            fail(res, 'GET /model-grants', error);
        }
    });

    router.delete('/model-grants/:id', async (req, res) => {
        try {
            if (!(await member(req, res))) return;
            const id = String(req.params.id);
            if (!ID.test(id)) return void res.status(404).json({ error: 'not_found' });
            await revokeAlways(await deps.db(), orgOf(req), userOf(req), id);
            res.status(204).end();
        } catch (error) {
            fail(res, 'DELETE /model-grants/:id', error);
        }
    });

    return router;
}

export default createAiModelGrantsRouter();

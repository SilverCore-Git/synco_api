import { Router, type Request, type Response } from 'express';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { z } from 'zod';
import { getRuntimeContext, getSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuthContract.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { loadAuthorizedConversation } from '@/services/aiRuntime/conversationLease.js';
import { listMemberKeys, readThreadMessages, readWorkspaceSearchIndex } from '@/services/aiRuntime/conversationE2ee.js';
import { ID_PATTERN } from '@/services/aiRuntime/conversationValidation.js';

/**
 * Canal interne `/api/runtime/v1` — Données E2EE de l'org dans le périmètre de la délégation (04 §4.3).
 * Jamais de DM, de support ni d'autre org : ces routes n'existent pas.
 *
 * Toutes S+A : second verrou de L02, puis contrôle métier de l'autorisation, puis contrôles de
 * périmètre (conversationE2ee.ts).
 *
 *   GET    /e2ee/threads/:threadId/messages                 S+A  messages chiffrés d'un salon (?before=<messageId>&limit=≤100)
 *   GET    /e2ee/search-index/workspace/:workspaceId        S+A  index chiffrés, sans threadKeys
 *   GET    /e2ee/members/keys                               S+A  clés publiques des membres de l'org
 *
 * NON IMPLÉMENTÉES par L03 (remontées à l'orchestrateur) : `POST /e2ee/threads` et
 * `POST /e2ee/cdn/uploads`. La logique métier de création de salon (threads.ts) et d'ouverture
 * d'envoi CDN (cdnTransferRoutes.ts) vit dans des routes hors du périmètre de L03 : la réutiliser
 * exige d'abord de l'extraire en service (« mêmes services que la route HTTP », 04 §4.3). Tant que
 * ce n'est pas fait, ces chemins répondent 404 `not_found` (fin de chaîne du canal).
 */

const messagesQuerySchema = z.object({
    before: z.string().regex(ID_PATTERN).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
});

export function createRuntimeE2eeRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const authorize = async (req: Request, res: Response) => {
        const ctx = await makeCtx(deps);
        const conv = await loadAuthorizedConversation(ctx, getRuntimeContext(req), getSessionAuthorization(req));
        if (!conv.ok) {
            sendL03Error(res, conv.code);
            return null;
        }
        return { ctx, conv: conv.value };
    };

    router.get('/e2ee/threads/:threadId/messages', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const threadId = String(req.params.threadId);
            const query = messagesQuerySchema.safeParse(req.query);
            if (!ID_PATTERN.test(threadId) || !query.success) return sendRuntimeError(res, 'invalid_body');
            const r = await readThreadMessages(a.ctx, a.conv, threadId, query.data.before, query.data.limit ?? 50);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/threads/:threadId/messages:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/e2ee/search-index/workspace/:workspaceId', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const workspaceId = String(req.params.workspaceId);
            if (!ID_PATTERN.test(workspaceId)) return sendRuntimeError(res, 'invalid_body');
            const r = await readWorkspaceSearchIndex(a.ctx, a.conv, workspaceId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/search-index/workspace/:workspaceId:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/e2ee/members/keys', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            res.json({ members: await listMemberKeys(a.ctx, a.conv.session.orgId) });
        } catch (error) {
            console.error('[runtime] GET /e2ee/members/keys:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createRuntimeE2eeRouter();

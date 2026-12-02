import { Router, type Request, type Response } from 'express';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { getRuntimeContext, getSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuthContract.js';
import { loadAuthorizedConversation } from '@/services/aiRuntime/conversationLease.js';
import { memoryCursorSchema } from '@/services/ai/memory/memoryContract.js';
import { listEntriesForRuntime } from '@/services/ai/memory/memoryService.js';

/**
 * Canal interne `/api/runtime/v1` — LECTURE de la mémoire par le worker parent (synco_ai_runtime/docs/plan/07 §12, 04 §4.2).
 *
 *   GET /conversations/:sessionId/memory?cursor   S+A  souvenirs du PROPRIÉTAIRE de la conversation dans son org
 *                                                      → { entries: [{ id, mkVersion, content, length, createdAt, updatedAt, expiresAt }], next }
 *                                                      · 403 feature_not_allowed (politique `agent_memory` fermée)
 *                                                      · 403 key_not_delegated (aucune entrée `memory` dans la délégation)
 *
 * AUCUNE route d'écriture, ici ni ailleurs dans `/api/runtime/v1` : un souvenir n'est écrit que par l'appareil de la
 * personne (routes utilisateur, aiMemory.ts), à son clic (PC134). Les enfants sont refusés par le superviseur (06 §4.4).
 */
export function createRuntimeMemoryRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    router.get('/conversations/:sessionId/memory', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const ctx = await makeCtx(deps);
            const conv = await loadAuthorizedConversation(ctx, getRuntimeContext(req), getSessionAuthorization(req), String(req.params.sessionId));
            if (!conv.ok) return sendL03Error(res, conv.code);
            const cursor = memoryCursorSchema.safeParse(typeof req.query.cursor === 'string' ? req.query.cursor : undefined);
            if (!cursor.success) return sendRuntimeError(res, 'invalid_body');
            const r = await listEntriesForRuntime(ctx, conv.value, cursor.data);
            if (!r.ok) {
                // Codes de la mémoire qui existent aussi dans 04 §8 ; le reste vaut « introuvable ».
                if (r.code === 'feature_not_allowed' || r.code === 'key_not_delegated') return sendL03Error(res, r.code);
                return sendL03Error(res, 'not_found');
            }
            res.setHeader('Cache-Control', 'no-store');
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /conversations/:sessionId/memory:', errorTag(error));
            if (!res.headersSent) res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createRuntimeMemoryRouter();

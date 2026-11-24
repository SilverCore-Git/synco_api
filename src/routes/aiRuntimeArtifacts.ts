import type { Request, Response, Router } from 'express';
import { listArtifacts, readArtifact, type ArtifactUserScope } from '@/services/aiRuntime/artifactService.js';
import type { ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';

/**
 * Artefacts, côté utilisateur (synco_ai_runtime/docs/plan/13 §5.2). Montées par `aiRuntimeSessions.ts` sous
 * `/api/orgs/:orgId/ai/sessions/:sessionId`. PROPRIÉTAIRE seulement : la conversation, l'utilisateur et l'org sont
 * croisés dans chaque requête ; inconnu, autre conversation, autre propriétaire ou autre org : même 404.
 * Lisibles quel que soit le régime. `Cache-Control: no-store` ; `meta` et `value` (chiffrés) ne sont jamais journalisés.
 *
 *   GET /artifacts               → 200 { items: [{ id, meta, size, createdAt }] }  (20 au plus, par date croissante)
 *   GET /artifacts/:artifactId   → 200 { id, meta, value }
 */
const UUID = /^[0-9A-Fa-f-]{36}$/;

export function registerArtifactRoutes(router: Router, deps: ConversationDeps): void {
    const scope = (req: Request): ArtifactUserScope => ({
        userId: req.user!.sub,
        orgId: String(req.params.orgId),
        sessionId: String(req.params.sessionId),
    });
    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[aiRuntimeArtifacts] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    router.get('/artifacts', async (req: Request, res: Response) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            const r = await listArtifacts(await makeCtx(deps), scope(req));
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /artifacts', error);
        }
    });

    router.get('/artifacts/:artifactId', async (req: Request, res: Response) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            const artifactId = String(req.params.artifactId);
            if (!UUID.test(artifactId)) return sendL03Error(res, 'not_found');
            const r = await readArtifact(await makeCtx(deps), scope(req), artifactId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /artifacts/:artifactId', error);
        }
    });
}

import { Router, type Request, type Response } from 'express';
import { checkTodoEnabled } from '../middleware/todoModule.js';
import { checkFilesEnabled } from '../middleware/filesModule.js';
import { getFileStats, getTaskStats, listStatsScopes, scopeFromQuery } from '../services/spaceStats/index.js';
import { statsQuerySchema } from '../services/spaceStats/period.js';
import type { ServiceResult } from '../services/ai/serviceResult.js';

// Paramètres > Statistiques — monté sur /api/orgs/:orgId/stats.
// ?space=<id> : statistiques d'un space (SPACE_STATS), sinon de toute
// l'organisation (ORG_STATS). Droits détaillés dans services/spaceStats.
const router = Router({ mergeParams: true });

function send<T>(res: Response, result: ServiceResult<T>): void {
    if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
    }
    res.json(result.data);
}

router.get('/scopes', async (req: Request, res: Response): Promise<void> => {
    try {
        send(res, await listStatsScopes(req.user!.sub, String(req.params.orgId)));
    } catch (error) {
        console.error('[stats/scopes]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

router.get('/tasks', checkTodoEnabled, async (req: Request, res: Response): Promise<void> => {
    try {
        const parsed = statsQuerySchema.safeParse(req.query);
        if (!parsed.success) {
            res.status(400).json({ error: 'Paramètres invalides.' });
            return;
        }
        send(res, await getTaskStats(req.user!.sub, String(req.params.orgId), scopeFromQuery(parsed.data.space), parsed.data));
    } catch (error) {
        console.error('[stats/tasks]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

router.get('/files', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {
    try {
        const parsed = statsQuerySchema.safeParse(req.query);
        if (!parsed.success) {
            res.status(400).json({ error: 'Paramètres invalides.' });
            return;
        }
        send(res, await getFileStats(req.user!.sub, String(req.params.orgId), scopeFromQuery(parsed.data.space), parsed.data));
    } catch (error) {
        console.error('[stats/files]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

export default router;

import { Router, type Request, type Response } from 'express';
import { checkTodoEnabled } from '../middleware/todoModule.js';
import { checkFilesEnabled } from '../middleware/filesModule.js';
import { checkAgendaEnabled } from '../middleware/agendaModule.js';
import { checkWhiteboardEnabled } from '../middleware/whiteboardModule.js';
import { prisma } from '../lib/prisma.js';
import { getAgendaStats, getAiStats, getMessageStats, getOverviewStats, getWhiteboardStats } from '../services/spaceStats/moduleStatsService.js';
import type { NextFunction } from 'express';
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

/** Synco AI actif pour l'organisation (même règle que routes/aiChat.ts). */
async function checkAiEnabled(req: Request, res: Response, next: NextFunction): Promise<void> {
    const org = await prisma.organization.findUnique({ where: { id: String(req.params.orgId) }, select: { features: true, activeModules: true } });
    const features = (org?.features as string[] | null) ?? [];
    const modules = (org?.activeModules as Record<string, unknown> | null) ?? {};
    if (!org || !features.includes('ai') || modules.ai !== true) {
        res.status(403).json({ error: 'Le module Synco AI n’est pas activé pour cette organisation.' });
        return;
    }
    next();
}

type Getter = (userId: string, orgId: string, scope: ReturnType<typeof scopeFromQuery>, query: import('../services/spaceStats/period.js').StatsQuery) => Promise<ServiceResult<unknown>>;

/** GET /<name> : paramètres validés, portée lue dans ?space, réponse ou erreur du service. */
function statsRoute(name: string, getter: Getter, ...guards: Array<(req: Request, res: Response, next: NextFunction) => unknown>) {
    router.get(`/${name}`, ...(guards as never[]), async (req: Request, res: Response): Promise<void> => {
        try {
            const parsed = statsQuerySchema.safeParse(req.query);
            if (!parsed.success) {
                res.status(400).json({ error: 'Paramètres invalides.' });
                return;
            }
            send(res, await getter(req.user!.sub, String(req.params.orgId), scopeFromQuery(parsed.data.space), parsed.data));
        } catch (error) {
            console.error(`[stats/${name}]`, error);
            res.status(500).json({ error: 'Server error' });
        }
    });
}

statsRoute('overview', getOverviewStats);
statsRoute('messages', getMessageStats);
statsRoute('agenda', getAgendaStats, checkAgendaEnabled);
statsRoute('ai', getAiStats, checkAiEnabled);
statsRoute('whiteboards', getWhiteboardStats, checkWhiteboardEnabled);

export default router;

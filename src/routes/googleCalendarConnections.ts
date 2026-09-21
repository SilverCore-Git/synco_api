import { Router, Request, Response } from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkAgendaEnabled } from '../middleware/agendaModule.js';
import { listConnections, disconnectConnection, triggerManualSync } from '../services/googleCalendar/connectionService.js';
import { buildAuthUrl } from '../services/googleCalendar/oauthClient.js';

const router = Router();
router.use(authMiddleware);

function handleResult(res: Response, result: { ok: boolean; status?: number; error?: string; data?: any }, successStatus: number) {
    if (!result.ok) {
        res.status(result.status!).json({ error: result.error });
        return;
    }
    res.status(successStatus).json(result.data);
}

// GET /:orgId/agenda/external/connections — mes calendriers externes connectés sur cet org
router.get('/:orgId/agenda/external/connections', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await listConnections(req.user!.sub, String(req.params.orgId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[googleCalendarConnections] list', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// POST /:orgId/agenda/external/google/auth-url — démarre le flot OAuth, renvoie l'URL de consentement Google
router.post('/:orgId/agenda/external/google/auth-url', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);
        const url = await buildAuthUrl(req.user!.sub, orgId);
        res.status(200).json({ url });
    } catch (error) {
        console.error('[googleCalendarConnections] auth-url', error);
        res.status(500).json({ error: "Impossible de démarrer la connexion à Google Calendar." });
    }
});

// POST /:orgId/agenda/external/connections/:connectionId/sync — synchronisation manuelle
router.post('/:orgId/agenda/external/connections/:connectionId/sync', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await triggerManualSync(req.user!.sub, String(req.params.orgId), String(req.params.connectionId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[googleCalendarConnections] sync', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// DELETE /:orgId/agenda/external/connections/:connectionId — déconnecte le calendrier externe
router.delete('/:orgId/agenda/external/connections/:connectionId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await disconnectConnection(req.user!.sub, String(req.params.orgId), String(req.params.connectionId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[googleCalendarConnections] disconnect', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

export default router;

import { Router, Request, Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkAgendaEnabled } from '../middleware/agendaModule.js';
import {
    listConnections,
    disconnectConnection,
    triggerManualSync,
    addIcsUrlConnection,
    addIcsFileConnection,
    replaceIcsFile,
    updateIcsUrlConnection
} from '../services/externalCalendarService.js';
import { buildAuthUrl } from '../services/googleCalendar/oauthClient.js';
import getPermission from '../utils/getPermission.js';

const router = Router();
router.use(authMiddleware);

function handleResult(res: Response, result: { ok: boolean; status?: number; error?: string; data?: any }, successStatus: number) {
    if (!result.ok) {
        res.status(result.status!).json({ error: result.error });
        return;
    }
    res.status(successStatus).json(result.data);
}

// Couleur libre choisie pour distinguer ce calendrier dans l'agenda superposé
// — même schéma que agenda.ts::colorSchema.
const colorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().nullable();
const labelSchema = z.string().trim().min(1).max(200).optional().nullable();

const addIcsUrlSchema = z.object({
    url: z.string().url().max(2000),
    label: labelSchema,
    color: colorSchema
}).strict();

// Fichier reçu en mémoire (jamais persisté sur disque — voir
// externalCalendarService.ts, seuls les CalendarEvent qui en résultent
// comptent) : 2 Mo est largement suffisant pour un flux ICS texte.
const MAX_ICS_FILE_BYTES = 2 * 1024 * 1024;
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ICS_FILE_BYTES, files: 1 }
});

// multer place les champs texte du multipart dans req.body — même schéma que
// pour l'ajout par URL, sans le champ url.
const icsFileFieldsSchema = z.object({
    label: labelSchema,
    color: colorSchema
}).strict();

// GET /:orgId/agenda/external/connections — mes calendriers externes connectés sur cet org
router.get('/:orgId/agenda/external/connections', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await listConnections(req.user!.sub, String(req.params.orgId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[externalCalendarConnections] list', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// POST /:orgId/agenda/external/google/auth-url — démarre le flot OAuth, renvoie l'URL de consentement Google
router.post('/:orgId/agenda/external/google/auth-url', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const orgId = String(req.params.orgId);

        // checkAgendaEnabled ne vérifie que l'activation du module, jamais
        // l'appartenance — contrairement aux routes ICS sœurs, qui passent
        // toutes par un service appelant getPermission (audit QI6).
        const membership = await getPermission(req.user!.sub, { orgId });
        if (!membership) {
            res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });
            return;
        }

        const { url, nonce } = await buildAuthUrl(req.user!.sub, orgId);
        // httpOnly : lie l'autorisation au NAVIGATEUR qui démarre le flux,
        // revérifié au callback contre le hash stocké côté state (audit QI6).
        res.cookie('gcal_oauth', nonce, {
            httpOnly: true,
            secure: true,
            sameSite: 'lax',
            path: '/api/integrations/google-calendar',
            maxAge: 10 * 60 * 1000
        });
        res.status(200).json({ url });
    } catch (error) {
        console.error('[externalCalendarConnections] auth-url', error);
        res.status(500).json({ error: "Impossible de démarrer la connexion à Google Calendar." });
    }
});

// POST /:orgId/agenda/external/ics/url — souscrit à un lien ICS/webcal (resync périodique auto)
router.post('/:orgId/agenda/external/ics/url', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const parsed = addIcsUrlSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || 'Requête invalide.' });
            return;
        }
        const result = await addIcsUrlConnection(
            req.user!.sub,
            String(req.params.orgId),
            parsed.data.url,
            parsed.data.label ?? null,
            parsed.data.color ?? null
        );
        handleResult(res, result, 201);
    } catch (error) {
        console.error('[externalCalendarConnections] ics/url', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// POST /:orgId/agenda/external/ics/upload — importe un fichier .ics local (import ponctuel, pas de resync auto)
router.post('/:orgId/agenda/external/ics/upload', checkAgendaEnabled, upload.single('icsFile'), async (req: Request, res: Response) => {
    try {
        if (!req.file) {
            res.status(400).json({ error: 'Fichier .ics manquant.' });
            return;
        }
        const parsed = icsFileFieldsSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || 'Requête invalide.' });
            return;
        }
        const result = await addIcsFileConnection(
            req.user!.sub,
            String(req.params.orgId),
            req.file.buffer.toString('utf-8'),
            parsed.data.label ?? null,
            parsed.data.color ?? null
        );
        handleResult(res, result, 201);
    } catch (error) {
        console.error('[externalCalendarConnections] ics/upload', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// POST /:orgId/agenda/external/connections/:connectionId/replace-file — remplace le fichier .ics d'une connexion ICS_FILE existante
router.post('/:orgId/agenda/external/connections/:connectionId/replace-file', checkAgendaEnabled, upload.single('icsFile'), async (req: Request, res: Response) => {
    try {
        if (!req.file) {
            res.status(400).json({ error: 'Fichier .ics manquant.' });
            return;
        }
        const result = await replaceIcsFile(
            req.user!.sub,
            String(req.params.orgId),
            String(req.params.connectionId),
            req.file.buffer.toString('utf-8')
        );
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[externalCalendarConnections] replace-file', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// PATCH /:orgId/agenda/external/connections/:connectionId/ics-url — change le lien suivi par une connexion ICS_URL existante
router.patch('/:orgId/agenda/external/connections/:connectionId/ics-url', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const parsed = addIcsUrlSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: parsed.error.issues[0]?.message || 'Requête invalide.' });
            return;
        }
        const result = await updateIcsUrlConnection(
            req.user!.sub,
            String(req.params.orgId),
            String(req.params.connectionId),
            parsed.data.url,
            parsed.data.label,
            parsed.data.color
        );
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[externalCalendarConnections] ics-url update', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// POST /:orgId/agenda/external/connections/:connectionId/sync — synchronisation manuelle (GOOGLE, ICS_URL — 409 pour ICS_FILE)
router.post('/:orgId/agenda/external/connections/:connectionId/sync', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await triggerManualSync(req.user!.sub, String(req.params.orgId), String(req.params.connectionId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[externalCalendarConnections] sync', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

// DELETE /:orgId/agenda/external/connections/:connectionId — déconnecte le calendrier externe
router.delete('/:orgId/agenda/external/connections/:connectionId', checkAgendaEnabled, async (req: Request, res: Response) => {
    try {
        const result = await disconnectConnection(req.user!.sub, String(req.params.orgId), String(req.params.connectionId));
        handleResult(res, result, 200);
    } catch (error) {
        console.error('[externalCalendarConnections] disconnect', error);
        res.status(500).json({ error: 'Erreur serveur.' });
    }
});

export default router;

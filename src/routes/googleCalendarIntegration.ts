// Routes PUBLIQUES (sans authMiddleware) pour l'intégration Google Calendar :
// - le callback OAuth (Google redirige le navigateur ici, jamais d'en-tête
//   Authorization Keycloak) ;
// - le récepteur de notifications push (`events.watch`), appelé par les
//   serveurs Google, pas par un utilisateur.
// Montées AVANT authMiddleware dans index.ts, comme webhookReception.ts.
import { Router, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { prisma } from '@/lib/prisma.js';
import { safeEquals } from '@/utils/safeCompare.js';
import { handleOAuthCallback } from '@/services/googleCalendar/oauthClient.js';
import { pullConnection } from '@/services/googleCalendar/syncService.js';

const router = Router();

const FRONTEND_URL = process.env.FRONTEND_URL || '';

// Pas de `cookie-parser` ailleurs dans le projet pour une seule valeur à
// lire ; `req.headers.cookie` suffit. Nom et valeur d'un cookie sont tous
// deux des `token` RFC 6265 (pas de `;` ni `=`), un split simple suffit.
function readCookie(req: Request, name: string): string | undefined {
    const header = req.headers.cookie;
    if (!header) return undefined;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
    }
    return undefined;
}

const GCAL_COOKIE_OPTS = { path: '/api/integrations/google-calendar' } as const;

// GET /api/integrations/google-calendar/oauth-callback
router.get('/google-calendar/oauth-callback', async (req: Request, res: Response) => {
    const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
    const nonce = readCookie(req, 'gcal_oauth');
    res.clearCookie('gcal_oauth', GCAL_COOKIE_OPTS);

    if (error || !code || !state) {
        res.redirect(`${FRONTEND_URL}/agenda?googleCalendarError=${encodeURIComponent(error || 'missing_code')}`);
        return;
    }

    try {
        const result = await handleOAuthCallback(code, state, nonce);
        if (!result.ok) {
            res.redirect(`${FRONTEND_URL}/agenda?googleCalendarError=${encodeURIComponent(result.error)}`);
            return;
        }
        res.redirect(`${FRONTEND_URL}/${result.data.orgId}/agenda?googleCalendarConnected=1`);
    } catch (err) {
        console.error('[googleCalendarIntegration] oauth-callback', err);
        res.redirect(`${FRONTEND_URL}/agenda?googleCalendarError=internal_error`);
    }
});

// Notifications légitimes espacées (Google recommande de tolérer les
// rafales) mais une IP qui spamme un connectionId invalide doit être
// contenue plutôt que de marteler la base à chaque requête.
const webhookLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    keyGenerator: (req) => req.params.connectionId || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
    standardHeaders: true,
    legacyHeaders: false
});

// POST /api/integrations/google-calendar/webhook/:connectionId
router.post('/google-calendar/webhook/:connectionId', webhookLimiter, async (req: Request, res: Response) => {
    const connectionId = String(req.params.connectionId);
    const receivedToken = req.get('x-goog-channel-token') || '';
    const resourceState = req.get('x-goog-resource-state') || '';

    const connection = await prisma.externalCalendarConnection.findUnique({ where: { id: connectionId } });
    // 404 générique dans tous les cas d'échec de vérification — ne jamais
    // laisser deviner si un connectionId existe via le code de réponse.
    // webhookToken est nul pour une connexion ICS (aucun canal Google
    // n'existe pour elle) : ce garde-fou la rejette naturellement, sans
    // branche dédiée par provider.
    if (!connection || !connection.webhookToken || !safeEquals(receivedToken, connection.webhookToken)) {
        res.status(404).end();
        return;
    }

    // Toujours répondre vite : Google retente agressivement si l'ack tarde.
    res.status(200).end();

    if (resourceState === 'sync') return; // poignée de main initiale, aucun changement à tirer

    pullConnection(connection).catch((err) => {
        console.error('[googleCalendarIntegration] pull déclenché par webhook a échoué pour', connectionId, err instanceof Error ? err.message : err);
    });
});

export default router;

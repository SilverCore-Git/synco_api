// Route PUBLIQUE (sans authMiddleware) servant le flux iCal en lecture seule
// d'un agenda personnel — montée avant authMiddleware, comme
// webhookReception.ts et googleCalendarIntegration.ts. L'URL contient le
// secret (le token), il n'y a pas d'autre authentification : voir
// feedTokenService.ts pour la génération/révocation côté utilisateur.
import { Router, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { prisma } from '@/lib/prisma.js';
import { resolveAndTouchFeedToken } from '@/services/agenda/feedTokenService.js';
import { buildAgendaIcsFeed } from '@/services/agenda/icsFeedService.js';

const router = Router();

// Les clients calendrier repollent typiquement toutes les 15-60 minutes —
// une limite large tolère plusieurs abonnés sur le même lien (partagé à une
// équipe) sans ouvrir la porte à un scan de tokens.
const feedLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => req.params.token || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
    standardHeaders: true,
    legacyHeaders: false
});

router.get('/agenda-feed/:token', feedLimiter, async (req: Request, res: Response) => {
    // Accepte aussi bien /agenda-feed/<token> que /agenda-feed/<token>.ics
    // (extension conventionnelle attendue par certains clients calendrier).
    const rawToken = String(req.params.token);
    const token = rawToken.endsWith('.ics') ? rawToken.slice(0, -4) : rawToken;

    const resolved = await resolveAndTouchFeedToken(token);
    // 404 générique : ne jamais laisser deviner si un token a existé.
    if (!resolved) {
        res.status(404).end();
        return;
    }

    try {
        const owner = await prisma.user.findUnique({ where: { id: resolved.userId }, select: { name: true, pseudo: true } });
        const calendarName = `${owner?.name || owner?.pseudo || 'Agenda'} — Synco`;

        const ics = await buildAgendaIcsFeed(resolved.userId, resolved.organizationId, calendarName);

        res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
        res.setHeader('Content-Disposition', 'inline; filename="agenda.ics"');
        // Contient un secret dans l'URL : jamais mis en cache par un
        // intermédiaire partagé (proxy, CDN).
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).send(ics);
    } catch (error) {
        console.error('[agendaFeed] échec de génération du flux', error);
        res.status(500).end();
    }
});

export default router;

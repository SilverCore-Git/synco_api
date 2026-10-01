import type { Request, RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

/**
 * Quotas des routes fichiers (/api/cdn).
 *
 * Les octets ne passent plus par l'API (synco_cdn, avec un ticket) : seules
 * restent des requêtes de décision, une par fichier. On compte les
 * ouvertures d'envoi et autres écritures, et les lectures de métadonnées,
 * par utilisateur. Les renouvellements et abandons d'un envoi déjà ouvert
 * (et donc déjà compté) ne consomment rien.
 *
 * Par utilisateur plutôt que par IP : derrière un NAT, tout un bureau
 * partageait le même quota. Avant authentification, seuls les échecs
 * d'authentification sont comptés par IP (tokens invalides en rafale).
 */

const WINDOW_MS = 15 * 60 * 1000;

export interface CdnRateLimitOptions {
    /** Échecs d'authentification (401/403) par IP. */
    authFailuresPerIp: number;
    /** Écritures par utilisateur : ouverture d'envoi, remplacement, renommage, suppression. */
    writesPerUser: number;
    /** Lectures par utilisateur : métadonnées et tickets de téléchargement. */
    readsPerUser: number;
}

export const DEFAULT_CDN_RATE_LIMITS: CdnRateLimitOptions = {
    authFailuresPerIp: 500,
    // Un dépôt de 1 000 fichiers = 1 000 ouvertures.
    writesPerUser: 2000,
    // Un fil avec beaucoup de pièces jointes : une lecture par fichier.
    readsPerUser: 3000,
};

const isRead = (req: Request) => req.method === 'GET' || req.method === 'HEAD';

/** Suites d'un envoi déjà ouvert : renouvellement du ticket, abandon. */
export const isTransferFollowUp = (req: Request) =>
    (req.method === 'POST' && /^\/transfers\/uploads\/[^/]+\/renew$/.test(req.path))
    || (req.method === 'DELETE' && /^\/transfers\/uploads\/[^/]+$/.test(req.path));

const userKey = (req: Request) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown');

const common = {
    windowMs: WINDOW_MS,
    standardHeaders: true,
    legacyHeaders: false,
} as const;

/** À monter AVANT authMiddleware. */
export function createCdnAuthFailureLimiter(options: CdnRateLimitOptions = DEFAULT_CDN_RATE_LIMITS): RequestHandler {
    return rateLimit({
        ...common,
        max: options.authFailuresPerIp,
        // Chaque requête est comptée à l'arrivée puis décomptée si elle n'a
        // pas été refusée par l'authentification : seuls les refus restent.
        skipSuccessfulRequests: true,
        requestWasSuccessful: (_req, res) => res.statusCode !== 401 && res.statusCode !== 403,
        message: { error: 'Too many requests, please try again later.' },
    });
}

/** À monter APRÈS authMiddleware (clé = utilisateur authentifié). */
export function createCdnUserLimiters(options: CdnRateLimitOptions = DEFAULT_CDN_RATE_LIMITS): RequestHandler[] {
    return [
        rateLimit({
            ...common,
            max: options.writesPerUser,
            keyGenerator: userKey,
            skip: (req) => isRead(req) || isTransferFollowUp(req),
            message: { error: 'Trop d\'envois, réessayez plus tard.' },
        }),
        rateLimit({
            ...common,
            max: options.readsPerUser,
            keyGenerator: userKey,
            skip: (req) => !isRead(req),
            message: { error: 'Trop de requêtes de fichiers, réessayez plus tard.' },
        }),
    ];
}

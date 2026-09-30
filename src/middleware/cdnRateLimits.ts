import type { Request, RequestHandler } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

/**
 * Quotas du CDN (/cdn, /api/cdn).
 *
 * Un transfert par morceaux fait une requête par morceau (4 Mo) : compter
 * les requêtes bloquait les gros fichiers (10 Go = ~2 560 requêtes Range,
 * au-delà des 1 500 lectures / 15 min par IP) et les gros dépôts (ouvrir +
 * finaliser = 2 écritures par fichier, 300 max). On compte donc les
 * OUVERTURES (d'une session d'envoi, d'un fichier) par utilisateur ; les
 * morceaux, déjà bornés par leur session (taille déclarée, quota de
 * stockage réservé, sessions par utilisateur), n'ont qu'un plafond de
 * sécurité très large.
 *
 * Par utilisateur plutôt que par IP : derrière un NAT, tout un bureau
 * partageait le même quota. Avant authentification, seuls les échecs
 * d'authentification sont comptés par IP (tokens invalides en rafale).
 */

const WINDOW_MS = 15 * 60 * 1000;

export interface CdnRateLimitOptions {
    /** Échecs d'authentification (401/403) par IP. */
    authFailuresPerIp: number;
    /** Écritures « ouvrantes » par utilisateur : ouverture de session d'envoi, envoi en une requête, édition, suppression… */
    writesPerUser: number;
    /** Lectures hors morceaux par utilisateur : métadonnées, téléchargement complet, aperçus. */
    readsPerUser: number;
    /** Morceaux (parts envoyées, plages téléchargées) par utilisateur — plafond de sécurité. */
    chunksPerUser: number;
}

export const DEFAULT_CDN_RATE_LIMITS: CdnRateLimitOptions = {
    authFailuresPerIp: 500,
    // Un dépôt de 1 000 fichiers = 1 000 ouvertures.
    writesPerUser: 2000,
    // L'aperçu d'un fil en émet deux par pièce jointe (meta + download).
    readsPerUser: 3000,
    // 50 000 morceaux de 4 Mo ≈ 200 Go / 15 min : jamais atteint par un
    // usage normal, borne un client qui renverrait les mêmes parts en boucle.
    chunksPerUser: 50000,
};

const isRead = (req: Request) => req.method === 'GET' || req.method === 'HEAD';

/** PUT /uploads/:id/parts/:index */
export const isUploadPart = (req: Request) =>
    req.method === 'PUT' && /^\/uploads\/[^/]+\/parts\/\d+$/.test(req.path);

/** Suites d'une session d'envoi déjà ouverte (et donc déjà comptée) : état, finalisation, abandon. */
export const isUploadSessionFollowUp = (req: Request) =>
    /^\/uploads\/[^/]+(\/complete)?$/.test(req.path)
    && (req.method === 'GET' || req.method === 'DELETE' || (req.method === 'POST' && req.path.endsWith('/complete')));

/** Morceau d'un téléchargement : GET /download/:id avec en-tête Range (sur toute autre route, Range ne change rien au quota). */
export const isRangedRead = (req: Request) =>
    isRead(req) && typeof req.headers.range === 'string' && /^\/download\/[^/]+$/.test(req.path);

const isChunk = (req: Request) => isUploadPart(req) || isRangedRead(req);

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
            skip: (req) => isRead(req) || isUploadPart(req) || isUploadSessionFollowUp(req),
            message: { error: 'Trop d\'envois, réessayez plus tard.' },
        }),
        rateLimit({
            ...common,
            max: options.readsPerUser,
            keyGenerator: userKey,
            skip: (req) => !isRead(req) || isRangedRead(req) || isUploadSessionFollowUp(req),
            message: { error: 'Trop de requêtes de fichiers, réessayez plus tard.' },
        }),
        rateLimit({
            ...common,
            max: options.chunksPerUser,
            keyGenerator: userKey,
            skip: (req) => !isChunk(req),
            message: { error: 'Trop de transferts, réessayez plus tard.' },
        }),
    ];
}

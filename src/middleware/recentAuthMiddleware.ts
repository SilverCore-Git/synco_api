import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Réauthentification récente (R11, PC167). Quand l'app juge que le coffre de l'appareil s'ouvre sans interaction
 * (trousseau du système), elle impose une reconnexion Keycloak (`prompt=login`) et envoie ce jeton frais avec
 * l'en-tête `X-Synco-Reauth`. Le serveur vérifie alors `auth_time` (≤ 5 min) ; sans l'en-tête, rien n'est exigé ici.
 * Fermé : un jeton sans `auth_time` (realm qui ne l'émet pas) est refusé quand l'en-tête est présent.
 * Se place APRÈS authMiddleware (req.user) et après les droits (référent).
 */
export const REAUTH_HEADER = 'x-synco-reauth';
export const REAUTH_MAX_AGE_SECONDS = 300;

export function createRecentAuth(now: () => number = Date.now): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
        if (req.header(REAUTH_HEADER) === undefined) {
            next();
            return;
        }
        const authTime = req.user?.auth_time;
        const age = typeof authTime === 'number' && Number.isFinite(authTime) ? Math.floor(now() / 1000) - authTime : Number.NaN;
        // age < 0 (au-delà d'une courte dérive d'horloge) : un auth_time dans le futur n'est pas crédible.
        if (Number.isNaN(age) || age > REAUTH_MAX_AGE_SECONDS || age < -30) {
            res.status(401).json({ error: 'reauth_required' });
            return;
        }
        next();
    };
}

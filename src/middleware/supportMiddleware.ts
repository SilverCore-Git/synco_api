import { Request, Response, NextFunction } from 'express';
import { getSupportRole, type SupportRole } from '@/services/supportService.js';

declare global {
    namespace Express {
        interface Request {
            /** Rôle support résolu par supportMiddleware (null hors middleware). */
            supportRole?: SupportRole;
        }
    }
}

/**
 * Garde d'accès aux routes réservées à l'équipe support (super-admin +
 * AdminGrant + ModeratorGrant, cf. supportService.ts). Pose `req.supportRole`
 * pour que les routes n'aient pas à le recalculer.
 *
 * Distinct d'adminMiddleware : un modérateur passe ce middleware mais pas
 * adminMiddleware — c'est exactement la règle du contrat (SUPPORT_FEATURE.md
 * §1 : « Un modérateur n'a pas accès à /api/admin »).
 */
export const supportMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
        const userId = req.user?.sub;
        if (!userId) {
            res.status(401).json({ error: 'Non authentifié' });
            return;
        }

        const role = await getSupportRole(userId);
        if (!role) {
            res.status(403).json({ error: "Accès refusé : réservé à l'équipe support." });
            return;
        }

        req.supportRole = role;
        next();
    } catch (error) {
        console.error('[SUPPORT] Erreur dans supportMiddleware:', error);
        res.status(500).json({ error: 'Erreur interne du serveur' });
    }
};

export default supportMiddleware;

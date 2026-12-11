import { Request, Response, NextFunction } from 'express';
import { getBanState } from '@/services/banService.js';

/**
 * Refuse toute requête d'un compte banni. Monté juste après authMiddleware sur
 * l'ensemble des routes authentifiées (cf. index.ts) : un utilisateur banni
 * conserve un jeton Keycloak valide, c'est donc ce contrôle — et lui seul —
 * qui rend le bannissement infranchissable côté API. Le front ne fait que
 * refléter cette réponse (écran de bannissement), il ne la remplace pas.
 *
 * Le code `ACCOUNT_BANNED` est le contrat avec l'app : il permet de
 * distinguer un bannissement d'un 403 ordinaire (droits insuffisants,
 * jeton rejeté) sans avoir à interpréter un message.
 */
export const banMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const userId = req.user?.sub;

    // Pas d'identité : rien à vérifier ici. Les routes qui exigent une
    // authentification ont déjà été filtrées par authMiddleware en amont.
    if (!userId) {
        next();
        return;
    }

    try {
        const state = await getBanState(userId);

        // Jeton d'accès encore valide quelques minutes après la suppression
        // du compte : il ne doit plus rien permettre.
        if (state.deleted) {
            res.status(401).json({ error: 'Ce compte a été supprimé.', code: 'ACCOUNT_DELETED' });
            return;
        }

        if (!state.banned) {
            next();
            return;
        }

        res.status(403).json({
            error: 'Votre compte a été banni de Synco.',
            code: 'ACCOUNT_BANNED',
            bannedAt: state.bannedAt,
            reason: state.reason,
        });
    } catch (error) {
        // Un accroc transitoire de la base ne doit pas transformer tous les
        // comptes en comptes bannis (ni l'inverse) : on renvoie une erreur
        // serveur explicite plutôt que de laisser passer la requête.
        console.error('[BAN] Vérification du bannissement impossible:', error);
        res.status(503).json({ error: 'Service momentanément indisponible' });
    }
};

export default banMiddleware;

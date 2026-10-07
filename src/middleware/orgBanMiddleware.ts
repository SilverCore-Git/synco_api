import { Request, Response, NextFunction } from 'express';
import { getOrgBanState } from '@/services/orgBanService.js';

/**
 * Refuse toute requête portant sur une organisation bannie. Monté sur les
 * routes dont l'URL porte directement `:orgId` (cf. index.ts) : symétrique de
 * banMiddleware.ts, mais côté organisation plutôt que compte.
 *
 * Les ressources dont l'URL ne porte pas l'orgId (espaces, salons, messages,
 * tâches, fichiers...) ne passent pas par ici : elles sont couvertes par le
 * même refus posé dans resolvePermissionsFull (utils/resolvePermission.ts),
 * le point de passage commun à `getPermission()`.
 *
 * Le code `ORG_BANNED` est le contrat avec l'app : il permet de distinguer un
 * bannissement d'organisation d'un 403 ordinaire (droits insuffisants,
 * organisation inexistante) sans avoir à interpréter un message.
 */
export const orgBanMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const orgId = req.params.orgId;

    if (!orgId) {
        next();
        return;
    }

    try {
        const state = await getOrgBanState(orgId);

        if (!state.banned) {
            next();
            return;
        }

        res.status(403).json({
            error: 'Cette organisation a été bannie de Synco.',
            code: 'ORG_BANNED',
            orgId,
            bannedAt: state.bannedAt,
            reason: state.reason,
        });
    } catch (error) {
        console.error('[ORG_BAN] Vérification du bannissement impossible:', error);
        res.status(503).json({ error: 'Service momentanément indisponible' });
    }
};

export default orgBanMiddleware;

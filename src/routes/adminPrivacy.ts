import { Router, type Request, type Response } from 'express';
import { buildCatalogPayload, buildRegister } from '../privacy/catalogExport.js';

/**
 * Back-end RGPD de synco_admin (C2 §6, PC63), monté sous `/api/admin/privacy` derrière
 * authMiddleware, banMiddleware et adminMiddleware.
 *
 * `GET catalog` est une lecture d'agrégats sans donnée de personne : droit « admin » (C2 §6), sans
 * journal. Les actions sensibles (fiche, effacement, durées, purge manuelle) exigeront le rôle
 * « référent données » (PrivacyGrant, PC67), créé par un lot ultérieur (R3/R4).
 */
const router = Router();

router.get('/catalog', (req: Request, res: Response): void => {
    const { format } = req.query;
    if (format === undefined || format === 'catalog') {
        res.json(buildCatalogPayload());
        return;
    }
    if (format === 'register') {
        res.json(buildRegister());
        return;
    }
    res.status(400).json({ error: 'format inconnu', allowed: ['catalog', 'register'] });
});

export default router;

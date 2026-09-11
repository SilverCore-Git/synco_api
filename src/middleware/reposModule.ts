import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';

/**
 * Calque de `checkTodoEnabled` (`./todoModule.ts`) pour le module Repos.
 * Réutilise les mêmes conventions Organization.features / .activeModules
 * (voir schema.prisma, bloc "Repos Models").
 */
export const checkReposEnabled = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const orgId = req.params?.orgId || req.body?.organizationId || req.query?.orgId;

        if (!orgId) {
            return res.status(400).json({ error: 'orgId manquant dans la requête.' });
        }

        const org = await prisma.organization.findUnique({
            where: { id: orgId as string }
        });

        if (!org) {
            return res.status(404).json({ error: 'Organisation non trouvée.' });
        }

        const features = (org.features as string[]) || [];
        if (!features.includes('repos')) {
            return res.status(403).json({ error: 'Le module Repos a été désactivé par l\'administrateur pour cette organisation.' });
        }

        const activeModules = org.activeModules as any || {};
        if (!activeModules.repos) {
            return res.status(403).json({ error: 'Le module Repos n\'est pas activé pour cette organisation.' });
        }

        next();
        return;
    } catch (error) {
        console.error('[checkReposEnabled]', error);
        return res.status(500).json({ error: 'Erreur serveur lors de la vérification du module Repos.' });
    }
};

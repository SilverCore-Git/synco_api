import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';

export const checkFilesEnabled = async (req: Request, res: Response, next: NextFunction) => {
    try {
        let orgId = req.params?.orgId || req.body?.organizationId || req.query?.orgId;
        
        if (!orgId && req.params.spaceId) {
            const space = await prisma.workSpace.findUnique({
                where: { id: req.params.spaceId as string }
            });
            if (space) {
                orgId = space.orgId;
            }
        }

        if (!orgId) {
            return res.status(400).json({ error: 'orgId manquant dans la requête.' });
        }

        const org = await prisma.organization.findUnique({
            where: { id: orgId as string }
        });

        if (!org) {
            return res.status(404).json({ error: 'Organisation non trouvée.' });
        }

        let activeModules = org.activeModules as any || {};
        if (typeof activeModules === 'string') {
            try {
                activeModules = JSON.parse(activeModules);
            } catch (e) {
                activeModules = {};
            }
        }

        const features = (org.features as string[]) || [];
        if (!features.includes('files')) {
            return res.status(403).json({ error: 'Le module Fichiers a été désactivé par l\'administrateur pour cette organisation.' });
        }

        if (activeModules.files === false) {
            return res.status(403).json({ error: 'Le module Fichiers n\'est pas activé pour cette organisation.' });
        }

        next();
        return;
    } catch (error) {
        console.error('[checkFilesEnabled]', error);
        return res.status(500).json({ error: 'Erreur serveur lors de la vérification du module Fichiers.' });
    }
};

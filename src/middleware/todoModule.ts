import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';

export const checkTodoEnabled = async (req: Request, res: Response, next: NextFunction) => {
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
        if (!features.includes('todo')) {
            return res.status(403).json({ error: 'Le module Tâches a été désactivé par l\'administrateur pour cette organisation.' });
        }

        const activeModules = org.activeModules as any || {};
        if (!activeModules.todo) {
            return res.status(403).json({ error: 'Le module Tâches n\'est pas activé pour cette organisation.' });
        }

        next();
        return;
    } catch (error) {
        console.error('[checkTodoEnabled]', error);
        return res.status(500).json({ error: 'Erreur serveur lors de la vérification du module Todo.' });
    }
};

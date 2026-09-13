import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';

export const checkAgendaEnabled = async (req: Request, res: Response, next: NextFunction) => {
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
        if (!features.includes('agenda')) {
            return res.status(403).json({ error: 'Le module Agenda a été désactivé par l\'administrateur pour cette organisation.' });
        }

        const activeModules = org.activeModules as any || {};
        if (!activeModules.agenda) {
            return res.status(403).json({ error: 'Le module Agenda n\'est pas activé pour cette organisation.' });
        }

        next();
        return;
    } catch (error) {
        console.error('[checkAgendaEnabled]', error);
        return res.status(500).json({ error: 'Erreur serveur lors de la vérification du module Agenda.' });
    }
};

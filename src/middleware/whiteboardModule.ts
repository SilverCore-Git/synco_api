import { Request, Response, NextFunction } from 'express';
import { prisma } from '../lib/prisma.js';

/**
 * Module « Tableau blanc » : tableaux personnels (/api/orgs/:orgId/whiteboards) et collaboration live sur les
 * fichiers `.excalidraw` (relais board:*). Comme Tâches et Agenda : disponible si l'administrateur l'a mis dans
 * `features`, actif si l'organisation l'a allumé dans `activeModules`.
 */
export function isWhiteboardModuleOn(org: { features?: unknown; activeModules?: unknown } | null | undefined): boolean {
    if (!org) return false;
    const features = Array.isArray(org.features) ? (org.features as string[]) : [];
    if (!features.includes('whiteboard')) return false;
    let modules = org.activeModules as Record<string, unknown> | string | null | undefined;
    if (typeof modules === 'string') {
        try { modules = JSON.parse(modules) as Record<string, unknown>; } catch { modules = null; }
    }
    return !!(modules && typeof modules === 'object' && (modules as Record<string, unknown>).whiteboard);
}

export async function isWhiteboardModuleOnForOrg(orgId: string): Promise<boolean> {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    return isWhiteboardModuleOn(org);
}

export const checkWhiteboardEnabled = async (req: Request, res: Response, next: NextFunction) => {
    try {
        const orgId = req.params?.orgId;
        if (!orgId) return res.status(400).json({ error: 'orgId manquant dans la requête.' });

        const org = await prisma.organization.findUnique({ where: { id: String(orgId) }, select: { features: true, activeModules: true } });
        if (!org) return res.status(404).json({ error: 'Organisation non trouvée.' });

        if (!(org.features ?? []).includes('whiteboard')) {
            return res.status(403).json({ error: 'Le module Tableau blanc a été désactivé par l\'administrateur pour cette organisation.', code: 'module_disabled' });
        }
        if (!isWhiteboardModuleOn(org)) {
            return res.status(403).json({ error: 'Le module Tableau blanc n\'est pas activé pour cette organisation.', code: 'module_disabled' });
        }

        next();
        return;
    } catch (error) {
        console.error('[checkWhiteboardEnabled]', error);
        return res.status(500).json({ error: 'Erreur serveur lors de la vérification du module Tableau blanc.' });
    }
};

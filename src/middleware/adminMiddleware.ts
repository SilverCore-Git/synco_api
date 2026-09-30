import { Request, Response, NextFunction } from 'express';
import { prisma } from '@/lib/prisma.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';

export const adminMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Non authentifié' });
      return;
    }

    // L'administrateur principal est admin par définition, même sans ligne
    // AdminGrant : c'est lui qui les crée, il ne peut pas dépendre d'elles
    // pour entrer dans le panel.
    if (userId === SUPER_ADMIN_ID) {
      next();
      return;
    }

    const grant = await prisma.adminGrant.findUnique({ where: { userId } });

    if (grant) {
      next();
    } else {
      res.status(403).json({ error: 'Accès administrateur refusé' });
    }
  } catch (error) {
    console.error('[ADMIN] Erreur dans adminMiddleware:', error);
    res.status(500).json({ error: 'Erreur interne du serveur' });
  }
};

export default adminMiddleware;

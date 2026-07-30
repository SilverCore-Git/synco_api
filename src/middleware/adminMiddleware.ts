import { Request, Response, NextFunction } from 'express';
import { prisma } from '@/lib/prisma.js';

export const adminMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user?.sub;
    
    if (!userId) {
      res.status(401).json({ error: 'Non authentifié' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { isSystemAdmin: true }
    });

    const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_ID || 'eeb15bd4-9ab7-4e9a-be65-5d55a4a58c05';

    if (user?.isSystemAdmin || userId === SUPER_ADMIN_ID) {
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

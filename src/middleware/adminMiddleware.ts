import { Request, Response, NextFunction } from 'express';
import fs from 'fs';
import path from 'path';

export const adminMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user?.sub;
    
    if (!userId) {
      res.status(401).json({ error: 'Non authentifié' });
      return;
    }

    const adminsFilePath = path.join(process.cwd(), 'admins.json');
    
    if (!fs.existsSync(adminsFilePath)) {
      console.warn('[ADMIN] Le fichier admins.json est introuvable.');
      res.status(403).json({ error: 'Accès administrateur refusé' });
      return;
    }

    const adminsData = fs.readFileSync(adminsFilePath, 'utf8');
    const adminsList: string[] = JSON.parse(adminsData);

    if (adminsList.includes(userId)) {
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

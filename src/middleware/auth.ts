import { Request, Response, NextFunction } from 'express';

export const handleErrors = (err: any, req: Request, res: Response, _next: NextFunction) => {
  // Erreurs de validation Zod
  if (err.isZodError) {
    res.status(400).json({ error: 'Validation Error', details: err.errors });
    return;
  }

  // Erreurs Prisma
  if (err.code === 'P2002') {
    res.status(409).json({ error: 'Conflict', message: 'Resource already exists' });
    return;
  }

  // Erreurs JWT
  if (err.name === 'JsonWebTokenError') {
    res.status(401).json({ error: 'Invalid token' });
    return;
  }

  // Log l'erreur pour le débogage
  console.error(`[${new Date().toISOString()}] ${req.method} ${req.path}`, err);

  // Réponse générique en prod
  const status = err.statusCode || 500;

  // Sécurisation : on ne renvoie l'erreur complète que si on est explicitement en développement.
  // Sinon on renvoie un message générique pour ne pas fuiter d'informations internes.
  const isDev = process.env.NODE_ENV === 'development';
  const errorMessage = isDev ? err.message : 'Internal Server Error';

  return res.status(status).json({
    error: errorMessage
  });
};
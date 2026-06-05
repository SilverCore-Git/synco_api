import { Request, Response, NextFunction } from 'express';

export const handleErrors = (err: any, req: Request, res: Response, next: NextFunction) => {
  // Erreurs de validation Zod
  if (err.isZodError) {
    return res.status(400).json({ error: 'Validation Error', details: err.errors });
  }

  // Erreurs Prisma
  if (err.code === 'P2002') {
    return res.status(409).json({ error: 'Conflict', message: 'Resource already exists' });
  }

  // Erreurs JWT
  if (err.name === 'JsonWebTokenError') {
    return res.status(401).json({ error: 'Invalid token' });
  }

  // Log l'erreur pour le débogage
  console.error(`[${new Date().toISOString()}] ${req.method} ${req.path}`, err);

  // Réponse générique en prod
  const status = err.statusCode || 500;
  res.status(status).json({
    error: process.env.NODE_ENV === 'development' ? err.message : 'Internal Server Error'
  });
};
<task_progress>
- [x] Analyze requirements
- [x] Set up necessary files
- [x] Implement main functionality (SQL Injection fix, Error Handling fix)
- [ ] Handle edge cases
- [ ] Test the implementation
- [ ] Verify results
</task_progress>
</write_to_file>
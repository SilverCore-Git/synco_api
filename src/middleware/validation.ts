import { Request, Response, NextFunction } from 'express';
import { z, ZodSchema } from 'zod';

export const validateRequest = (schema: ZodSchema) => {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      // Réaffecter la sortie : sans ça, Zod validait le corps mais les
      // handlers continuaient de lire la version brute, champs inconnus
      // compris — le middleware ne filtrait donc rien (audit P23). Zod
      // supprime les clés non déclarées ; tout champ qu'un handler lit DOIT
      // figurer dans son schéma.
      req.body = await schema.parseAsync(req.body);
      next();
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res.status(400).json({
          error: 'Validation Error',
          details: error.issues.map(issue => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        });
        return;
      }
      res.status(400).json({ error: 'Validation Error' });
    }
  };
};

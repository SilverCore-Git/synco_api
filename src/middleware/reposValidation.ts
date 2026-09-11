import { z } from 'zod';
import type { Request, Response, NextFunction } from 'express';

// ============================================
// Schémas de validation Zod (calque de webhookValidation.ts)
// ============================================

const repoStatusSchema = z.enum(['idea', 'in_progress', 'in_review', 'stale']);

// Générique volontairement (SSH sur tout hébergeur, cf. plan) mais restreint
// à la syntaxe SSH légitime — scp-like (`user@host:path`) ou `ssh://...`.
// Git dispose de transports intégrés dangereux avec une URL arbitraire :
// `ext::<commande shell>` exécute une commande shell arbitraire, `fd::`
// ouvre un descripteur de fichier, `file://`/chemin local lit le disque du
// serveur. Un remoteUrl non contraint ouvrirait une exécution de commande
// pour tout utilisateur disposant de ORG_REPOS_MANAGE. On rejette donc tout
// ce qui n'est pas explicitement de la forme SSH attendue.
const SSH_SCP_LIKE = /^[\w.-]+@[\w.-]+:[^\s]+$/; // git@host:owner/repo.git
const SSH_URL = /^ssh:\/\/[\w.-]+@[\w.-]+(:\d+)?\/[^\s]+$/; // ssh://git@host:22/owner/repo.git
const remoteUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (url) => SSH_SCP_LIKE.test(url) || SSH_URL.test(url),
    'remoteUrl doit être une URL SSH (git@host:chemin ou ssh://user@host/chemin) — aucun autre transport Git n\'est autorisé.'
  );

export const createConnectionSchema = z.object({
  name: z.string().min(1).max(256),
  remoteUrl: remoteUrlSchema,
});

export const updateConnectionSchema = z.object({
  // Pas d'édition de remoteUrl en place — supprimer/recréer plutôt que de
  // repointer silencieusement une clé stockée vers un autre remote.
  name: z.string().min(1).max(256).optional(),
  isActive: z.boolean().optional(),
});

export const updateRepositorySchema = z.object({
  tags: z.array(z.string().min(1).max(64)).max(50).optional(),
  status: repoStatusSchema.optional(),
  projectId: z.string().min(1).nullable().optional(),
});

export const updateBranchSchema = z.object({
  tags: z.array(z.string().min(1).max(64)).max(50).optional(),
  status: repoStatusSchema.optional(),
});

export const createRepoProjectSchema = z.object({
  name: z.string().min(1).max(256),
});

export const updateRepoProjectSchema = z.object({
  name: z.string().min(1).max(256).optional(),
});

// ============================================
// Middlewares de validation
// ============================================

function makeValidator<T extends z.ZodTypeAny>(schema: T, dataKey: string) {
  return function (req: Request, res: Response, next: NextFunction): void {
    try {
      (req as any)[dataKey] = schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'Invalid data',
          details: error.issues
        });
        return;
      }
      next(error);
    }
  };
}

export const validateCreateConnection = makeValidator(createConnectionSchema, 'validatedConnectionData');
export const validateUpdateConnection = makeValidator(updateConnectionSchema, 'validatedConnectionData');
export const validateUpdateRepository = makeValidator(updateRepositorySchema, 'validatedRepositoryData');
export const validateUpdateBranch = makeValidator(updateBranchSchema, 'validatedBranchData');
export const validateCreateRepoProject = makeValidator(createRepoProjectSchema, 'validatedRepoProjectData');
export const validateUpdateRepoProject = makeValidator(updateRepoProjectSchema, 'validatedRepoProjectData');

import { Request, Response, NextFunction } from 'express';
import { resolvePermissions, type PermissionTarget, type ResolvedPermissions } from '@/utils/resolvePermission.js';
import type { Permission } from '@/config/permissions.config.js';

// ─── Augmentation du type Request Express ───────────────────────────────────
declare global {
  namespace Express {
    interface Request {
      /** Permissions résolues de l'utilisateur courant (si le middleware a été appliqué) */
      permissions?: ResolvedPermissions;
    }
  }
}

/**
 * Middleware Express : vérifie qu'un utilisateur possède une ou plusieurs permissions
 * sur la cible spécifiée.
 *
 * Usage dans une route :
 * ```ts
 * router.get('/:spaceId/files',
 *   requirePermission('VIEW', targetFromParams),
 *   handler
 * );
 * ```
 *
 * @param permissions - Permission(s) requise(s) (AND : toutes doivent être autorisées)
 * @param targetExtractor - Fonction qui extrait le PermissionTarget depuis le Request
 */
export function requirePermission(
  permissions: Permission | Permission[],
  targetExtractor: (req: Request) => PermissionTarget | Promise<PermissionTarget>
) {
  const requiredPerms = Array.isArray(permissions) ? permissions : [permissions];

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {

    try {

      const userId = req.user?.sub;
      if (!userId) {
        res.status(401).json({ error: 'Non authentifié' });
        return;
      }

      let target = await targetExtractor(req);
      
      // Auto-resolve orgId if missing but we have spaceId, folderId or fileId
      if (!target.orgId) {
        if (target.fileId) target.orgId = await findOrgIdByFileId(target.fileId) || '';
        else if (target.folderId) target.orgId = await findOrgIdByFolderId(target.folderId) || '';
        else if (target.spaceId) target.orgId = await findOrgIdBySpaceId(target.spaceId) || '';
      }

      if (!target.orgId) {
        res.status(400).json({ error: 'Organisation introuvable pour cette ressource' });
        return;
      }

      // Résoudre toutes les permissions et les attacher au request
      const resolved = await resolvePermissions(userId, target);
      if (!resolved) {
        res.status(403).json({ error: 'Vous n\'êtes pas membre de cette organisation' });
        return;
      }

      req.permissions = resolved;

      // Vérifier chaque permission requise
      for (const perm of requiredPerms) {
        if (!resolved[perm]) {
          res.status(403).json({
            error: 'Permission insuffisante',
            required: perm,
          });
          return;
        }
      }

      next();

    } catch (error) {
      console.error('[PermissionMiddleware] Erreur:', error);
      res.status(500).json({ error: 'Erreur interne lors de la vérification des permissions' });
    }

  };
}

// ─── Extracteurs de cible pré-configurés ────────────────────────────────────
// Fonctions utilitaires pour extraire le PermissionTarget depuis les paramètres de route

/** Extrait orgId depuis req.params.orgId */
export function targetFromOrgParam(req: Request): PermissionTarget {
  return { orgId: String(req.params.orgId) };
}

/** Extrait orgId en remontant depuis spaceId */
export async function findOrgIdBySpaceId(spaceId: string): Promise<string | null> {
  const { prisma } = await import('@/lib/prisma.js');
  const space = await prisma.workSpace.findUnique({
    where: { id: spaceId },
    select: { orgId: true },
  });
  return space?.orgId ?? null;
}

export async function findOrgIdByFolderId(folderId: string): Promise<string | null> {
  const { prisma } = await import('@/lib/prisma.js');
  const folder = await prisma.folder.findUnique({
    where: { id: folderId },
    select: { orgId: true },
  });
  return folder?.orgId ?? null;
}

export async function findOrgIdByFileId(fileId: string): Promise<string | null> {
  const { prisma } = await import('@/lib/prisma.js');
  const file = await prisma.storedFile.findUnique({
    where: { id: fileId },
    select: { orgId: true },
  });
  return file?.orgId ?? null;
}

/**
 * Crée un extracteur de cible pour les routes d'espace.
 * Attend req.params.spaceId et retrouve automatiquement l'orgId.
 */
export function targetFromSpaceParam(req: Request): PermissionTarget {
  return {
    orgId: String(req.params.orgId || req.body?.orgId || ''),
    spaceId: String(req.params.spaceId),
  };
}

/**
 * Crée un extracteur de cible pour les routes de dossier.
 * Attend req.params.spaceId et req.params.folderId.
 */
export function targetFromFolderParam(req: Request): PermissionTarget {
  return {
    orgId: String(req.params.orgId || req.body?.orgId || ''),
    spaceId: String(req.params.spaceId),
    folderId: String(req.params.folderId),
  };
}

/**
 * Crée un extracteur de cible pour les routes de fichier.
 * Attend req.params.fileId.
 */
export function targetFromFileParam(req: Request): PermissionTarget {
  return {
    orgId: String(req.params.orgId || req.body?.orgId || ''),
    fileId: String(req.params.fileId),
  };
}

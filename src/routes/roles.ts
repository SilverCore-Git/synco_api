import { Router, Request, Response } from 'express';
import { PERMISSION_REGISTRY, PERMISSION_GROUPS } from '@/config/permissions.config.js';
import {
  type SvcOutcome,
  listRoles, createRole, updateRole, reorderRoles, deleteRole,
  listRoleMembers, assignRoleMember, removeRoleMember,
  getSpaceOverrides, setSpaceOverrides, getFolderOverrides, setFolderOverrides, getFileOverrides, setFileOverrides,
  myPermissions,
} from '@/services/roleService.js';

/**
 * Routes des rôles et des permissions. Toute la logique (contrôles de permission, de hiérarchie et
 * d'anti-escalade) vit dans `services/roleService.ts`, partagée avec les outils de l'agent (L15d).
 */
const router = Router();

/** Corps d'erreur du service renvoyé tel quel ; sinon `onOk` écrit la réponse de succès. */
function reply<T>(res: Response, outcome: SvcOutcome<T>, onOk: (data: T) => void): void {
  if (!outcome.ok) {
    res.status(outcome.status).json(outcome.body);
    return;
  }
  onOk(outcome.data);
}

const internalError = (res: Response, label: string, error: unknown): void => {
  console.error(label, error);
  res.status(500).json({ error: 'Internal Server Error' });
};

// ============================================
// Rôles
// ============================================

// GET /api/orgs/:orgId/roles — Liste tous les rôles de l'organisation
router.get('/:orgId/roles', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await listRoles(req.user!.sub, String(req.params.orgId)), (roles) => res.json(roles));
  } catch (error) {
    internalError(res, 'GET Roles Error:', error);
  }
});

// POST /api/orgs/:orgId/roles — Créer un rôle custom
router.post('/:orgId/roles', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await createRole(req.user!.sub, String(req.params.orgId), req.body), (role) => res.status(201).json(role));
  } catch (error) {
    internalError(res, 'POST Role Error:', error);
  }
});

// PATCH /api/orgs/:orgId/roles/:roleId — Modifier un rôle
router.patch('/:orgId/roles/:roleId', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await updateRole(req.user!.sub, String(req.params.orgId), String(req.params.roleId), req.body), (role) => res.json(role));
  } catch (error) {
    internalError(res, 'PATCH Role Error:', error);
  }
});

// PUT /api/orgs/:orgId/roles/reorder — Réorganiser les rôles (hiérarchie)
router.put('/:orgId/roles/reorder', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await reorderRoles(req.user!.sub, String(req.params.orgId), req.body), (body) => res.status(200).json(body));
  } catch (error) {
    internalError(res, 'PUT Role Reorder Error:', error);
  }
});

// DELETE /api/orgs/:orgId/roles/:roleId — Supprimer un rôle custom
router.delete('/:orgId/roles/:roleId', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await deleteRole(req.user!.sub, String(req.params.orgId), String(req.params.roleId)), () => { res.status(204).send(); });
  } catch (error) {
    internalError(res, 'DELETE Role Error:', error);
  }
});

// ============================================
// Assignation de rôles aux membres
// ============================================

// GET /api/orgs/:orgId/roles/:roleId/members — Liste les membres d'un rôle
router.get('/:orgId/roles/:roleId/members', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await listRoleMembers(req.user!.sub, String(req.params.orgId), String(req.params.roleId)), (page) => res.json(page.items));
  } catch (error) {
    internalError(res, 'GET Role Members Error:', error);
  }
});

// POST /api/orgs/:orgId/roles/:roleId/members — Assigner un rôle à un membre
router.post('/:orgId/roles/:roleId/members', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await assignRoleMember(req.user!.sub, String(req.params.orgId), String(req.params.roleId), req.body), (memberRole) => res.status(201).json(memberRole));
  } catch (error) {
    internalError(res, 'POST Assign Role Error:', error);
  }
});

// DELETE /api/orgs/:orgId/roles/:roleId/members/:memberId — Retirer un rôle
router.delete('/:orgId/roles/:roleId/members/:memberId', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await removeRoleMember(req.user!.sub, String(req.params.orgId), String(req.params.roleId), String(req.params.memberId)), () => { res.status(204).send(); });
  } catch (error) {
    internalError(res, 'DELETE Remove Role Error:', error);
  }
});

// ============================================
// Permissions par espace, dossier et fichier
// ============================================

router.get('/:orgId/spaces/:spaceId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await getSpaceOverrides(req.user!.sub, String(req.params.orgId), String(req.params.spaceId)), (rows) => res.json(rows));
  } catch (error) {
    internalError(res, 'GET Space Permissions Error:', error);
  }
});

router.put('/:orgId/spaces/:spaceId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await setSpaceOverrides(req.user!.sub, String(req.params.orgId), String(req.params.spaceId), req.body), (rows) => res.json(rows));
  } catch (error) {
    internalError(res, 'PUT Space Permissions Error:', error);
  }
});

router.get('/:orgId/spaces/:spaceId/folders/:folderId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await getFolderOverrides(req.user!.sub, String(req.params.orgId), String(req.params.spaceId), String(req.params.folderId)), (rows) => res.json(rows));
  } catch (error) {
    internalError(res, 'GET Folder Permissions Error:', error);
  }
});

router.put('/:orgId/spaces/:spaceId/folders/:folderId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await setFolderOverrides(req.user!.sub, String(req.params.orgId), String(req.params.spaceId), String(req.params.folderId), req.body), (rows) => res.json(rows));
  } catch (error) {
    internalError(res, 'PUT Folder Permissions Error:', error);
  }
});

router.get('/:orgId/files/:fileId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await getFileOverrides(req.user!.sub, String(req.params.orgId), String(req.params.fileId)), (rows) => res.json(rows));
  } catch (error) {
    internalError(res, 'GET File Permissions Error:', error);
  }
});

router.put('/:orgId/files/:fileId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await setFileOverrides(req.user!.sub, String(req.params.orgId), String(req.params.fileId), req.body), (rows) => res.json(rows));
  } catch (error) {
    internalError(res, 'PUT File Permissions Error:', error);
  }
});

// ============================================
// Endpoint utilitaire : mon résumé de permissions
// ============================================

// GET /api/orgs/:orgId/my-permissions?spaceId=...&folderId=...&fileId=...
router.get('/:orgId/my-permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const resolved = await myPermissions(req.user!.sub, String(req.params.orgId), {
      spaceId: req.query.spaceId ? String(req.query.spaceId) : undefined,
      folderId: req.query.folderId ? String(req.query.folderId) : undefined,
      fileId: req.query.fileId ? String(req.query.fileId) : undefined,
    });
    if (!resolved) {
      res.status(403).json({ error: 'Vous n\'êtes pas membre de cette organisation' });
      return;
    }
    res.json({ permissions: resolved, registry: PERMISSION_REGISTRY, groups: PERMISSION_GROUPS });
  } catch (error) {
    internalError(res, 'GET My Permissions Error:', error);
  }
});

export default router;

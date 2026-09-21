import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { z } from 'zod';
import getPermission from '@/utils/getPermission.js';
import {
  PERMISSION_KEYS,
  PERMISSION_REGISTRY,
  permissionSchema,
  permissionValueSchema,
} from '@/config/permissions.config.js';
import { io } from '@/websocket/ws.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { resolveRoleEffectivePermissions } from '@/services/roleService.js';


const router = Router();

// ============================================
// Rôles
// ============================================

// GET /api/orgs/:orgId/roles — Liste tous les rôles de l'organisation
router.get('/:orgId/roles', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const roles = await prisma.role.findMany({
      where: { orgId },
      include: {
        permissions: true,
        _count: { select: { memberRoles: true } },
      },
      orderBy: { position: 'desc' },
    });

    res.json(roles.map(r => ({
      ...r,
      memberCount: r._count.memberRoles,
      _count: undefined,
    })));

  } catch (error) {
    console.error('GET Roles Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/orgs/:orgId/roles — Créer un rôle custom
const createRoleSchema = z.object({
  name: z.string().min(1).max(32),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  icon: z.string().max(32).optional(),
  // A custom role can never reach ADMIN (90) nor exceed MEMBER (10) without an
  // explicit decision from someone entitled to make it (see audit H2).
  position: z.number().int().min(1).max(89).optional(),
  permissions: z.record(
    permissionSchema,
    permissionValueSchema
  ).optional(),
});

router.post('/:orgId/roles', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent créer des rôles' });
      return;
    }

    const parsed = createRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    const { name, color, icon, position, permissions: permOverrides } = parsed.data;

    // On ne peut pas accorder à un rôle une permission qu'on ne détient pas
    // soi-même. Sans cette borne, ORG_ROLES devient une prise de contrôle
    // complète dès que la comparaison booléenne de H1 est corrigée.
    if (!perm.isOwner) {
      const escalating = Object.entries(permOverrides ?? {})
        .filter(([k, v]) => v === 'ALLOW' && !perm.permissions[k as keyof typeof perm.permissions]);
      if (escalating.length > 0) {
        res.status(403).json({
          error: 'Vous ne pouvez pas accorder une permission que vous ne possédez pas',
          permissions: escalating.map(([k]) => k),
        });
        return;
      }
    }

    // Vérifier l'unicité du nom dans l'organisation
    const existing = await prisma.role.findFirst({ where: { orgId, name } });
    if (existing) {
      res.status(409).json({ error: 'Un rôle avec ce nom existe déjà' });
      return;
    }

    // Créer le rôle avec les permissions (MEMBER par défaut si non spécifiées)
    const role = await prisma.role.create({
      data: {
        name,
        orgId,
        color: color || null,
        icon: icon || null,
        isSystem: false,
        position: position ?? 20,
        permissions: {
          create: PERMISSION_KEYS.map(perm => ({
            permission: perm,
            value: permOverrides?.[perm] || 'INHERIT',
          })),
        },
      },
      include: { permissions: true },
    });

    io.to(`org:${orgId}`).emit('roles:updated');

    res.status(201).json(role);

  } catch (error) {
    console.error('POST Role Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PATCH /api/orgs/:orgId/roles/:roleId — Modifier un rôle
const updateRoleSchema = z.object({
  name: z.string().min(1).max(32).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().nullable(),
  icon: z.string().max(32).optional().nullable(),
  permissions: z.record(
    permissionSchema,
    permissionValueSchema
  ).optional(),
});

router.patch('/:orgId/roles/:roleId', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les rôles' });
      return;
    }

    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role || role.orgId !== orgId) {
      res.status(404).json({ error: 'Rôle introuvable' });
      return;
    }

    // Protéger le rôle OWNER
    if (role.name === 'OWNER') {
      res.status(403).json({ error: 'Le rôle OWNER ne peut pas être modifié' });
      return;
    }

    const parsed = updateRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    const { name, color, icon, permissions: permUpdates } = parsed.data;

    // Même borne anti-escalade qu'à la création (cf. H1/H2) : on ne peut pas
    // accorder par édition une permission qu'on ne détient pas soi-même.
    if (!perm.isOwner) {
      const escalating = Object.entries(permUpdates ?? {})
        .filter(([k, v]) => v === 'ALLOW' && !perm.permissions[k as keyof typeof perm.permissions]);
      if (escalating.length > 0) {
        res.status(403).json({
          error: 'Vous ne pouvez pas accorder une permission que vous ne possédez pas',
          permissions: escalating.map(([k]) => k),
        });
        return;
      }
    }

    // Mettre à jour les métadonnées du rôle
    await prisma.role.update({
      where: { id: roleId },
      data: {
        ...(name !== undefined && role.name !== 'OWNER' ? { name } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(icon !== undefined ? { icon } : {}),
      },
    });

    // Mettre à jour les permissions si fournies
    if (permUpdates) {
      for (const [permKey, value] of Object.entries(permUpdates)) {
        if (!PERMISSION_KEYS.includes(permKey as any)) continue;
        await prisma.rolePermission.upsert({
          where: { roleId_permission: { roleId, permission: permKey } },
          create: { roleId, permission: permKey, value },
          update: { value },
        });
      }
    }

    const result = await prisma.role.findUnique({
      where: { id: roleId },
      include: { permissions: true },
    });

    io.to(`org:${orgId}`).emit('roles:updated');

    res.json(result);

  } catch (error) {
    console.error('PATCH Role Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/orgs/:orgId/roles/reorder — Réorganiser les rôles (hiérarchie)
const reorderRolesSchema = z.object({
  roleIds: z.array(z.string()), // ID des rôles ordonnés (du plus haut = index 0, au plus bas = fin du tableau)
});

router.put('/:orgId/roles/reorder', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les rôles' });
      return;
    }

    const parsed = reorderRolesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    const { roleIds } = parsed.data;

    // Pour que la hiérarchie soit "le plus grand nombre = le plus fort",
    // si l'index 0 est le plus haut rôle dans l'UI, on lui donne position = (total - index)
    // Mais on peut simplement dire : position = (total - index) * 10
    const total = roleIds.length;

    await prisma.$transaction(
      roleIds.map((id, index) =>
        prisma.role.update({
          where: { id, orgId },
          data: { position: (total - index) * 10 },
        })
      )
    );

    io.to(`org:${orgId}`).emit('roles:updated');

    res.status(200).json({ message: 'Rôles réordonnés avec succès' });

  } catch (error) {
    console.error('PUT Role Reorder Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/orgs/:orgId/roles/:roleId — Supprimer un rôle custom
router.delete('/:orgId/roles/:roleId', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent supprimer des rôles' });
      return;
    }

    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role || role.orgId !== orgId) {
      res.status(404).json({ error: 'Rôle introuvable' });
      return;
    }

    if (role.name === 'OWNER') {
      res.status(403).json({ error: 'Le rôle OWNER ne peut pas être supprimé' });
      return;
    }

    await prisma.role.delete({ where: { id: roleId } });
    
    io.to(`org:${orgId}`).emit('roles:updated');
    
    res.status(204).send();

  } catch (error) {
    console.error('DELETE Role Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ============================================
// Assignation de rôles aux membres
// ============================================

// GET /api/orgs/:orgId/roles/:roleId/members — Liste les membres d'un rôle
router.get('/:orgId/roles/:roleId/members', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Le rôle doit appartenir à l'organisation contre laquelle les droits
    // viennent d'être résolus — sans ce recoupement, l'autorisation porte sur
    // une org et l'effet sur une autre (audit P1). Même contrôle que le POST
    // d'assignation ci-dessous.
    const role = await prisma.role.findFirst({
      where: { id: roleId, orgId },
      select: { id: true },
    });
    if (!role) {
      res.status(404).json({ error: 'Rôle introuvable' });
      return;
    }

    const members = await prisma.memberRole.findMany({
      where: { roleId, member: { organizationId: orgId } },
      include: {
        member: {
          // Liste blanche stricte : `user: true` renvoyait la ligne User
          // entière, donc encryptedPrivateKey / keyIv / pinSalt en clair
          // (audit P1, récurrence de C5).
          include: { user: { select: PUBLIC_USER_SELECT } },
        },
      },
    });

    res.json(members.map(mr => ({
      id: mr.id,
      memberId: mr.memberId,
      user: mr.member.user,
      assignedAt: mr.assignedAt,
    })));

  } catch (error) {
    console.error('GET Role Members Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/orgs/:orgId/roles/:roleId/members — Assigner un rôle à un membre
const assignRoleSchema = z.object({
  memberId: z.string().min(1),
});

router.post('/:orgId/roles/:roleId/members', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent assigner des rôles' });
      return;
    }

    const parsed = assignRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'memberId requis' });
      return;
    }

    const { memberId } = parsed.data;

    // Vérifier que le membre et le rôle appartiennent à la même org
    const [member, role] = await Promise.all([
      prisma.orgMember.findUnique({ where: { id: memberId } }),
      prisma.role.findUnique({ where: { id: roleId } }),
    ]);

    if (!member || member.organizationId !== orgId) {
      res.status(404).json({ error: 'Membre introuvable dans cette organisation' });
      return;
    }
    if (!role || role.orgId !== orgId) {
      res.status(404).json({ error: 'Rôle introuvable' });
      return;
    }

    // Protéger l'assignation du rôle OWNER
    if (role.isSystem && role.name === 'OWNER' && perm.role !== 'OWNER') {
      res.status(403).json({ error: 'Seul le propriétaire peut assigner le rôle OWNER' });
      return;
    }

    // Même borne anti-escalade qu'à la création et à l'édition d'un rôle
    // (H1/H2) : assigner un rôle, c'est accorder ses permissions. Sans ce
    // contrôle, ORG_ROLES seul suffisait à s'octroyer ADMIN — qui porte ALLOW
    // sur toutes les permissions — et donc à prendre le contrôle complet de
    // l'organisation (audit P3).
    if (!perm.isOwner) {
      const grantedByRole = await resolveRoleEffectivePermissions(role.id, role.name);
      const escalating = PERMISSION_KEYS.filter(
        k => grantedByRole[k] === 'ALLOW' && !perm.permissions[k]
      );
      if (escalating.length > 0) {
        res.status(403).json({
          error: 'Vous ne pouvez pas assigner un rôle accordant des permissions que vous ne possédez pas',
          permissions: escalating,
        });
        return;
      }
    }

    const memberRole = await prisma.memberRole.upsert({
      where: { memberId_roleId: { memberId, roleId } },
      create: { memberId, roleId },
      update: {},
    });

    res.status(201).json(memberRole);

  } catch (error) {
    console.error('POST Assign Role Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/orgs/:orgId/roles/:roleId/members/:memberId — Retirer un rôle
router.delete('/:orgId/roles/:roleId/members/:memberId', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const memberId = String(req.params.memberId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent retirer des rôles' });
      return;
    }

    await prisma.memberRole.deleteMany({
      where: { memberId, roleId },
    });

    res.status(204).send();

  } catch (error) {
    console.error('DELETE Remove Role Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ============================================
// Permissions par espace
// ============================================

// GET /api/orgs/:orgId/spaces/:spaceId/permissions — Permissions d'un espace
router.get('/:orgId/spaces/:spaceId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId, spaceId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const permissions = await prisma.spacePermission.findMany({
      where: { spaceId },
      include: { role: { select: { id: true, name: true, color: true } } },
    });

    res.json(permissions);

  } catch (error) {
    console.error('GET Space Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/orgs/:orgId/spaces/:spaceId/permissions — Mettre à jour les overrides d'un espace
const setPermissionsSchema = z.object({
  overrides: z.array(z.object({
    roleId: z.string().optional().nullable(),
    userId: z.string().optional().nullable(),
    permission: permissionSchema,
    value: permissionValueSchema,
  })),
});

router.put('/:orgId/spaces/:spaceId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId, spaceId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les permissions' });
      return;
    }

    const parsed = setPermissionsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    // Remplacer tous les overrides de cet espace
    await prisma.$transaction(async (tx) => {
      await tx.spacePermission.deleteMany({ where: { spaceId } });
      if (parsed.data.overrides.length > 0) {
        await tx.spacePermission.createMany({
          data: parsed.data.overrides.map(o => ({
            spaceId,
            roleId: o.roleId || null,
            userId: o.userId || null,
            permission: o.permission,
            value: o.value,
          })),
        });
      }
    });

    const result = await prisma.spacePermission.findMany({
      where: { spaceId },
      include: { role: { select: { id: true, name: true, color: true } } },
    });

    res.json(result);

  } catch (error) {
    console.error('PUT Space Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ============================================
// Permissions par dossier
// ============================================

// GET /api/orgs/:orgId/spaces/:spaceId/folders/:folderId/permissions
router.get('/:orgId/spaces/:spaceId/folders/:folderId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const spaceId = String(req.params.spaceId);
    const folderId = String(req.params.folderId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId, spaceId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Le dossier doit appartenir à l'espace ET à l'organisation contre
    // lesquels les droits viennent d'être résolus : sans ce recoupement,
    // l'autorisation porte sur une org et l'effet sur une autre — un
    // deleteMany effaçait les overrides (DENY compris) d'un tenant voisin
    // (audit P10).
    const folder = await prisma.folder.findFirst({
      where: { id: folderId, orgId, workspaceId: spaceId },
      select: { id: true },
    });
    if (!folder) {
      res.status(404).json({ error: 'Dossier introuvable dans cet espace' });
      return;
    }

    const permissions = await prisma.folderPermission.findMany({
      where: { folderId },
      include: { role: { select: { id: true, name: true, color: true } } },
    });

    res.json(permissions);

  } catch (error) {
    console.error('GET Folder Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/orgs/:orgId/spaces/:spaceId/folders/:folderId/permissions
router.put('/:orgId/spaces/:spaceId/folders/:folderId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const spaceId = String(req.params.spaceId);
    const folderId = String(req.params.folderId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId, spaceId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les permissions' });
      return;
    }

    // Le dossier doit appartenir à l'espace ET à l'organisation contre
    // lesquels les droits viennent d'être résolus : sans ce recoupement,
    // l'autorisation porte sur une org et l'effet sur une autre — un
    // deleteMany effaçait les overrides (DENY compris) d'un tenant voisin
    // (audit P10).
    const folder = await prisma.folder.findFirst({
      where: { id: folderId, orgId, workspaceId: spaceId },
      select: { id: true },
    });
    if (!folder) {
      res.status(404).json({ error: 'Dossier introuvable dans cet espace' });
      return;
    }

    const parsed = setPermissionsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.folderPermission.deleteMany({ where: { folderId } });
      if (parsed.data.overrides.length > 0) {
        await tx.folderPermission.createMany({
          data: parsed.data.overrides.map(o => ({
            folderId,
            roleId: o.roleId || null,
            userId: o.userId || null,
            permission: o.permission,
            value: o.value,
          })),
        });
      }
    });

    const result = await prisma.folderPermission.findMany({
      where: { folderId },
      include: { role: { select: { id: true, name: true, color: true } } },
    });

    res.json(result);

  } catch (error) {
    console.error('PUT Folder Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ============================================
// Permissions par fichier (partage)
// ============================================

// GET /api/orgs/:orgId/files/:fileId/permissions
router.get('/:orgId/files/:fileId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const fileId = String(req.params.fileId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Le fichier doit appartenir à l'organisation contre laquelle les droits
    // viennent d'être résolus (audit P10) — même recoupement que celui
    // effectué en interne par resolvePermissionsFull pour les cibles space.
    const file = await prisma.storedFile.findFirst({
      where: { id: fileId, orgId },
      select: { id: true },
    });
    if (!file) {
      res.status(404).json({ error: 'Fichier introuvable dans cette organisation' });
      return;
    }

    const permissions = await prisma.filePermission.findMany({
      where: { fileId },
      include: { role: { select: { id: true, name: true, color: true } } },
    });

    res.json(permissions);

  } catch (error) {
    console.error('GET File Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/orgs/:orgId/files/:fileId/permissions
router.put('/:orgId/files/:fileId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const fileId = String(req.params.fileId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les permissions' });
      return;
    }

    // Le fichier doit appartenir à l'organisation contre laquelle les droits
    // viennent d'être résolus (audit P10) — même recoupement que celui
    // effectué en interne par resolvePermissionsFull pour les cibles space.
    const file = await prisma.storedFile.findFirst({
      where: { id: fileId, orgId },
      select: { id: true },
    });
    if (!file) {
      res.status(404).json({ error: 'Fichier introuvable dans cette organisation' });
      return;
    }

    const parsed = setPermissionsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.filePermission.deleteMany({ where: { fileId } });
      if (parsed.data.overrides.length > 0) {
        await tx.filePermission.createMany({
          data: parsed.data.overrides.map(o => ({
            fileId,
            roleId: o.roleId || null,
            userId: o.userId || null,
            permission: o.permission,
            value: o.value,
          })),
        });
      }
    });

    const result = await prisma.filePermission.findMany({
      where: { fileId },
      include: { role: { select: { id: true, name: true, color: true } } },
    });

    res.json(result);

  } catch (error) {
    console.error('PUT File Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ============================================
// Endpoint utilitaire : mon résumé de permissions
// ============================================

// GET /api/orgs/:orgId/my-permissions?spaceId=...&folderId=...&fileId=...
router.get('/:orgId/my-permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;
    const spaceId = req.query.spaceId ? String(req.query.spaceId) : undefined;
    const folderId = req.query.folderId ? String(req.query.folderId) : undefined;
    const fileId = req.query.fileId ? String(req.query.fileId) : undefined;

    const { resolvePermissions } = await import('@/utils/resolvePermission.js');
    const resolved = await resolvePermissions(userId, { orgId, spaceId, folderId, fileId });

    if (!resolved) {
      res.status(403).json({ error: 'Vous n\'êtes pas membre de cette organisation' });
      return;
    }

    res.json({
      permissions: resolved,
      registry: PERMISSION_REGISTRY,
    });

  } catch (error) {
    console.error('GET My Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

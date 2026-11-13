import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { z } from 'zod';
import getPermission, { invalidateUserPermissions } from '@/utils/getPermission.js';
import {
  PERMISSION_KEYS,
  PERMISSION_REGISTRY,
  PERMISSION_GROUPS,
  OVERRIDABLE_KEYS,
  permissionInputSchema,
  permissionValueSchema,
  expandPermissionInput,
  normalizeOverrides,
  isPermissionKey,
  type OverrideLevel,
  type Permission,
  type PermissionValue,
} from '@/config/permissions.config.js';
import { io } from '@/websocket/ws.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import {
  resolveRoleEffectivePermissions,
  canActOnMember,
  canActOnRole,
  checkOverrideChange,
  effectiveRoleValues,
  getMemberRank,
  isSystemRole,
} from '@/services/roleService.js';
import { isSpaceMember } from '@/utils/access.js';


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

    // Permissions au format actuel et complètes : anciennes clés converties,
    // clés jamais écrites remplacées par la valeur effective du rôle système.
    res.json(roles.map(r => {
      const values = effectiveRoleValues(r.permissions, r.name);
      return {
        ...r,
        permissions: PERMISSION_KEYS.map(permission => ({ permission, value: values[permission] })),
        memberCount: r._count.memberRoles,
        _count: undefined,
      };
    }));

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
    permissionInputSchema,
    permissionValueSchema
  ).optional(),
});

router.post('/:orgId/roles', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent créer des rôles' });
      return;
    }

    const parsed = createRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    const { name, color, icon, position } = parsed.data;
    const permOverrides = parsed.data.permissions ? expandPermissionInput(parsed.data.permissions) : undefined;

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

    // Un délégué ne crée pas de rôle au-dessus du sien (audit QA6).
    if (!perm.isOwner && !(await canActOnRole(userId, orgId, { position: position ?? 20 }))) {
      res.status(403).json({ error: 'Vous ne pouvez pas créer un rôle de rang égal ou supérieur au vôtre' });
      return;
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
    permissionInputSchema,
    permissionValueSchema
  ).optional(),
});

router.patch('/:orgId/roles/:roleId', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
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

    const { name, color, icon } = parsed.data;
    const permUpdates = parsed.data.permissions ? expandPermissionInput(parsed.data.permissions) : undefined;

    if (!perm.isOwner) {
      // Hiérarchie : un délégué ne modifie que les rôles strictement en
      // dessous du sien — passer ADMIN tout entier à DENY désarmait d'un coup
      // tous les administrateurs (audit QA6).
      if (!(await canActOnRole(userId, orgId, role))) {
        res.status(403).json({ error: 'Vous ne pouvez pas modifier un rôle de rang égal ou supérieur au vôtre' });
        return;
      }

      // Même borne anti-escalade qu'à la création (cf. H1/H2), étendue au
      // retrait : toute valeur modifiée (ALLOW, DENY ou INHERIT) sur une
      // permission que l'acteur ne détient pas est refusée (audit QA6).
      const current = await prisma.rolePermission.findMany({ where: { roleId }, select: { permission: true, value: true } });
      const currentValue = effectiveRoleValues(current, role.name);
      const touching = Object.entries(permUpdates ?? {})
        .filter(([k, v]) => currentValue[k as Permission] !== v && !perm.permissions[k as Permission]);
      if (touching.length > 0) {
        res.status(403).json({
          error: 'Vous ne pouvez pas modifier une permission que vous ne possédez pas',
          permissions: touching.map(([k]) => k),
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
        if (!isPermissionKey(permKey)) continue;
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
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les rôles' });
      return;
    }

    const parsed = reorderRolesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    const { roleIds } = parsed.data;

    if (!perm.isOwner) {
      // Un délégué ne fait que permuter, entre eux, les rôles strictement en
      // dessous du sien : ils échangent leurs positions actuelles, les rôles
      // égaux ou supérieurs ne bougent pas. Sans cette borne, il plaçait son
      // propre rôle au-dessus d'ADMIN (audit QA6).
      const actorRank = await getMemberRank(orgId, userId);
      const roles = await prisma.role.findMany({ where: { id: { in: roleIds }, orgId }, select: { id: true, position: true } });
      const byId = new Map(roles.map(r => [r.id, r]));
      const movable = roleIds.map(id => byId.get(id)).filter((r): r is { id: string; position: number } => !!r && r.position < actorRank);
      const positions = movable.map(r => r.position).sort((a, b) => b - a);

      await prisma.$transaction(
        movable.map((r, index) => prisma.role.update({ where: { id: r.id, orgId }, data: { position: positions[index] } }))
      );
    } else {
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
    }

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
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent supprimer des rôles' });
      return;
    }

    const role = await prisma.role.findUnique({ where: { id: roleId } });
    if (!role || role.orgId !== orgId) {
      res.status(404).json({ error: 'Rôle introuvable' });
      return;
    }

    // Les quatre rôles système sont non supprimables : supprimer ADMIN
    // rétrogradait tous les administrateurs à MEMBER (audit QA6).
    if (isSystemRole(role)) {
      res.status(403).json({ error: 'Un rôle système ne peut pas être supprimé' });
      return;
    }

    if (!perm.isOwner && !(await canActOnRole(userId, orgId, role))) {
      res.status(403).json({ error: 'Vous ne pouvez pas supprimer un rôle de rang égal ou supérieur au vôtre' });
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
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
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
    if (role.isSystem && role.name === 'OWNER' && !perm.isOwner) {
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

    // Hiérarchie : on n'assigne que des rôles strictement en dessous du sien
    // (audit QA6).
    if (!perm.isOwner && !(await canActOnRole(userId, orgId, role))) {
      res.status(403).json({ error: 'Vous ne pouvez pas assigner un rôle de rang égal ou supérieur au vôtre' });
      return;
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
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent retirer des rôles' });
      return;
    }

    // Le rôle ET le membre doivent appartenir à l'organisation contre laquelle
    // les droits viennent d'être résolus — même recoupement que le POST
    // ci-dessus. L'autorisation portait sur une org, l'effet sur n'importe
    // laquelle (audits C6, P10, QA10).
    const [member, role] = await Promise.all([
      prisma.orgMember.findFirst({ where: { id: memberId, organizationId: orgId }, select: { id: true, userId: true } }),
      prisma.role.findFirst({ where: { id: roleId, orgId }, select: { id: true, name: true, position: true } }),
    ]);
    if (!member || !role) {
      res.status(404).json({ error: 'Membre ou rôle introuvable dans cette organisation' });
      return;
    }
    if (role.name === 'OWNER' && !perm.isOwner) {
      res.status(403).json({ error: 'Seul le propriétaire peut retirer le rôle OWNER' });
      return;
    }

    // Hiérarchie : ni un rôle, ni un membre de rang égal ou supérieur
    // (audit QA6).
    if (!perm.isOwner && (
      !(await canActOnRole(userId, orgId, role)) ||
      !(await canActOnMember(userId, orgId, member.userId))
    )) {
      res.status(403).json({ error: 'Vous ne pouvez pas agir sur un rôle ou un membre de rang égal ou supérieur au vôtre' });
      return;
    }

    await prisma.memberRole.deleteMany({
      where: { memberId: member.id, roleId: role.id },
    });
    invalidateUserPermissions(member.userId);

    io.to(`org:${orgId}`).emit('roles:updated');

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

    // ORG_ROLES ou membre de l'espace : les surcharges d'un espace étaient
    // lisibles par tout membre de l'org (audit QA3).
    const perm = await getPermission(userId, { orgId });
    const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true } });
    if (!perm || !space || (!perm.permissions['ORG_ROLES'] && !(await isSpaceMember(userId, spaceId, perm)))) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const permissions = await prisma.spacePermission.findMany({ where: { spaceId } });

    res.json(await presentOverrides(permissions, 'space'));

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
    // Ancienne clé acceptée (client pas encore à jour) : convertie ci-dessous.
    permission: permissionInputSchema,
    value: permissionValueSchema,
  })),
});

type ParsedOverride = { roleId: string | null; userId: string | null; permission: Permission; value: PermissionValue };

/**
 * Corps d'une requête de surcharges → liste au format actuel, sans INHERIT.
 * Refuse toute clé que le niveau n'accepte pas : une permission
 * d'organisation ne se redéfinit pas dans un space, un dossier ou un fichier.
 */
function parseOverrides(body: unknown, level: OverrideLevel):
  { ok: true; overrides: ParsedOverride[] } | { ok: false; status: number; body: Record<string, unknown> } {
  const parsed = setPermissionsSchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, status: 400, body: { error: 'Données invalides', details: parsed.error.flatten() } };
  }
  const byTarget = new Map<string, { roleId: string | null; userId: string | null; input: Record<string, PermissionValue> }>();
  for (const o of parsed.data.overrides) {
    const k = `${o.roleId || ''}|${o.userId || ''}`;
    let g = byTarget.get(k);
    if (!g) byTarget.set(k, g = { roleId: o.roleId || null, userId: o.userId || null, input: {} });
    g.input[o.permission] = o.value;
  }
  const overrides: ParsedOverride[] = [];
  const refused = new Set<string>();
  for (const g of byTarget.values()) {
    for (const [permission, value] of Object.entries(expandPermissionInput(g.input)) as [Permission, PermissionValue][]) {
      if (!OVERRIDABLE_KEYS[level].has(permission)) {
        refused.add(permission);
        continue;
      }
      if (value !== 'INHERIT') overrides.push({ roleId: g.roleId, userId: g.userId, permission, value });
    }
  }
  if (refused.size > 0) {
    return { ok: false, status: 400, body: { error: 'Ces permissions ne se règlent pas à ce niveau', permissions: [...refused] } };
  }
  return { ok: true, overrides };
}

/** Surcharges stockées → format actuel, avec le rôle joint pour l'affichage. */
async function presentOverrides(
  rows: Array<{ roleId: string | null; userId: string | null; permission: string; value: string }>,
  level: OverrideLevel
) {
  const normalized = normalizeOverrides(rows, level);
  const roleIds = [...new Set(normalized.map(o => o.roleId).filter((id): id is string => !!id))];
  const roles = roleIds.length
    ? await prisma.role.findMany({ where: { id: { in: roleIds } }, select: { id: true, name: true, color: true } })
    : [];
  const roleById = new Map(roles.map(r => [r.id, r]));
  return normalized.map(o => ({ ...o, role: o.roleId ? roleById.get(o.roleId) ?? null : null }));
}

router.put('/:orgId/spaces/:spaceId/permissions', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true, ownerId: true } });
    if (!space) {
      res.status(404).json({ error: 'Espace introuvable dans cette organisation' });
      return;
    }

    // Qui règle les permissions d'un space :
    //   - le propriétaire de l'org, ou ORG_ROLES (résolu au niveau org, sans
    //     spaceId : une surcharge déjà obtenue ne doit pas justifier la
    //     suivante, audit QA3) ;
    //   - le propriétaire du space, jusqu'à son propre rang ;
    //   - un membre du space qui y détient SPACE_PERMISSIONS, strictement
    //     sous son rang. checkOverrideChange borne dans les deux derniers cas
    //     ce qu'il peut toucher aux permissions qu'il détient dans CE space.
    const orgPerm = await getPermission(userId, { orgId });
    if (!orgPerm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }
    let actorPerm: { isOwner: boolean; permissions: Partial<Record<string, boolean>> } = orgPerm;
    let allowEqualRank = false;
    if (!orgPerm.isOwner && !orgPerm.permissions['ORG_ROLES']) {
      const spacePerm = await getPermission(userId, { orgId, spaceId });
      const isSpaceOwner = space.ownerId === userId;
      if (!spacePerm || !(await isSpaceMember(userId, spaceId, spacePerm))
          || (!isSpaceOwner && !spacePerm.permissions['SPACE_PERMISSIONS'])) {
        res.status(403).json({ error: 'Vous ne pouvez pas modifier les permissions de ce space' });
        return;
      }
      actorPerm = spacePerm;
      allowEqualRank = isSpaceOwner;
    }

    const parsed = parseOverrides(req.body, 'space');
    if (!parsed.ok) {
      res.status(parsed.status).json(parsed.body);
      return;
    }

    const previous = normalizeOverrides(await prisma.spacePermission.findMany({ where: { spaceId } }), 'space');
    const refusal = await checkOverrideChange(orgId, userId, actorPerm, previous, parsed.overrides, { allowEqualRank });
    if (refusal) {
      res.status(refusal.status).json(refusal);
      return;
    }

    // Remplacer tous les overrides de cet espace (les anciennes clés partent
    // avec : on n'écrit que le format actuel).
    await prisma.$transaction(async (tx) => {
      await tx.spacePermission.deleteMany({ where: { spaceId } });
      if (parsed.overrides.length > 0) {
        await tx.spacePermission.createMany({
          data: parsed.overrides.map(o => ({ spaceId, ...o })),
        });
      }
    });

    io.to(`org:${orgId}`).emit('space:permissions-updated', { spaceId });

    res.json(await presentOverrides(await prisma.spacePermission.findMany({ where: { spaceId } }), 'space'));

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

    const permissions = await prisma.folderPermission.findMany({ where: { folderId } });

    res.json(await presentOverrides(permissions, 'folder'));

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

    // Résolu au niveau org (audit QA3).
    const perm = await getPermission(userId, { orgId });
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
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

    const parsed = parseOverrides(req.body, 'folder');
    if (!parsed.ok) {
      res.status(parsed.status).json(parsed.body);
      return;
    }

    const previous = normalizeOverrides(await prisma.folderPermission.findMany({ where: { folderId } }), 'folder');
    const refusal = await checkOverrideChange(orgId, userId, perm, previous, parsed.overrides);
    if (refusal) {
      res.status(refusal.status).json(refusal);
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.folderPermission.deleteMany({ where: { folderId } });
      if (parsed.overrides.length > 0) {
        await tx.folderPermission.createMany({
          data: parsed.overrides.map(o => ({ folderId, ...o })),
        });
      }
    });

    res.json(await presentOverrides(await prisma.folderPermission.findMany({ where: { folderId } }), 'folder'));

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

    const permissions = await prisma.filePermission.findMany({ where: { fileId } });

    res.json(await presentOverrides(permissions, 'file'));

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
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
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

    const parsed = parseOverrides(req.body, 'file');
    if (!parsed.ok) {
      res.status(parsed.status).json(parsed.body);
      return;
    }

    const previous = normalizeOverrides(await prisma.filePermission.findMany({ where: { fileId } }), 'file');
    const refusal = await checkOverrideChange(orgId, userId, perm, previous, parsed.overrides);
    if (refusal) {
      res.status(refusal.status).json(refusal);
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.filePermission.deleteMany({ where: { fileId } });
      if (parsed.overrides.length > 0) {
        await tx.filePermission.createMany({
          data: parsed.overrides.map(o => ({ fileId, ...o })),
        });
      }
    });

    res.json(await presentOverrides(await prisma.filePermission.findMany({ where: { fileId } }), 'file'));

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
      groups: PERMISSION_GROUPS,
    });

  } catch (error) {
    console.error('GET My Permissions Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

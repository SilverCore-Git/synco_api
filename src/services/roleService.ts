import { prisma } from '@/lib/prisma.js';
import {
  SYSTEM_ROLES,
  SYSTEM_ROLE_DEFAULTS,
  PERMISSION_KEYS,
  normalizePermissionValues,
  type Permission,
  type PermissionValue,
} from '@/config/permissions.config.js';

/**
 * Crée les 4 rôles système (OWNER, ADMIN, MEMBER, GUEST) pour une organisation.
 * Appelé automatiquement à la création d'une organisation.
 *
 * Chaque rôle est créé avec ses permissions par défaut issues du PERMISSION_REGISTRY.
 */
export async function createSystemRoles(orgId: string): Promise<void> {

  const roleColors: Record<string, string> = {
    OWNER: '#f59e0b',  // Ambre
    ADMIN: '#ef4444',  // Rouge
    MEMBER: '#3b82f6', // Bleu
    GUEST: '#6b7280',  // Gris
  };

  const roleIcons: Record<string, string> = {
    OWNER: 'bi-star-fill',
    ADMIN: 'bi-shield-fill',
    MEMBER: 'bi-person-fill',
    GUEST: 'bi-eye-fill',
  };

  const rolePositions: Record<string, number> = {
    OWNER: 100,
    ADMIN: 90,
    MEMBER: 10,
    GUEST: 0,
  };

  for (const roleName of SYSTEM_ROLES) {
    const defaults = SYSTEM_ROLE_DEFAULTS[roleName];

    await prisma.role.create({
      data: {
        name: roleName,
        orgId,
        // Les quatre rôles système sont non supprimables (audits QA6 / QA20).
        isSystem: true,
        color: roleColors[roleName] || null,
        icon: roleIcons[roleName] || null,
        position: rolePositions[roleName] || 0,
        permissions: {
          create: PERMISSION_KEYS.map(perm => ({
            permission: perm,
            value: defaults[perm] || 'DENY',
          })),
        },
      },
    });
  }
}

/**
 * Assigne un rôle système à un membre de l'organisation.
 * Utilisé à l'ajout d'un membre ou à la migration.
 */
export async function assignSystemRole(
  orgId: string,
  memberId: string,
  roleName: string
): Promise<void> {
  const role = await prisma.role.findFirst({
    where: { orgId, name: roleName },
  });

  if (!role) {
    console.warn(`[Roles] Rôle système '${roleName}' introuvable pour org ${orgId}`);
    return;
  }

  await prisma.memberRole.upsert({
    where: {
      memberId_roleId: { memberId, roleId: role.id },
    },
    create: {
      memberId,
      roleId: role.id,
    },
    update: {},
  });
}

/**
 * Migre les organisations existantes qui n'ont pas encore de rôles système.
 * Crée les rôles et assigne chaque membre existant selon son champ legacy `role`.
 */
export async function migrateExistingOrgs(): Promise<void> {
  const orgsWithoutRoles = await prisma.organization.findMany({
    where: {
      roles: { none: {} },
    },
    include: {
      members: true,
    },
  });

  if (orgsWithoutRoles.length === 0) return;

  console.log(`[Roles] Migration : ${orgsWithoutRoles.length} organisation(s) à migrer...`);

  for (const org of orgsWithoutRoles) {
    try {
      // Créer les rôles système
      await createSystemRoles(org.id);

      // Assigner chaque membre selon son rôle legacy
      for (const member of org.members) {
        const legacyRole = member.role || 'MEMBER';
        const mappedRole = mapLegacyRole(legacyRole);
        await assignSystemRole(org.id, member.id, mappedRole);
      }

      console.log(`[Roles] ✅ Organisation "${org.id}" migrée (${org.members.length} membre(s))`);
    } catch (err) {
      console.error(`[Roles] ❌ Erreur migration org "${org.id}":`, err);
    }
  }
}

/** Convertit un rôle legacy en nom de rôle système */
function mapLegacyRole(legacy: string): string {
  const mapping: Record<string, string> = {
    'OWNER': 'OWNER',
    'ADMIN': 'ADMIN',
    'MODERATOR': 'ADMIN',
    'admin': 'ADMIN',
    'member': 'MEMBER',
    'MEMBER': 'MEMBER',
  };
  return mapping[legacy] || 'MEMBER';
}

/**
 * Permissions effectives accordées par un rôle : les lignes `RolePermission`
 * en base, complétées par les defaults système pour les clés absentes ou
 * laissées à `INHERIT`.
 *
 * Sert à empêcher qu'assigner un rôle ne devienne un chemin d'escalade :
 * la borne anti-escalade de H1/H2 ne couvrait que l'écriture déclarative des
 * permissions (création/édition d'un rôle), pas le rattachement d'un membre à
 * un rôle qui les porte déjà (audit P3).
 */
export async function resolveRoleEffectivePermissions(
  roleId: string,
  roleName: string
): Promise<Record<Permission, PermissionValue>> {
  const dbPerms = await prisma.rolePermission.findMany({ where: { roleId } });
  return effectiveRoleValues(dbPerms, roleName);
}

/**
 * Valeurs d'un rôle au format actuel : lignes en base (anciennes clés
 * converties), complétées par les defaults système pour les clés absentes
 * ou laissées à `INHERIT`.
 */
export function effectiveRoleValues(
  rows: ReadonlyArray<{ permission: string; value: string }>,
  roleName: string
): Record<Permission, PermissionValue> {
  const stored = normalizePermissionValues(rows);
  const systemDefaults = SYSTEM_ROLE_DEFAULTS[roleName];
  const effective = {} as Record<Permission, PermissionValue>;
  for (const key of PERMISSION_KEYS) {
    const value = stored[key];
    effective[key] = value && value !== 'INHERIT' ? value : (systemDefaults?.[key] ?? 'INHERIT');
  }
  return effective;
}

// ============================================
// Hiérarchie (audit QA6)
// ============================================

/** Rang du propriétaire réel de l'organisation : au-dessus de tout rôle. */
export const ORG_OWNER_RANK = 9999;

/** Un rôle système se reconnaît à son nom, même sur une org créée avant que
 *  `isSystem` ne soit posé sur les quatre rôles. */
export function isSystemRole(role: { name: string; isSystem: boolean }): boolean {
  return role.isSystem || (SYSTEM_ROLES as readonly string[]).includes(role.name);
}

/**
 * Rang d'un membre : position la plus haute parmi ses rôles, celle de MEMBER
 * s'il n'en a aucun, -1 s'il n'est pas membre. Le propriétaire réel de l'org
 * est au-dessus de tout.
 */
export async function getMemberRank(orgId: string, userId: string): Promise<number> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
  if (org?.ownerId === userId) return ORG_OWNER_RANK;

  const member = await prisma.orgMember.findFirst({
    where: { organizationId: orgId, userId },
    select: { memberRoles: { select: { role: { select: { position: true } } } } },
  });
  if (!member) return -1;
  if (member.memberRoles.length === 0) {
    const memberRole = await prisma.role.findFirst({ where: { orgId, name: 'MEMBER' }, select: { position: true } });
    return memberRole?.position ?? 10;
  }
  return Math.max(...member.memberRoles.map(mr => mr.role.position));
}

/**
 * Un non-propriétaire n'agit que sur ce qui est strictement en dessous de
 * lui : les bornes H2/P3 limitaient ce qu'un délégué peut accorder, jamais ce
 * qu'il peut retirer ni sur qui — un modérateur destituait ou expulsait les
 * administrateurs (audit QA6).
 */
export async function canActOnMember(actorId: string, orgId: string, targetUserId: string): Promise<boolean> {
  const [actor, target] = await Promise.all([
    getMemberRank(orgId, actorId),
    getMemberRank(orgId, targetUserId),
  ]);
  return actor > target;
}

export async function canActOnRole(actorId: string, orgId: string, role: { position: number }): Promise<boolean> {
  return (await getMemberRank(orgId, actorId)) > role.position;
}

export interface OverrideInput {
  roleId?: string | null;
  userId?: string | null;
  permission: string;
  value: string;
}

/**
 * Contrôle d'une réécriture de surcharges (espace, dossier, fichier).
 *
 * `perm` doit être résolu au niveau ORGANISATION : avec un spaceId, une
 * surcharge déjà obtenue servait de justification à la suivante (audit QA3).
 *
 * - les rôles et utilisateurs ciblés appartiennent à l'org ;
 * - un non-propriétaire ne touche (ajout, retrait ou changement de valeur)
 *   qu'aux surcharges portant sur une permission qu'il détient, et visant un
 *   rôle ou un membre strictement en dessous de lui — sans quoi ORG_ROLES
 *   s'octroyait SPACE_DELETE, ou levait un DENY posé par le propriétaire.
 */
export async function checkOverrideChange(
  orgId: string,
  actorId: string,
  perm: { isOwner: boolean; permissions: Partial<Record<string, boolean>> },
  previous: OverrideInput[],
  next: OverrideInput[],
  options: { allowEqualRank?: boolean } = {},
): Promise<{ status: number; error: string; permissions?: string[] } | null> {
  const roleIds = [...new Set(next.map(o => o.roleId).filter((id): id is string => !!id))];
  const userIds = [...new Set(next.map(o => o.userId).filter((id): id is string => !!id))];
  if (roleIds.length && (await prisma.role.count({ where: { id: { in: roleIds }, orgId } })) !== roleIds.length) {
    return { status: 400, error: 'Rôle hors organisation' };
  }
  if (userIds.length && (await prisma.orgMember.count({ where: { organizationId: orgId, userId: { in: userIds } } })) !== userIds.length) {
    return { status: 400, error: 'Utilisateur hors organisation' };
  }

  if (perm.isOwner) return null;

  const key = (o: OverrideInput) => `${o.roleId || ''}|${o.userId || ''}|${o.permission}`;
  const before = new Map(previous.map(o => [key(o), o.value]));
  const after = new Map(next.map(o => [key(o), o.value]));
  const changed: OverrideInput[] = [];
  for (const o of next) if (before.get(key(o)) !== o.value) changed.push(o);
  for (const o of previous) if (!after.has(key(o))) changed.push(o);

  const notHeld = [...new Set(changed.filter(o => !perm.permissions[o.permission]).map(o => o.permission))];
  if (notHeld.length > 0) {
    return { status: 403, error: 'Vous ne pouvez pas modifier une surcharge portant sur une permission que vous ne possédez pas', permissions: notHeld };
  }

  // Le propriétaire d'un space règle aussi les rôles de son propre rang (un
  // simple membre propriétaire configure MEMBER chez lui) ; jamais au-dessus.
  const actorRank = (await getMemberRank(orgId, actorId)) + (options.allowEqualRank ? 1 : 0);
  const changedRoleIds = [...new Set(changed.map(o => o.roleId).filter((id): id is string => !!id))];
  if (changedRoleIds.length) {
    const roles = await prisma.role.findMany({ where: { id: { in: changedRoleIds } }, select: { position: true } });
    if (roles.some(r => r.position >= actorRank)) {
      return { status: 403, error: 'Vous ne pouvez pas modifier les surcharges d\'un rôle égal ou supérieur au vôtre' };
    }
  }
  const changedUserIds = [...new Set(changed.map(o => o.userId).filter((id): id is string => !!id))];
  for (const targetId of changedUserIds) {
    if ((await getMemberRank(orgId, targetId)) >= actorRank) {
      return { status: 403, error: 'Vous ne pouvez pas modifier les surcharges d\'un membre de rang égal ou supérieur' };
    }
  }
  return null;
}

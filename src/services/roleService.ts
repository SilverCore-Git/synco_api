import { prisma } from '@/lib/prisma.js';
import {
  SYSTEM_ROLES,
  SYSTEM_ROLE_DEFAULTS,
  PERMISSION_KEYS,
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
        isSystem: roleName === 'OWNER',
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
  const systemDefaults = SYSTEM_ROLE_DEFAULTS[roleName];

  const effective = {} as Record<Permission, PermissionValue>;
  for (const key of PERMISSION_KEYS) {
    const dbPerm = dbPerms.find(p => p.permission === key);
    if (dbPerm && dbPerm.value !== 'INHERIT') {
      effective[key] = dbPerm.value as PermissionValue;
    } else {
      effective[key] = systemDefaults?.[key] ?? 'INHERIT';
    }
  }
  return effective;
}

import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import getPermission, { invalidateUserPermissions } from '@/utils/getPermission.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { isSpaceMember } from '@/utils/access.js';
import {
  SYSTEM_ROLES,
  SYSTEM_ROLE_DEFAULTS,
  PERMISSION_KEYS,
  OVERRIDABLE_KEYS,
  normalizePermissionValues,
  normalizeOverrides,
  expandPermissionInput,
  isPermissionKey,
  permissionInputSchema,
  permissionValueSchema,
  type OverrideLevel,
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

// ============================================
// Gestion des rôles, des affectations et des permissions (L15d)
//
// Logique extraite de `routes/roles.ts` et `routes/orgs.users.ts` sans changer leur comportement : les
// routes et les outils de l'agent (`services/ai/tools/members.ts`) appellent ces fonctions, donc
// obéissent aux mêmes contrôles (permission, hiérarchie, anti-escalade).
// ============================================

/** Issue d'un service : le corps d'erreur de la route est conservé tel quel (`body`). */
export type SvcOutcome<T> = { ok: true; data: T } | { ok: false; status: number; body: Record<string, unknown> };
export const svcOk = <T>(data: T): SvcOutcome<T> => ({ ok: true, data });
export const svcFail = (status: number, error: string, extra: Record<string, unknown> = {}): SvcOutcome<never> =>
  ({ ok: false, status, body: { error, ...extra } });

/** Appelant de l'agent : `agent: true` active le garde-fou `tool_forbidden_grant`. */
export interface SvcOptions { agent?: boolean }

/** Permissions qu'aucun outil de l'agent ne peut accorder (catalogue L14 §3.9) : étendre ses propres pouvoirs sur l'IA ou les rôles. */
export const AGENT_FORBIDDEN_GRANTS: readonly Permission[] = ['ORG_AI', 'ORG_ROLES', 'ORG_WEBHOOKS'];
export const TOOL_FORBIDDEN_GRANT = 'tool_forbidden_grant';

/** Clés interdites parmi les valeurs `ALLOW` d'un jeu de permissions. */
export function forbiddenGrantsIn(values: Partial<Record<string, string>>): Permission[] {
  return AGENT_FORBIDDEN_GRANTS.filter(k => values[k] === 'ALLOW');
}

const refuseGrant = (keys: Permission[]) =>
  svcFail(403, TOOL_FORBIDDEN_GRANT, { permissions: keys, detail: "L'agent ne peut accorder ni ORG_AI, ni ORG_ROLES, ni ORG_WEBHOOKS, ni lever un refus qui les bloque (retirer ces droits reste possible)." });

async function emitOrg(orgId: string, event: string, payload?: Record<string, unknown>): Promise<void> {
  // Import différé : ce module est chargé par des services qui n'ont pas besoin du canal temps réel.
  const { io } = await import('@/websocket/ws.js');
  if (payload === undefined) io.to(`org:${orgId}`).emit(event);
  else io.to(`org:${orgId}`).emit(event, payload);
}

type ActorPerm = NonNullable<Awaited<ReturnType<typeof getPermission>>>;
const canManageRoles = (perm: ActorPerm | null): perm is ActorPerm => !!perm && (perm.isOwner || !!perm.permissions['ORG_ROLES']);

/** Un membre de l'org (OrgMember.id) à partir de son identifiant d'utilisateur. */
export async function orgMemberIdsOf(orgId: string, userIds: string[]): Promise<Map<string, string>> {
  const rows = await prisma.orgMember.findMany({ where: { organizationId: orgId, userId: { in: userIds } }, select: { id: true, userId: true } });
  return new Map(rows.map(r => [r.userId, r.id]));
}

type RoleValues = Record<Permission, PermissionValue>;

/** Permissions interdites à l'agent effectivement détenues : un DENY d'un rôle l'emporte (resolvePermission.ts), puis un ALLOW. */
function forbiddenHeld(roles: RoleValues[]): Set<Permission> {
  const held = new Set<Permission>();
  for (const key of AGENT_FORBIDDEN_GRANTS) {
    const values = roles.map(r => r[key]);
    if (!values.includes('DENY') && values.includes('ALLOW')) held.add(key);
  }
  return held;
}

interface HypotheticalChange {
  /** Nouvelles valeurs d'un rôle (`null` : rôle supprimé). */
  roleValues?: Map<string, RoleValues | null>;
  /** Nouveaux rôles (identifiants) d'un membre, par userId. */
  rolesOf?: Map<string, string[]>;
}

/**
 * Permissions interdites que des membres GAGNENT à un geste de l'agent, en comparant l'état avant et après.
 * Couvre ce que la garde sur les ALLOW écrits ne voit pas : retirer un DENY (retrait ou suppression du rôle
 * qui le porte, passage à INHERIT, remplacement de rôles). Le propriétaire réel a déjà tout : ignoré.
 */
async function forbiddenGains(orgId: string, userIds: string[] | { roleId: string }, change: HypotheticalChange): Promise<Permission[]> {
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
  const where = Array.isArray(userIds)
    ? { organizationId: orgId, userId: { in: userIds } }
    : { organizationId: orgId, memberRoles: { some: { roleId: userIds.roleId } } };
  const members = await prisma.orgMember.findMany({
    where,
    select: { userId: true, role: true, memberRoles: { select: { roleId: true } } },
    take: 1000,
  });
  const wanted = new Set<string>();
  for (const m of members) {
    m.memberRoles.forEach(mr => wanted.add(mr.roleId));
    change.rolesOf?.get(m.userId)?.forEach(id => wanted.add(id));
  }
  const rows = await prisma.role.findMany({ where: { id: { in: [...wanted] }, orgId }, include: { permissions: true } });
  const current = new Map(rows.map(r => [r.id, effectiveRoleValues(r.permissions, r.name)]));
  const valuesOf = (ids: string[], hypothetical: boolean, legacy: string | null): RoleValues[] => {
    const list = ids.flatMap(id => {
      const v = hypothetical && change.roleValues?.has(id) ? change.roleValues.get(id) : current.get(id);
      return v ? [v] : [];
    });
    // Sans rôle, les valeurs par défaut du rôle système (comme resolvePermissionsFull).
    return list.length > 0 ? list : [effectiveRoleValues([], legacy && SYSTEM_ROLE_DEFAULTS[legacy] ? legacy : 'MEMBER')];
  };

  const gained = new Set<Permission>();
  for (const m of members) {
    if (m.userId === org?.ownerId) continue;
    const ids = m.memberRoles.map(mr => mr.roleId);
    const before = forbiddenHeld(valuesOf(ids, false, m.role));
    const after = forbiddenHeld(valuesOf(change.rolesOf?.get(m.userId) ?? ids, true, m.role));
    for (const k of after) if (!before.has(k)) gained.add(k);
  }
  return [...gained];
}

/** Le cache de permissions de chaque porteur de ces rôles est invalidé (leurs droits viennent de changer). */
async function invalidateRoleHolders(orgId: string, roleIds: string[]): Promise<void> {
  const rows = await prisma.memberRole.findMany({ where: { roleId: { in: roleIds }, member: { organizationId: orgId } }, select: { member: { select: { userId: true } } } });
  for (const userId of new Set(rows.map(r => r.member.userId))) invalidateUserPermissions(userId);
}

/** Nouvelles positions après un réordonnancement (mêmes règles que `reorderRoles`). */
function simulateReorder(isOwner: boolean, actorRank: number, roles: Array<{ id: string; position: number }>, roleIds: string[]): Map<string, number> {
  const out = new Map(roles.map(r => [r.id, r.position]));
  const byId = new Map(roles.map(r => [r.id, r]));
  if (isOwner) {
    roleIds.forEach((id, index) => { if (byId.has(id)) out.set(id, (roleIds.length - index) * 10); });
  } else {
    const movable = roleIds.map(id => byId.get(id)).filter((r): r is { id: string; position: number } => !!r && r.position < actorRank);
    const positions = movable.map(r => r.position).sort((a, b) => b - a);
    movable.forEach((r, i) => out.set(r.id, positions[i]!));
  }
  return out;
}

// ── Rôles ──

export async function listRoles(userId: string, orgId: string, limit?: number) {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, 'Unauthorized');
  const roles = await prisma.role.findMany({
    where: { orgId },
    include: { permissions: true, _count: { select: { memberRoles: true } } },
    orderBy: { position: 'desc' },
    ...(limit ? { take: limit } : {}),
  });
  // Permissions au format actuel et complètes : anciennes clés converties, clés jamais écrites
  // remplacées par la valeur effective du rôle système.
  return svcOk(roles.map(r => {
    const values = effectiveRoleValues(r.permissions, r.name);
    return {
      ...r,
      permissions: PERMISSION_KEYS.map(permission => ({ permission, value: values[permission] })),
      memberCount: r._count.memberRoles,
      _count: undefined,
    };
  }));
}

export const createRoleSchema = z.object({
  name: z.string().min(1).max(32),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  icon: z.string().max(32).optional(),
  // A custom role can never reach ADMIN (90) nor exceed MEMBER (10) without an
  // explicit decision from someone entitled to make it (see audit H2).
  position: z.number().int().min(1).max(89).optional(),
  permissions: z.record(permissionInputSchema, permissionValueSchema).optional(),
});

export async function createRole(userId: string, orgId: string, body: unknown, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent créer des rôles');

  const parsed = createRoleSchema.safeParse(body);
  if (!parsed.success) return svcFail(400, 'Données invalides', { details: parsed.error.flatten() });

  const { name, color, icon, position } = parsed.data;
  const permOverrides = parsed.data.permissions ? expandPermissionInput(parsed.data.permissions) : undefined;

  if (opts.agent) {
    const forbidden = forbiddenGrantsIn(permOverrides ?? {});
    if (forbidden.length > 0) return refuseGrant(forbidden);
  }

  // On ne peut pas accorder à un rôle une permission qu'on ne détient pas soi-même. Sans cette borne,
  // ORG_ROLES devient une prise de contrôle complète dès que la comparaison booléenne de H1 est corrigée.
  if (!perm.isOwner) {
    const escalating = Object.entries(permOverrides ?? {})
      .filter(([k, v]) => v === 'ALLOW' && !perm.permissions[k as keyof typeof perm.permissions]);
    if (escalating.length > 0) {
      return svcFail(403, 'Vous ne pouvez pas accorder une permission que vous ne possédez pas', { permissions: escalating.map(([k]) => k) });
    }
  }

  // Un délégué ne crée pas de rôle au-dessus du sien (audit QA6).
  if (!perm.isOwner && !(await canActOnRole(userId, orgId, { position: position ?? 20 }))) {
    return svcFail(403, 'Vous ne pouvez pas créer un rôle de rang égal ou supérieur au vôtre');
  }

  const existing = await prisma.role.findFirst({ where: { orgId, name } });
  if (existing) return svcFail(409, 'Un rôle avec ce nom existe déjà');

  const role = await prisma.role.create({
    data: {
      name,
      orgId,
      color: color || null,
      icon: icon || null,
      isSystem: false,
      position: position ?? 20,
      permissions: {
        create: PERMISSION_KEYS.map(key => ({ permission: key, value: permOverrides?.[key] || 'INHERIT' })),
      },
    },
    include: { permissions: true },
  });

  await emitOrg(orgId, 'roles:updated');
  return svcOk(role);
}

export const updateRoleSchema = z.object({
  name: z.string().min(1).max(32).optional(),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().nullable(),
  icon: z.string().max(32).optional().nullable(),
  permissions: z.record(permissionInputSchema, permissionValueSchema).optional(),
});

export async function updateRole(userId: string, orgId: string, roleId: string, body: unknown, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent modifier les rôles');

  const role = await prisma.role.findUnique({ where: { id: roleId } });
  if (!role || role.orgId !== orgId) return svcFail(404, 'Rôle introuvable');
  if (role.name === 'OWNER') return svcFail(403, 'Le rôle OWNER ne peut pas être modifié');

  const parsed = updateRoleSchema.safeParse(body);
  if (!parsed.success) return svcFail(400, 'Données invalides', { details: parsed.error.flatten() });

  const { name, color, icon } = parsed.data;
  const permUpdates = parsed.data.permissions ? expandPermissionInput(parsed.data.permissions) : undefined;

  if (opts.agent) {
    const forbidden = forbiddenGrantsIn(permUpdates ?? {});
    if (forbidden.length > 0) return refuseGrant(forbidden);
    if (permUpdates) {
      // Lever un DENY (INHERIT ou ALLOW) donne le droit aux porteurs du rôle qui n'avaient que ce refus.
      const rows = await prisma.rolePermission.findMany({ where: { roleId }, select: { permission: true, value: true } });
      const next = new Map(rows.map(r => [r.permission, r.value]));
      for (const [k, v] of Object.entries(permUpdates)) next.set(k, v);
      const after = effectiveRoleValues([...next].map(([permission, value]) => ({ permission, value })), role.name);
      const gained = await forbiddenGains(orgId, { roleId }, { roleValues: new Map([[roleId, after]]) });
      if (gained.length > 0) return refuseGrant(gained);
    }
  }

  // Un nom déjà pris est refusé comme à la création.
  if (name !== undefined && name !== role.name && await prisma.role.findFirst({ where: { orgId, name, id: { not: roleId } }, select: { id: true } })) {
    return svcFail(409, 'Un rôle avec ce nom existe déjà');
  }

  if (!perm.isOwner) {
    // Hiérarchie : un délégué ne modifie que les rôles strictement en dessous du sien (audit QA6).
    if (!(await canActOnRole(userId, orgId, role))) {
      return svcFail(403, 'Vous ne pouvez pas modifier un rôle de rang égal ou supérieur au vôtre');
    }
    // Même borne anti-escalade qu'à la création (H1/H2), étendue au retrait : toute valeur modifiée sur
    // une permission que l'acteur ne détient pas est refusée (audit QA6).
    const current = await prisma.rolePermission.findMany({ where: { roleId }, select: { permission: true, value: true } });
    const currentValue = effectiveRoleValues(current, role.name);
    const touching = Object.entries(permUpdates ?? {})
      .filter(([k, v]) => currentValue[k as Permission] !== v && !perm.permissions[k as Permission]);
    if (touching.length > 0) {
      return svcFail(403, 'Vous ne pouvez pas modifier une permission que vous ne possédez pas', { permissions: touching.map(([k]) => k) });
    }
  }

  await prisma.role.update({
    where: { id: roleId },
    data: {
      ...(name !== undefined && role.name !== 'OWNER' ? { name } : {}),
      ...(color !== undefined ? { color } : {}),
      ...(icon !== undefined ? { icon } : {}),
    },
  });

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

  const result = await prisma.role.findUnique({ where: { id: roleId }, include: { permissions: true } });
  await invalidateRoleHolders(orgId, [roleId]);
  await emitOrg(orgId, 'roles:updated');
  return svcOk(result);
}

export const reorderRolesSchema = z.object({
  roleIds: z.array(z.string()), // du plus haut (index 0) au plus bas
});

export async function reorderRoles(userId: string, orgId: string, body: unknown, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent modifier les rôles');

  const parsed = reorderRolesSchema.safeParse(body);
  if (!parsed.success) return svcFail(400, 'Données invalides', { details: parsed.error.flatten() });
  const { roleIds } = parsed.data;

  if (opts.agent) {
    // L'agent ne déplace ni OWNER ni ADMIN et ne fait pas monter un rôle personnalisé au niveau d'un rôle système.
    const all = await prisma.role.findMany({ where: { orgId }, select: { id: true, name: true, isSystem: true, position: true } });
    const next = simulateReorder(perm.isOwner, perm.isOwner ? 0 : await getMemberRank(orgId, userId), all, roleIds);
    const moved = (r: { id: string; position: number }) => next.get(r.id) !== r.position;
    const protectedMoved = all.some(r => (r.name === 'OWNER' || r.name === 'ADMIN') && isSystemRole(r) && moved(r));
    const system = all.filter(isSystemRole);
    const climbs = all.some(c => !isSystemRole(c) && system.some(sy => c.position < sy.position && next.get(c.id)! >= next.get(sy.id)!));
    if (protectedMoved || climbs) {
      return svcFail(403, TOOL_FORBIDDEN_GRANT, { detail: "L'agent ne déplace ni OWNER ni ADMIN et ne place pas un rôle personnalisé au niveau d'un rôle système." });
    }
  }

  if (!perm.isOwner) {
    // Un délégué ne fait que permuter, entre eux, les rôles strictement en dessous du sien : ils
    // échangent leurs positions actuelles, les rôles égaux ou supérieurs ne bougent pas (audit QA6).
    const actorRank = await getMemberRank(orgId, userId);
    const roles = await prisma.role.findMany({ where: { id: { in: roleIds }, orgId }, select: { id: true, position: true } });
    const byId = new Map(roles.map(r => [r.id, r]));
    const movable = roleIds.map(id => byId.get(id)).filter((r): r is { id: string; position: number } => !!r && r.position < actorRank);
    const positions = movable.map(r => r.position).sort((a, b) => b - a);
    await prisma.$transaction(
      movable.map((r, index) => prisma.role.update({ where: { id: r.id, orgId }, data: { position: positions[index] } }))
    );
  } else {
    const total = roleIds.length;
    await prisma.$transaction(
      roleIds.map((id, index) => prisma.role.update({ where: { id, orgId }, data: { position: (total - index) * 10 } }))
    );
  }

  await invalidateRoleHolders(orgId, roleIds);
  await emitOrg(orgId, 'roles:updated');
  return svcOk({ message: 'Rôles réordonnés avec succès' });
}

export async function deleteRole(userId: string, orgId: string, roleId: string, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent supprimer des rôles');

  const role = await prisma.role.findUnique({ where: { id: roleId } });
  if (!role || role.orgId !== orgId) return svcFail(404, 'Rôle introuvable');

  // Les quatre rôles système sont non supprimables : supprimer ADMIN rétrogradait tous les administrateurs
  // à MEMBER (audit QA6).
  if (isSystemRole(role)) return svcFail(403, 'Un rôle système ne peut pas être supprimé');

  if (!perm.isOwner && !(await canActOnRole(userId, orgId, role))) {
    return svcFail(403, 'Vous ne pouvez pas supprimer un rôle de rang égal ou supérieur au vôtre');
  }

  if (opts.agent) {
    // Supprimer un rôle qui porte un DENY peut libérer un droit interdit chez ses porteurs.
    const gained = await forbiddenGains(orgId, { roleId }, { roleValues: new Map([[roleId, null]]) });
    if (gained.length > 0) return refuseGrant(gained);
  }

  const holders = await prisma.memberRole.findMany({ where: { roleId }, select: { member: { select: { userId: true } } } });
  await prisma.role.delete({ where: { id: roleId } });
  holders.forEach(h => invalidateUserPermissions(h.member.userId));
  await emitOrg(orgId, 'roles:updated');
  return svcOk(null);
}

// ── Affectation des rôles ──

export const ROLE_MEMBERS_PAGE_MAX = 100;

/** Sans `page`, tous les membres du rôle (route) ; avec `page`, une tranche triée par identifiant (outil, orgs de 1 000+ membres). */
export async function listRoleMembers(userId: string, orgId: string, roleId: string, page?: { limit: number; after?: string }) {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, 'Unauthorized');

  // Le rôle doit appartenir à l'organisation contre laquelle les droits viennent d'être résolus (audit P1).
  const role = await prisma.role.findFirst({ where: { id: roleId, orgId }, select: { id: true } });
  if (!role) return svcFail(404, 'Rôle introuvable');

  const limit = page ? Math.min(Math.max(page.limit, 1), ROLE_MEMBERS_PAGE_MAX) : undefined;
  const members = await prisma.memberRole.findMany({
    where: { roleId, member: { organizationId: orgId } },
    include: {
      // Liste blanche stricte (audit P1, récurrence de C5).
      member: { include: { user: { select: PUBLIC_USER_SELECT } } },
    },
    ...(limit ? { orderBy: { id: 'asc' as const }, take: limit + 1, ...(page?.after ? { cursor: { id: page.after }, skip: 1 } : {}) } : {}),
  });
  const rows = limit ? members.slice(0, limit) : members;
  return svcOk({
    items: rows.map(mr => ({ id: mr.id, memberId: mr.memberId, user: mr.member.user, assignedAt: mr.assignedAt })),
    next: limit && members.length > limit ? rows[rows.length - 1]!.id : null,
  });
}

export const assignRoleSchema = z.object({ memberId: z.string().min(1) });

export async function assignRoleMember(userId: string, orgId: string, roleId: string, body: unknown, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent assigner des rôles');

  const parsed = assignRoleSchema.safeParse(body);
  if (!parsed.success) return svcFail(400, 'memberId requis');
  const { memberId } = parsed.data;

  const [member, role] = await Promise.all([
    prisma.orgMember.findUnique({ where: { id: memberId } }),
    prisma.role.findUnique({ where: { id: roleId } }),
  ]);
  if (!member || member.organizationId !== orgId) return svcFail(404, 'Membre introuvable dans cette organisation');
  if (!role || role.orgId !== orgId) return svcFail(404, 'Rôle introuvable');

  if (role.isSystem && role.name === 'OWNER' && !perm.isOwner) return svcFail(403, 'Seul le propriétaire peut assigner le rôle OWNER');

  if (opts.agent) {
    const forbidden = forbiddenGrantsIn(await resolveRoleEffectivePermissions(role.id, role.name));
    if (forbidden.length > 0) return refuseGrant(forbidden);
  }

  // Assigner un rôle, c'est accorder ses permissions (audit P3).
  if (!perm.isOwner) {
    const grantedByRole = await resolveRoleEffectivePermissions(role.id, role.name);
    const escalating = PERMISSION_KEYS.filter(k => grantedByRole[k] === 'ALLOW' && !perm.permissions[k]);
    if (escalating.length > 0) {
      return svcFail(403, 'Vous ne pouvez pas assigner un rôle accordant des permissions que vous ne possédez pas', { permissions: escalating });
    }
  }

  // Hiérarchie : on n'assigne que des rôles strictement en dessous du sien (audit QA6).
  if (!perm.isOwner && !(await canActOnRole(userId, orgId, role))) {
    return svcFail(403, 'Vous ne pouvez pas assigner un rôle de rang égal ou supérieur au vôtre');
  }

  const memberRole = await prisma.memberRole.upsert({
    where: { memberId_roleId: { memberId, roleId } },
    create: { memberId, roleId },
    update: {},
  });
  invalidateUserPermissions(member.userId);
  return svcOk(memberRole);
}

export async function removeRoleMember(userId: string, orgId: string, roleId: string, memberId: string, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent retirer des rôles');

  // Le rôle ET le membre doivent appartenir à l'organisation contre laquelle les droits viennent d'être
  // résolus (audits C6, P10, QA10).
  const [member, role] = await Promise.all([
    prisma.orgMember.findFirst({ where: { id: memberId, organizationId: orgId }, select: { id: true, userId: true } }),
    prisma.role.findFirst({ where: { id: roleId, orgId }, select: { id: true, name: true, position: true } }),
  ]);
  if (!member || !role) return svcFail(404, 'Membre ou rôle introuvable dans cette organisation');
  if (role.name === 'OWNER' && !perm.isOwner) return svcFail(403, 'Seul le propriétaire peut retirer le rôle OWNER');

  // Hiérarchie : ni un rôle, ni un membre de rang égal ou supérieur (audit QA6).
  if (!perm.isOwner && (
    !(await canActOnRole(userId, orgId, role)) ||
    !(await canActOnMember(userId, orgId, member.userId))
  )) {
    return svcFail(403, 'Vous ne pouvez pas agir sur un rôle ou un membre de rang égal ou supérieur au vôtre');
  }

  if (opts.agent) {
    const current = await prisma.memberRole.findMany({ where: { memberId: member.id }, select: { roleId: true } });
    const gained = await forbiddenGains(orgId, [member.userId], { rolesOf: new Map([[member.userId, current.map(c => c.roleId).filter(id => id !== role.id)]]) });
    if (gained.length > 0) return refuseGrant(gained);
  }

  await prisma.memberRole.deleteMany({ where: { memberId: member.id, roleId: role.id } });
  invalidateUserPermissions(member.userId);
  await emitOrg(orgId, 'roles:updated');
  return svcOk(null);
}

/** `PATCH /orgs/users/:orgId/role/:memberId` : remplace en bloc les rôles d'un membre (`memberId` = OrgMember.id). */
export async function setMemberRoles(userId: string, orgId: string, memberId: string, roleIdsInput: unknown, opts: SvcOptions = {}) {
  if (!Array.isArray(roleIdsInput)) return svcFail(400, 'roleIds doit être un tableau');
  const roleIds: string[] = roleIdsInput;

  const perm = await getPermission(userId, { orgId });
  if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
    return svcFail(403, 'Unauthorized: you do not have permission to manage roles');
  }

  const targetMember = await prisma.orgMember.findUnique({
    where: { id: memberId },
    select: { id: true, role: true, organizationId: true, userId: true, memberRoles: { select: { roleId: true, role: { select: { position: true } } } } },
  });
  if (!targetMember || targetMember.organizationId !== orgId) return svcFail(404, 'Membre introuvable');

  const newRoles = await prisma.role.findMany({ where: { id: { in: roleIds }, orgId } });
  if (newRoles.length !== roleIds.length) {
    return svcFail(404, 'Un ou plusieurs rôles sont introuvables ou n\'appartiennent pas à cette organisation');
  }

  if (opts.agent) {
    // Seuls les rôles ajoutés accordent quelque chose de nouveau : garder un rôle déjà porté reste permis.
    const added = newRoles.filter(r => !targetMember.memberRoles.some(mr => mr.roleId === r.id));
    for (const role of added) {
      const forbidden = forbiddenGrantsIn(await resolveRoleEffectivePermissions(role.id, role.name));
      if (forbidden.length > 0) return refuseGrant(forbidden);
    }
    // Retirer un rôle qui portait un DENY est aussi un gain.
    const gained = await forbiddenGains(orgId, [targetMember.userId], { rolesOf: new Map([[targetMember.userId, roleIds]]) });
    if (gained.length > 0) return refuseGrant(gained);
  }

  // Même borne que l'assignation unitaire (audit P3).
  if (!perm.isOwner) {
    for (const role of newRoles) {
      const granted = await resolveRoleEffectivePermissions(role.id, role.name);
      const escalating = PERMISSION_KEYS.filter(k => granted[k] === 'ALLOW' && !perm.permissions[k]);
      if (escalating.length > 0) {
        return svcFail(403, `Le rôle "${role.name}" accorde des permissions que vous ne possédez pas`, { permissions: escalating });
      }
    }
  }

  // Hiérarchie (audit QA6) : strictement en dessous de soi, pour le membre comme pour les rôles ajoutés ou retirés.
  if (!perm.isOwner) {
    const actorRank = await getMemberRank(orgId, userId);
    if (!(await canActOnMember(userId, orgId, targetMember.userId))) {
      return svcFail(403, 'Vous ne pouvez pas modifier les rôles d\'un membre de rang égal ou supérieur au vôtre');
    }
    const removedPositions = targetMember.memberRoles
      .filter(mr => !roleIds.includes(mr.roleId))
      .map(mr => mr.role.position);
    const addedPositions = newRoles
      .filter(r => !targetMember.memberRoles.some(mr => mr.roleId === r.id))
      .map(r => r.position);
    if ([...removedPositions, ...addedPositions].some(p => p >= actorRank)) {
      return svcFail(403, 'Vous ne pouvez pas retirer ni ajouter un rôle de rang égal ou supérieur au vôtre');
    }
  }

  const ownerRole = await prisma.role.findFirst({ where: { orgId, name: 'OWNER' } });
  // Propriétaire réel, pas le champ legacy role (audit QA20).
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
  const isTargetOwner = org?.ownerId === targetMember.userId;

  if (isTargetOwner) {
    if (!perm.isOwner) return svcFail(403, 'Seul le propriétaire peut modifier ses propres rôles');
    // Le propriétaire DOIT conserver le rôle OWNER
    if (ownerRole && !roleIds.includes(ownerRole.id)) {
      roleIds.push(ownerRole.id);
      newRoles.push(ownerRole);
    }
  } else {
    const assignsOwner = newRoles.some(r => r.name === 'OWNER');
    if (assignsOwner && !perm.isOwner) return svcFail(403, 'Seul le propriétaire peut assigner le rôle OWNER');
  }

  await prisma.$transaction(async (tx) => {
    const isOwnerNow = newRoles.some(r => r.name === 'OWNER');
    await tx.orgMember.update({ where: { id: memberId }, data: { role: isOwnerNow ? 'OWNER' : 'MEMBER' } });
    await tx.memberRole.deleteMany({ where: { memberId } });
    if (roleIds.length > 0) {
      await tx.memberRole.createMany({ data: roleIds.map(rId => ({ memberId, roleId: rId })) });
    }
  });

  invalidateUserPermissions(targetMember.userId);
  await emitOrg(orgId, 'roles:updated');
  return svcOk({ success: true });
}

// ── Permissions d'espace, de dossier et de fichier ──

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

/** Corps d'une requête de surcharges → liste au format actuel, sans INHERIT ; refuse toute clé que le niveau n'accepte pas. */
function parseOverrides(body: unknown, level: OverrideLevel): SvcOutcome<ParsedOverride[]> {
  const parsed = setPermissionsSchema.safeParse(body);
  if (!parsed.success) return svcFail(400, 'Données invalides', { details: parsed.error.flatten() });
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
  if (refused.size > 0) return svcFail(400, 'Ces permissions ne se règlent pas à ce niveau', { permissions: [...refused] });
  return svcOk(overrides);
}

/** Surcharges stockées → format actuel, avec le rôle joint pour l'affichage. */
async function presentOverrides(rows: Array<{ roleId: string | null; userId: string | null; permission: string; value: string }>, level: OverrideLevel) {
  const normalized = normalizeOverrides(rows, level);
  const roleIds = [...new Set(normalized.map(o => o.roleId).filter((id): id is string => !!id))];
  const roles = roleIds.length
    ? await prisma.role.findMany({ where: { id: { in: roleIds } }, select: { id: true, name: true, color: true } })
    : [];
  const roleById = new Map(roles.map(r => [r.id, r]));
  return normalized.map(o => ({ ...o, role: o.roleId ? roleById.get(o.roleId) ?? null : null }));
}

/** L'agent ne touche à aucune surcharge portant sur une permission interdite, quelle que soit sa valeur (chaque surcharge est examinée seule). */
function agentOverrideGuard(body: unknown, opts: SvcOptions): SvcOutcome<never> | null {
  if (!opts.agent) return null;
  const parsed = setPermissionsSchema.safeParse(body);
  if (!parsed.success) return null;
  const touched = new Set<Permission>();
  for (const o of parsed.data.overrides) {
    for (const key of Object.keys(expandPermissionInput({ [o.permission]: o.value }))) {
      if ((AGENT_FORBIDDEN_GRANTS as readonly string[]).includes(key)) touched.add(key as Permission);
    }
  }
  return touched.size > 0 ? refuseGrant([...touched]) : null;
}

export async function getSpaceOverrides(userId: string, orgId: string, spaceId: string) {
  // ORG_ROLES ou membre de l'espace (audit QA3).
  const perm = await getPermission(userId, { orgId });
  const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true } });
  if (!perm || !space || (!perm.permissions['ORG_ROLES'] && !(await isSpaceMember(userId, spaceId, perm)))) {
    return svcFail(403, 'Unauthorized');
  }
  return svcOk(await presentOverrides(await prisma.spacePermission.findMany({ where: { spaceId } }), 'space'));
}

export async function setSpaceOverrides(userId: string, orgId: string, spaceId: string, body: unknown, opts: SvcOptions = {}) {
  const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { id: true, ownerId: true } });
  if (!space) return svcFail(404, 'Espace introuvable dans cette organisation');

  // Qui règle les permissions d'un space : propriétaire de l'org ou ORG_ROLES (résolu au niveau org, audit
  // QA3) ; propriétaire du space jusqu'à son propre rang ; membre du space détenant SPACE_PERMISSIONS,
  // strictement sous son rang.
  const orgPerm = await getPermission(userId, { orgId });
  if (!orgPerm) return svcFail(403, 'Unauthorized');
  let actorPerm: { isOwner: boolean; permissions: Partial<Record<string, boolean>> } = orgPerm;
  let allowEqualRank = false;
  if (!orgPerm.isOwner && !orgPerm.permissions['ORG_ROLES']) {
    const spacePerm = await getPermission(userId, { orgId, spaceId });
    const isSpaceOwner = space.ownerId === userId;
    if (!spacePerm || !(await isSpaceMember(userId, spaceId, spacePerm))
        || (!isSpaceOwner && !spacePerm.permissions['SPACE_PERMISSIONS'])) {
      return svcFail(403, 'Vous ne pouvez pas modifier les permissions de ce space');
    }
    actorPerm = spacePerm;
    allowEqualRank = isSpaceOwner;
  }

  const guard = agentOverrideGuard(body, opts);
  if (guard) return guard;
  const parsed = parseOverrides(body, 'space');
  if (!parsed.ok) return parsed;

  const previous = normalizeOverrides(await prisma.spacePermission.findMany({ where: { spaceId } }), 'space');
  const refusal = await checkOverrideChange(orgId, userId, actorPerm, previous, parsed.data, { allowEqualRank });
  if (refusal) return { ok: false as const, status: refusal.status, body: { ...refusal } };

  await prisma.$transaction(async (tx) => {
    await tx.spacePermission.deleteMany({ where: { spaceId } });
    if (parsed.data.length > 0) await tx.spacePermission.createMany({ data: parsed.data.map(o => ({ spaceId, ...o })) });
  });

  await emitOrg(orgId, 'space:permissions-updated', { spaceId });
  return svcOk(await presentOverrides(await prisma.spacePermission.findMany({ where: { spaceId } }), 'space'));
}

export async function getFolderOverrides(userId: string, orgId: string, spaceId: string, folderId: string) {
  const perm = await getPermission(userId, { orgId, spaceId });
  if (!perm) return svcFail(403, 'Unauthorized');
  // Le dossier doit appartenir à l'espace ET à l'organisation (audit P10).
  const folder = await prisma.folder.findFirst({ where: { id: folderId, orgId, workspaceId: spaceId }, select: { id: true } });
  if (!folder) return svcFail(404, 'Dossier introuvable dans cet espace');
  return svcOk(await presentOverrides(await prisma.folderPermission.findMany({ where: { folderId } }), 'folder'));
}

export async function setFolderOverrides(userId: string, orgId: string, spaceId: string, folderId: string, body: unknown, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent modifier les permissions');

  const folder = await prisma.folder.findFirst({ where: { id: folderId, orgId, workspaceId: spaceId }, select: { id: true } });
  if (!folder) return svcFail(404, 'Dossier introuvable dans cet espace');

  const guard = agentOverrideGuard(body, opts);
  if (guard) return guard;
  const parsed = parseOverrides(body, 'folder');
  if (!parsed.ok) return parsed;

  const previous = normalizeOverrides(await prisma.folderPermission.findMany({ where: { folderId } }), 'folder');
  const refusal = await checkOverrideChange(orgId, userId, perm, previous, parsed.data);
  if (refusal) return { ok: false as const, status: refusal.status, body: { ...refusal } };

  await prisma.$transaction(async (tx) => {
    await tx.folderPermission.deleteMany({ where: { folderId } });
    if (parsed.data.length > 0) await tx.folderPermission.createMany({ data: parsed.data.map(o => ({ folderId, ...o })) });
  });
  return svcOk(await presentOverrides(await prisma.folderPermission.findMany({ where: { folderId } }), 'folder'));
}

/** `strict` (outils) : exige ORG_ROLES ou l'accès au fichier lui-même ; la route lit les surcharges de tout fichier de l'org. */
export async function getFileOverrides(userId: string, orgId: string, fileId: string, opts: { strict?: boolean } = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return svcFail(403, 'Unauthorized');
  if (opts.strict && !perm.isOwner && !perm.permissions['ORG_ROLES']) {
    const onFile = await getPermission(userId, { orgId, fileId });
    if (!onFile || !onFile.permissions['VIEW']) return svcFail(403, 'Unauthorized');
  }
  const file = await prisma.storedFile.findFirst({ where: { id: fileId, orgId }, select: { id: true } });
  if (!file) return svcFail(404, 'Fichier introuvable dans cette organisation');
  return svcOk(await presentOverrides(await prisma.filePermission.findMany({ where: { fileId } }), 'file'));
}

export async function setFileOverrides(userId: string, orgId: string, fileId: string, body: unknown, opts: SvcOptions = {}) {
  const perm = await getPermission(userId, { orgId });
  if (!canManageRoles(perm)) return svcFail(403, 'Seuls les administrateurs peuvent modifier les permissions');

  const file = await prisma.storedFile.findFirst({ where: { id: fileId, orgId }, select: { id: true } });
  if (!file) return svcFail(404, 'Fichier introuvable dans cette organisation');

  const guard = agentOverrideGuard(body, opts);
  if (guard) return guard;
  const parsed = parseOverrides(body, 'file');
  if (!parsed.ok) return parsed;

  const previous = normalizeOverrides(await prisma.filePermission.findMany({ where: { fileId } }), 'file');
  const refusal = await checkOverrideChange(orgId, userId, perm, previous, parsed.data);
  if (refusal) return { ok: false as const, status: refusal.status, body: { ...refusal } };

  await prisma.$transaction(async (tx) => {
    await tx.filePermission.deleteMany({ where: { fileId } });
    if (parsed.data.length > 0) await tx.filePermission.createMany({ data: parsed.data.map(o => ({ fileId, ...o })) });
  });
  return svcOk(await presentOverrides(await prisma.filePermission.findMany({ where: { fileId } }), 'file'));
}

/** Permissions effectives de l'appelant ; `null` s'il n'est pas membre. */
export async function myPermissions(userId: string, orgId: string, target: { spaceId?: string; folderId?: string; fileId?: string }) {
  const { resolvePermissions } = await import('@/utils/resolvePermission.js');
  return resolvePermissions(userId, { orgId, ...target });
}

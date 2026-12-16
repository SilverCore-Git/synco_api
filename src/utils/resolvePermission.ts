import { prisma } from '@/lib/prisma.js';
import { hideTranscriptFolders, type TranscriptAccessDb } from '@/services/callTranscripts/transcriptFolderAccess.js';
import {
  type Permission,
  type PermissionValue,
  type OverrideLevel,
  PERMISSION_KEYS,
  SPACE_PERMISSION_KEYS,
  SYSTEM_ROLE_DEFAULTS,
  mergePermissionValues,
  normalizeOverrides,
  normalizePermissionValues,
} from '@/config/permissions.config.js';

// ─── Types de résultat ──────────────────────────────────────────────────────

/** Carte complète des permissions résolues pour un utilisateur sur une cible */
export type ResolvedPermissions = Record<Permission, boolean>;

/** Contexte cible pour la résolution */
export interface PermissionTarget {
  orgId: string;
  spaceId?: string;
  folderId?: string;
  fileId?: string;
}

// ─── Fonction principale ────────────────────────────────────────────────────

/** Résultat complet : permissions résolues + infos de membership déjà chargées,
 *  pour éviter à l'appelant (getPermission) de re-requêter OrgMember. */
export interface FullResolvedPermissions {
  permissions: ResolvedPermissions;
  role: string | null;
  isOrgOwner: boolean;
}

/**
 * Résout toutes les permissions d'un utilisateur sur une cible donnée.
 *
 * Hiérarchie de résolution (du plus spécifique au plus général) :
 *   1. Override fichier (FilePermission)
 *   2. Override dossier (FolderPermission) — remonte les parents
 *   3. Override espace (SpacePermission)
 *   4. Permissions par défaut du/des rôle(s) (RolePermission)
 *   5. Permissions système par défaut (SYSTEM_ROLE_DEFAULTS)
 *
 * Les permissions d'organisation (scope `org`) ne viennent que des rôles :
 * chaque niveau de surcharge n'accepte que ses propres clés (OVERRIDABLE_KEYS).
 *
 * Règle multi-rôles : DENY > ALLOW > INHERIT
 *
 * @returns null si l'utilisateur n'est pas membre de l'organisation
 */
export async function resolvePermissions(
  userId: string,
  target: PermissionTarget
): Promise<ResolvedPermissions | null> {
  const full = await resolvePermissionsFull(userId, target);
  return full ? full.permissions : null;
}

/**
 * Comme `resolvePermissions`, mais renvoie aussi le rôle et le statut owner
 * déjà chargés — évite à getPermission() de refaire un orgMember.findFirst
 * identique juste après (c'était une requête dupliquée sur chaque appel).
 */
export interface ResolveOptions {
  /**
   * Ignore les surcharges individuelles de l'utilisateur posées sur CET
   * élément : sert à afficher ce qu'il aurait « par défaut » dans la
   * fenêtre Gérer les accès.
   */
  ignoreUserOverrideOn?: { fileId?: string; folderId?: string };
}

export async function resolvePermissionsFull(
  userId: string,
  target: PermissionTarget,
  options: ResolveOptions = {}
): Promise<FullResolvedPermissions | null> {

  // ── 0. Vérifier l'appartenance à l'organisation ──────────────────────────
  const member = await prisma.orgMember.findFirst({
    where: {
      userId,
      organizationId: target.orgId,
    },
    include: {
      memberRoles: {
        include: {
          role: {
            include: { permissions: true },
          },
        },
      },
      organization: { select: { ownerId: true, bannedAt: true } },
    },
  });

  if (!member) return null;

  // Organisation bannie : aucun accès, propriétaire compris — c'est le point
  // de passage commun à `getPermission()`, donc à peu près toute action sur
  // une ressource de l'organisation (espaces, salons, messages, tâches,
  // fichiers, réactions...). Les routes dont l'URL porte directement :orgId
  // (ouvrir l'organisation, ses réglages...) sont, elles, déjà coupées plus
  // tôt par orgBanMiddleware ; ce refus-ci est leur backstop pour tout le
  // reste.
  if (member.organization.bannedAt) return null;

  // ── 0.5 Vérifier que la ressource ciblée appartient réellement à target.orgId ──
  // Sans ce contrôle, un attaquant OWNER de sa propre organisation peut fournir
  // son propre orgId à côté de l'ID d'une ressource (space/folder/file)
  // appartenant à une AUTRE organisation et obtenir un accès total dessus
  // (cf. audit CRIT-A). On résout donc systématiquement l'orgId réel de la
  // ressource avant tout bypass, et on refuse en cas de désaccord.
  let targetOwnerId: string | null = null;
  // Un fichier hérite des surcharges de son dossier (et de ses parents) :
  // sans ça, « aucun accès » sur un dossier laissait ses fichiers ouverts.
  let folderForChain = target.folderId;
  if (target.fileId) {
    const f = await prisma.storedFile.findUnique({ where: { id: target.fileId }, select: { ownerId: true, orgId: true, folderId: true } });
    if (!f || f.orgId !== target.orgId) return null;
    targetOwnerId = f.ownerId;
    folderForChain ??= f.folderId ?? undefined;
  } else if (target.folderId) {
    const f = await prisma.folder.findUnique({ where: { id: target.folderId }, select: { ownerId: true, orgId: true } });
    if (!f || f.orgId !== target.orgId) return null;
    targetOwnerId = f.ownerId;
  } else if (target.spaceId) {
    const s = await prisma.workSpace.findUnique({ where: { id: target.spaceId }, select: { ownerId: true, orgId: true } });
    if (!s || s.orgId !== target.orgId) return null;
    targetOwnerId = s.ownerId;
  }

  // Owner bypass : toujours toutes les permissions
  const isOrgOwner = member.userId === member.organization.ownerId;
  if (isOrgOwner) {
    return {
      role: member.role,
      isOrgOwner: true,
      permissions: Object.fromEntries(
        PERMISSION_KEYS.map(k => [k, true])
      ) as ResolvedPermissions,
    };
  }

  // ── 1. Collecter les rôles de l'utilisateur ──────────────────────────────
  const userRoles = member.memberRoles.map(mr => mr.role);

  // NB (audit H2) : un rôle hiérarchiquement supérieur au propriétaire de la
  // ressource ne confère PAS d'accès total par court-circuit. Un rôle
  // personnalisé de position 50 (> MEMBER=10) obtenait ainsi un accès complet
  // à toute ressource d'un simple membre, DENY explicites compris. La
  // résolution normale ci-dessous (rôle → overrides espace/dossier/fichier)
  // suffit : un ADMIN accède déjà via ses permissions de rôle habituelles,
  // et un DENY explicite reste respecté.

  // Fallback : si aucun rôle assigné via MemberRole, utiliser le champ legacy
  if (userRoles.length === 0 && member.role) {
    // Chercher le rôle système correspondant au legacy
    const legacyRole = await prisma.role.findFirst({
      where: {
        orgId: target.orgId,
        name: member.role,
      },
      include: { permissions: true },
    });
    if (legacyRole) userRoles.push(legacyRole);
  }

  // Si toujours pas de rôle, utiliser les defaults MEMBER
  const roleNames = userRoles.length > 0
    ? userRoles.map(r => r.name)
    : ['MEMBER'];

  // ── 2. Construire les permissions par défaut (depuis les rôles) ──────────
  //
  // Pour chaque permission, on collecte les valeurs de tous les rôles.
  // Règle : DENY gagne toujours, puis ALLOW, puis INHERIT.

  const roleDefaults: Record<string, PermissionValue> = {};

  // Lignes en base lues au format actuel (anciennes clés FOLDER_* converties).
  const normalizedRoles = userRoles.map(role => ({ name: role.name, values: normalizePermissionValues(role.permissions) }));

  for (const perm of PERMISSION_KEYS) {
    const values: PermissionValue[] = [];

    for (const role of normalizedRoles) {
      // D'abord chercher dans les RolePermission DB
      const dbValue = role.values[perm];
      if (dbValue !== undefined) {
        values.push(dbValue);
      } else {
        // Fallback sur les defaults système
        const systemDefaults = SYSTEM_ROLE_DEFAULTS[role.name];
        if (systemDefaults) {
          values.push(systemDefaults[perm]);
        }
      }
    }

    // Si aucun rôle DB, utiliser les defaults système par nom
    if (values.length === 0) {
      for (const rn of roleNames) {
        const sd = SYSTEM_ROLE_DEFAULTS[rn];
        if (sd) values.push(sd[perm]);
      }
    }

    roleDefaults[perm] = mergePermissionValues(values);
  }

  // ── 3. Collecter les overrides (du plus général au plus spécifique) ──────
  const roleIds = userRoles.map(r => r.id);

  // 3a. Overrides Espace
  let spaceOverrides: Record<string, PermissionValue> = {};
  if (target.spaceId) {
    const spacePerms = await prisma.spacePermission.findMany({
      where: {
        spaceId: target.spaceId,
        OR: [
          { roleId: { in: roleIds } },
          { userId },
        ],
      },
    });
    spaceOverrides = buildOverrideMap(spacePerms, userId, 'space');
  }

  // 3b. Overrides Dossier (+ remontée des parents)
  let folderOverrides: Record<string, PermissionValue> = {};
  if (folderForChain) {
    folderOverrides = await resolveFolderOverrides(
      folderForChain, roleIds, userId, options.ignoreUserOverrideOn?.folderId
    );
  }

  // 3c. Overrides Fichier
  let fileOverrides: Record<string, PermissionValue> = {};
  if (target.fileId) {
    const filePerms = await prisma.filePermission.findMany({
      where: {
        fileId: target.fileId,
        OR: [
          { roleId: { in: roleIds } },
          { userId },
        ],
      },
    });
    const ignored = options.ignoreUserOverrideOn?.fileId === target.fileId;
    fileOverrides = buildOverrideMap(ignored ? filePerms.filter(p => p.userId !== userId) : filePerms, userId, 'file');
  }

  // ── 4. Résolution finale ────────────────────────────────────────────────
  // Priorité : fileOverride > folderOverride > spaceOverride > roleDefault
  const result: Partial<ResolvedPermissions> = {};

  for (const perm of PERMISSION_KEYS) {
    const finalValue = resolveChain(perm, [
      fileOverrides,    // Priorité 1 (plus spécifique)
      folderOverrides,  // Priorité 2
      spaceOverrides,   // Priorité 3
      roleDefaults,     // Priorité 4 (plus général)
    ]);
    result[perm] = finalValue === 'ALLOW';
  }

  // Propriétaire du space, du dossier ou du fichier : tout ce qui se règle à
  // ce niveau lui est acquis. Les permissions d'organisation restent celles
  // de ses rôles — être propriétaire d'un space ne donne pas ORG_ROLES.
  if (targetOwnerId === userId) {
    for (const perm of SPACE_PERMISSION_KEYS) result[perm] = true;
  }

  return {
    role: member.role,
    isOrgOwner: false,
    permissions: result as ResolvedPermissions,
  };
}

// ─── Résolution d'une permission unique (raccourci) ─────────────────────────

/**
 * Vérifie si un utilisateur a une permission spécifique sur une cible.
 * Raccourci pour `resolvePermissions()[permission]`.
 */
export async function hasPermission(
  userId: string,
  target: PermissionTarget,
  permission: Permission
): Promise<boolean> {
  const resolved = await resolvePermissions(userId, target);
  if (!resolved) return false;
  return resolved[permission];
}

// ─── Fonctions utilitaires internes ─────────────────────────────────────────

/**
 * Construit une map permission → valeur à partir d'une liste d'overrides.
 * Les overrides individuels (userId) ont priorité sur les overrides de rôle.
 */
function buildOverrideMap(
  rawPerms: Array<{ permission: string; value: string; roleId: string | null; userId: string | null }>,
  targetUserId: string,
  level: OverrideLevel
): Record<string, PermissionValue> {
  const map: Record<string, PermissionValue> = {};
  // Format actuel, et seulement les clés que ce niveau accepte.
  const perms = normalizeOverrides(rawPerms, level);

  // D'abord les overrides de rôle (moins prioritaires)
  const rolePerms = perms.filter(p => p.roleId && !p.userId);
  for (const perm of PERMISSION_KEYS) {
    const values = rolePerms
      .filter(p => p.permission === perm)
      .map(p => p.value as PermissionValue);
    if (values.length > 0) {
      map[perm] = mergePermissionValues(values);
    }
  }

  // Puis les overrides individuels (plus prioritaires — écrasent)
  const userPerms = perms.filter(p => p.userId === targetUserId);
  for (const up of userPerms) {
    if (up.value !== 'INHERIT') {
      map[up.permission] = up.value as PermissionValue;
    }
  }

  return map;
}

/**
 * Résout les overrides dossier en remontant l'arborescence.
 * Le dossier le plus profond gagne (override le plus spécifique).
 */
async function resolveFolderOverrides(
  folderId: string,
  roleIds: string[],
  userId: string,
  ignoreUserOverrideOnFolderId?: string
): Promise<Record<string, PermissionValue>> {
  // Collecter la chaîne de dossiers (enfant → racine)
  const folderChain: string[] = [];
  let currentId: string | null = folderId;

  // Limite de profondeur pour éviter les boucles infinies
  let depth = 0;
  while (currentId && depth < 20) {
    folderChain.push(currentId);
    const folder: { parentId: string | null } | null = await prisma.folder.findUnique({
      where: { id: currentId },
      select: { parentId: true },
    });
    currentId = folder?.parentId ?? null;
    depth++;
  }

  // Récupérer toutes les permissions de tous les dossiers en une seule requête
  const allPerms = await prisma.folderPermission.findMany({
    where: {
      folderId: { in: folderChain },
      OR: [
        { roleId: { in: roleIds } },
        { userId },
      ],
    },
  });

  // Résoudre du plus général (parent racine) au plus spécifique (dossier cible)
  // Le plus spécifique écrase le plus général
  const result: Record<string, PermissionValue> = {};

  for (const fid of folderChain.reverse()) {
    const folderPerms = allPerms.filter(p => p.folderId === fid
      && !(fid === ignoreUserOverrideOnFolderId && p.userId === userId));
    const folderMap = buildOverrideMap(folderPerms, userId, 'folder');
    for (const [perm, val] of Object.entries(folderMap)) {
      if (val !== 'INHERIT') {
        result[perm] = val;
      }
    }
  }

  return result;
}

/**
 * Résout la valeur finale d'une permission à travers la chaîne de priorité.
 * Le premier niveau non-INHERIT gagne.
 */
function resolveChain(
  perm: string,
  chain: Record<string, PermissionValue>[]
): PermissionValue {
  for (const layer of chain) {
    const val = layer[perm];
    if (val && val !== 'INHERIT') {
      return val;
    }
  }
  // Aucun override explicite — deny par défaut (sécurité)
  return 'DENY';
}

// ─── Visibilité d'une arborescence de fichiers (en lot) ─────────────────────

/**
 * Filtre les dossiers et fichiers d'un space que l'utilisateur peut voir
 * (VIEW), en tenant compte des surcharges de dossier (héritées par leur
 * contenu) et de fichier. `base` est le résultat déjà résolu au niveau du
 * space. Une requête par table, quel que soit le nombre d'éléments : la liste
 * des fichiers d'un space ne doit pas coûter une résolution par fichier.
 */
export async function filterVisibleFileTree<
  F extends { id: string; parentId: string | null; ownerId: string },
  S extends { id: string; folderId: string | null; ownerId: string },
>(
  userId: string,
  orgId: string,
  base: { isOwner: boolean; permissions: ResolvedPermissions },
  allFolders: F[],
  allFiles: S[],
  transcriptDb: TranscriptAccessDb = prisma,
): Promise<{ folders: F[]; files: S[] }> {
  // Dossiers de transcription d'appel : seuls leurs participants les voient, propriétaire d'org compris (revue I3).
  const { folders, files } = await hideTranscriptFolders(transcriptDb, userId, allFolders, allFiles);
  if (base.isOwner) return { folders, files };

  const member = await prisma.orgMember.findFirst({
    where: { userId, organizationId: orgId },
    select: { role: true, memberRoles: { select: { roleId: true } } },
  });
  let roleIds = member?.memberRoles.map(mr => mr.roleId) ?? [];
  if (roleIds.length === 0 && member?.role) {
    const legacy = await prisma.role.findFirst({ where: { orgId, name: member.role }, select: { id: true } });
    if (legacy) roleIds = [legacy.id];
  }
  const who = { OR: [{ roleId: { in: roleIds } }, { userId }] };

  const [folderRows, fileRows] = await Promise.all([
    folders.length ? prisma.folderPermission.findMany({ where: { folderId: { in: folders.map(f => f.id) }, ...who } }) : [],
    files.length ? prisma.filePermission.findMany({ where: { fileId: { in: files.map(f => f.id) }, ...who } }) : [],
  ]);

  const baseValue: Record<string, PermissionValue> = {};
  for (const perm of PERMISSION_KEYS) baseValue[perm] = base.permissions[perm] ? 'ALLOW' : 'DENY';

  // Surcharges effectives d'un dossier : celles de ses parents, écrasées par les siennes.
  const folderById = new Map(folders.map(f => [f.id, f]));
  const effective = new Map<string, Record<string, PermissionValue>>();
  const folderEffective = (id: string, depth = 0): Record<string, PermissionValue> => {
    const cached = effective.get(id);
    if (cached) return cached;
    const folder = folderById.get(id);
    const parent = folder?.parentId && depth < 20 ? folderEffective(folder.parentId, depth + 1) : baseValue;
    const own = buildOverrideMap(folderRows.filter(r => r.folderId === id), userId, 'folder');
    const merged = { ...parent, ...own };
    effective.set(id, merged);
    return merged;
  };

  const visibleFolders = folders.filter(f => f.ownerId === userId || folderEffective(f.id)['VIEW'] === 'ALLOW');
  const visibleFiles = files.filter(file => {
    if (file.ownerId === userId) return true;
    const inherited = file.folderId ? folderEffective(file.folderId) : baseValue;
    const own = buildOverrideMap(fileRows.filter(r => r.fileId === file.id), userId, 'file');
    return ({ ...inherited, ...own })['VIEW'] === 'ALLOW';
  });
  return { folders: visibleFolders, files: visibleFiles };
}

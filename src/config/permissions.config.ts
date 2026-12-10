/**
 * ============================================================
 * REGISTRE CENTRAL DES PERMISSIONS — UNIQUE SOURCE DE VÉRITÉ
 * ============================================================
 *
 * Deux niveaux :
 *   - `org`   : réglages de l'organisation. Se définissent uniquement sur le
 *               rôle (Paramètres > Rôles) et ne sont jamais redéfinissables
 *               dans un space.
 *   - `space` : ce qu'on fait dans un space (threads, messages, fichiers,
 *               tâches, vocal). Le rôle porte la valeur par défaut, chaque
 *               space peut la redéfinir. L'accueil de l'organisation (threads
 *               et tâches hors space) suit la valeur par défaut du rôle.
 *
 * Pour AJOUTER une permission :
 *   → Ajouter une entrée dans PERMISSION_REGISTRY (avec son `scope` et son `group`).
 *   → Lui donner une valeur dans SYSTEM_ROLE_DEFAULTS (MEMBER, GUEST).
 *   → Si elle remplace une ancienne clé, renseigner LEGACY_PERMISSION_SOURCES.
 *   → Reporter la même modification dans synco_app/src/config/permissions.config.ts.
 */

export type PermissionScope = 'org' | 'space';

export const PERMISSION_GROUPS = {
  org:     { label: 'Organisation',        scope: 'org' },
  space:   { label: 'Space',               scope: 'space' },
  threads: { label: 'Threads',             scope: 'space' },
  content: { label: 'Messages',            scope: 'space' },
  files:   { label: 'Fichiers',            scope: 'space' },
  tasks:   { label: 'Tâches',              scope: 'space' },
  voice:   { label: 'Salons vocaux',       scope: 'space' },
} as const satisfies Record<string, { label: string; scope: PermissionScope }>;

export type PermissionGroup = keyof typeof PERMISSION_GROUPS;

export const PERMISSION_REGISTRY = {

  // ── Organisation ────────────────────────────────────────────────────────
  ORG_GENERAL:  { scope: 'org', group: 'org', label: 'Paramètres généraux', icon: 'bi-gear', description: 'Modifier le nom, le logo et les réglages de l\'organisation' },
  ORG_MEMBERS:  { scope: 'org', group: 'org', label: 'Gérer les membres', icon: 'bi-people', description: 'Inviter, expulser et attribuer les rôles des membres' },
  ORG_ROLES:    { scope: 'org', group: 'org', label: 'Rôles & permissions', icon: 'bi-shield-lock', description: 'Créer et modifier les rôles, régler les permissions de tous les spaces' },
  ORG_WEBHOOKS: { scope: 'org', group: 'org', label: 'Webhooks', icon: 'bi-hdd-network', description: 'Configurer les webhooks de l\'organisation' },
  ORG_STORAGE:  { scope: 'org', group: 'org', label: 'Stockage & quotas', icon: 'bi-server', description: 'Gérer l\'espace de stockage de l\'organisation' },
  ORG_AI:       { scope: 'org', group: 'org', label: 'Synco IA', icon: 'bi-robot', description: 'Configurer l\'assistant Synco IA' },
  SPACE_CREATE: { scope: 'org', group: 'org', label: 'Créer des spaces', icon: 'bi-grid-plus', description: 'Créer de nouveaux spaces dans l\'organisation' },
  ORG_STATS:    { scope: 'org', group: 'org', label: 'Statistiques de l\'organisation', icon: 'bi-bar-chart-line', description: 'Voir les statistiques de toute l\'organisation (tâches, fichiers), détail par space et par membre compris' },

  // ── Space ───────────────────────────────────────────────────────────────
  SPACE_MANAGE:      { scope: 'space', group: 'space', label: 'Gérer le space', icon: 'bi-grid', description: 'Renommer le space, changer son logo, gérer ses membres' },
  SPACE_PERMISSIONS: { scope: 'space', group: 'space', label: 'Régler les permissions', icon: 'bi-sliders', description: 'Modifier les permissions de ce space pour les rôles inférieurs au sien' },
  SPACE_DELETE:      { scope: 'space', group: 'space', label: 'Supprimer le space', icon: 'bi-trash', description: 'Supprimer définitivement le space' },
  SPACE_STATS:       { scope: 'space', group: 'space', label: 'Voir les statistiques', icon: 'bi-bar-chart', description: 'Voir les statistiques des tâches et des fichiers de ce space (Paramètres > Statistiques)' },
  STATS_MEMBERS:     { scope: 'space', group: 'space', label: 'Statistiques par membre', icon: 'bi-person-lines-fill', description: 'Voir le détail de chaque membre dans les statistiques du space (sans elle, chacun ne voit que ses propres chiffres)' },

  // ── Threads ─────────────────────────────────────────────────────────────
  THREAD_CREATE:         { scope: 'space', group: 'threads', label: 'Créer des threads', icon: 'bi-plus-square', description: 'Créer des threads texte et vocaux' },
  THREAD_CREATE_PRIVATE: { scope: 'space', group: 'threads', label: 'Créer des threads privés', icon: 'bi-lock', description: 'Créer des threads visibles seulement par leurs membres, ou rendre privé un thread' },
  THREAD_MANAGE:         { scope: 'space', group: 'threads', label: 'Gérer tous les threads', icon: 'bi-pencil-square', description: 'Renommer, configurer et écrire dans les threads en lecture seule, même ceux des autres' },
  THREAD_DELETE:         { scope: 'space', group: 'threads', label: 'Supprimer tous les threads', icon: 'bi-trash', description: 'Supprimer n\'importe quel thread, pas seulement les siens' },
  CATEGORY_MANAGE:       { scope: 'space', group: 'threads', label: 'Gérer les catégories', icon: 'bi-collection', description: 'Créer, renommer et supprimer les catégories de threads' },

  // ── Messages ────────────────────────────────────────────────────────────
  VIEW:           { scope: 'space', group: 'content', label: 'Voir', icon: 'bi-eye', description: 'Voir le contenu du space' },
  READ:           { scope: 'space', group: 'content', label: 'Lire', icon: 'bi-book', description: 'Lire les messages et ouvrir les fichiers' },
  WRITE:          { scope: 'space', group: 'content', label: 'Écrire', icon: 'bi-chat-dots', description: 'Envoyer des messages et parler dans les salons vocaux' },
  MESSAGE_DELETE: { scope: 'space', group: 'content', label: 'Supprimer les messages des autres', icon: 'bi-eraser', description: 'Modérer : supprimer n\'importe quel message' },
  MESSAGE_PIN:    { scope: 'space', group: 'content', label: 'Épingler des messages', icon: 'bi-pin-angle', description: 'Épingler et désépingler des messages dans les threads' },
  SHARE:          { scope: 'space', group: 'content', label: 'Inviter dans un thread', icon: 'bi-person-plus', description: 'Ajouter des membres à un thread et partager des ressources' },

  // ── Fichiers ────────────────────────────────────────────────────────────
  UPLOAD:        { scope: 'space', group: 'files', label: 'Déposer des fichiers', icon: 'bi-upload', description: 'Envoyer des fichiers et créer des dossiers dans le space' },
  FILE_ORGANIZE: { scope: 'space', group: 'files', label: 'Organiser les fichiers', icon: 'bi-folder-symlink', description: 'Renommer et déplacer les dossiers et les fichiers, même ceux des autres' },
  FILE_DELETE:   { scope: 'space', group: 'files', label: 'Supprimer les fichiers des autres', icon: 'bi-folder-x', description: 'Supprimer n\'importe quel fichier ou dossier, pas seulement les siens' },

  // ── Tâches ──────────────────────────────────────────────────────────────
  TASK_CREATE:        { scope: 'space', group: 'tasks', label: 'Créer des tâches', icon: 'bi-plus-circle', description: 'Créer des tâches (chacun peut toujours modifier les siennes)' },
  TASK_UPDATE_ALL:    { scope: 'space', group: 'tasks', label: 'Modifier toutes les tâches', icon: 'bi-card-checklist', description: 'Modifier les détails de n\'importe quelle tâche (titre, assignés…)' },
  TASK_STATUS_ALL:    { scope: 'space', group: 'tasks', label: 'Changer le statut de toutes les tâches', icon: 'bi-check-all', description: 'Changer le statut de n\'importe quelle tâche' },
  TASK_SUBTASK_ALL:   { scope: 'space', group: 'tasks', label: 'Sous-tâches sur toutes les tâches', icon: 'bi-list-nested', description: 'Ajouter des sous-tâches à n\'importe quelle tâche' },
  TASK_DELETE_ALL:    { scope: 'space', group: 'tasks', label: 'Supprimer toutes les tâches', icon: 'bi-trash-fill', description: 'Supprimer n\'importe quelle tâche' },
  TASK_UPDATE_LOWER:  { scope: 'space', group: 'tasks', label: 'Modifier les tâches des rôles inférieurs', icon: 'bi-card-text', description: 'Modifier les tâches créées par un rôle inférieur au sien' },
  TASK_STATUS_LOWER:  { scope: 'space', group: 'tasks', label: 'Statut des tâches des rôles inférieurs', icon: 'bi-check', description: 'Changer le statut des tâches créées par un rôle inférieur' },
  TASK_SUBTASK_LOWER: { scope: 'space', group: 'tasks', label: 'Sous-tâches des rôles inférieurs', icon: 'bi-diagram-3', description: 'Ajouter des sous-tâches aux tâches d\'un rôle inférieur' },
  TASK_DELETE_LOWER:  { scope: 'space', group: 'tasks', label: 'Supprimer les tâches des rôles inférieurs', icon: 'bi-trash', description: 'Supprimer les tâches créées par un rôle inférieur' },

  // ── Salons vocaux ───────────────────────────────────────────────────────
  VOICE_MUTE_OTHERS: { scope: 'space', group: 'voice', label: 'Couper le micro des autres', icon: 'bi-mic-mute', description: 'Forcer la coupure du micro d\'un participant' },
  VOICE_DISCONNECT:  { scope: 'space', group: 'voice', label: 'Expulser d\'un salon vocal', icon: 'bi-telephone-x', description: 'Déconnecter un participant d\'un salon vocal' },

} as const satisfies Record<string, { scope: PermissionScope; group: PermissionGroup; label: string; icon: string; description: string }>;

// ─── Types dérivés automatiquement ─────────────────────────────────────────

/** Union des clés de permissions valides : 'VIEW' | 'READ' | 'WRITE' | ... */
export type Permission = keyof typeof PERMISSION_REGISTRY;

/** Valeur d'une permission dans un rôle ou une surcharge */
export type PermissionValue = 'ALLOW' | 'DENY' | 'INHERIT';

/** Toutes les clés de permissions sous forme de tableau */
export const PERMISSION_KEYS = Object.keys(PERMISSION_REGISTRY) as Permission[];

/** Métadonnées d'une permission */
export type PermissionMeta = (typeof PERMISSION_REGISTRY)[Permission];

/** Permissions réglables uniquement sur le rôle, pour toute l'organisation. */
export const ORG_PERMISSION_KEYS = PERMISSION_KEYS.filter(k => PERMISSION_REGISTRY[k].scope === 'org');

/** Permissions qu'un space peut redéfinir. */
export const SPACE_PERMISSION_KEYS = PERMISSION_KEYS.filter(k => PERMISSION_REGISTRY[k].scope === 'space');

/** Sous-ensemble redéfinissable sur un dossier de fichiers. */
export const FOLDER_PERMISSION_KEYS: Permission[] = ['VIEW', 'READ', 'WRITE', 'UPLOAD', 'FILE_ORGANIZE', 'FILE_DELETE', 'SHARE'];

/** Sous-ensemble redéfinissable sur un fichier. */
export const FILE_PERMISSION_KEYS: Permission[] = ['VIEW', 'READ', 'WRITE', 'UPLOAD', 'FILE_DELETE', 'SHARE'];

export type OverrideLevel = 'space' | 'folder' | 'file';

export const OVERRIDABLE_KEYS: Record<OverrideLevel, ReadonlySet<Permission>> = {
  space: new Set(SPACE_PERMISSION_KEYS),
  folder: new Set(FOLDER_PERMISSION_KEYS),
  file: new Set(FILE_PERMISSION_KEYS),
};

export function isPermissionKey(key: string): key is Permission {
  return Object.prototype.hasOwnProperty.call(PERMISSION_REGISTRY, key);
}

// ─── Anciennes clés (lecture seule) ─────────────────────────────────────────
// Les anciennes clés restent lues en base et dans les requêtes des clients pas
// encore à jour ; on n'écrit plus que les nouvelles. Une nouvelle clé sans
// ligne en base prend la valeur fusionnée (DENY > ALLOW > INHERIT) de ses
// sources. Les clés absentes d'ici (et sans ligne) retombent sur les valeurs
// par défaut des rôles système.

export const LEGACY_PERMISSION_SOURCES: Partial<Record<Permission, readonly string[]>> = {
  THREAD_CREATE:         ['FOLDER_CREATE'],
  THREAD_CREATE_PRIVATE: ['FOLDER_CREATE'],
  THREAD_MANAGE:         ['FOLDER_MANAGE'],
  THREAD_DELETE:         ['FOLDER_DELETE'],
  CATEGORY_MANAGE:       ['FOLDER_MANAGE'],
  MESSAGE_DELETE:        ['CONTENT_DELETE'],
  FILE_ORGANIZE:         ['FOLDER_MANAGE'],
  FILE_DELETE:           ['CONTENT_DELETE', 'FOLDER_DELETE'],
  TASK_CREATE:           ['WRITE'],
};

/** Ancienne clé → nouvelles clés qu'elle alimente. */
export const LEGACY_PERMISSION_TARGETS: Record<string, Permission[]> = (() => {
  const map: Record<string, Permission[]> = {};
  for (const [target, sources] of Object.entries(LEGACY_PERMISSION_SOURCES) as [Permission, readonly string[]][]) {
    for (const source of sources) {
      if (isPermissionKey(source)) continue;
      (map[source] ??= []).push(target);
    }
  }
  return map;
})();

/** Fusionne plusieurs valeurs : DENY > ALLOW > INHERIT. */
export function mergePermissionValues(values: readonly string[]): PermissionValue {
  if (values.includes('DENY')) return 'DENY';
  if (values.includes('ALLOW')) return 'ALLOW';
  return 'INHERIT';
}

/**
 * Lit un jeu de lignes { permission, value } (rôle ou surcharge), anciennes
 * clés comprises, et le rend au format actuel. Seules les clés renseignées
 * (directement ou via une ancienne clé) figurent dans le résultat.
 */
export function normalizePermissionValues(
  rows: ReadonlyArray<{ permission: string; value: string }>
): Partial<Record<Permission, PermissionValue>> {
  const byKey = new Map(rows.map(r => [r.permission, r.value]));
  const out: Partial<Record<Permission, PermissionValue>> = {};
  for (const key of PERMISSION_KEYS) {
    const direct = byKey.get(key);
    if (direct !== undefined) {
      out[key] = direct as PermissionValue;
      continue;
    }
    const legacy = (LEGACY_PERMISSION_SOURCES[key] ?? [])
      .map(source => byKey.get(source))
      .filter((v): v is string => v !== undefined);
    if (legacy.length > 0) out[key] = mergePermissionValues(legacy);
  }
  return out;
}

export interface OverrideRow {
  roleId: string | null;
  userId: string | null;
  permission: string;
  value: string;
}

/**
 * Surcharges stockées → format actuel, restreintes à ce que le niveau
 * accepte. Une ancienne surcharge d'espace sur ORG_ROLES, par exemple,
 * disparaît : elle n'a jamais eu de sens à ce niveau.
 */
export function normalizeOverrides(
  rows: ReadonlyArray<OverrideRow>,
  level: OverrideLevel
): Array<{ roleId: string | null; userId: string | null; permission: Permission; value: PermissionValue }> {
  const groups = new Map<string, { roleId: string | null; userId: string | null; rows: OverrideRow[] }>();
  for (const row of rows) {
    const k = `${row.roleId ?? ''}|${row.userId ?? ''}`;
    let g = groups.get(k);
    if (!g) groups.set(k, g = { roleId: row.roleId ?? null, userId: row.userId ?? null, rows: [] });
    g.rows.push(row);
  }
  const allowed = OVERRIDABLE_KEYS[level];
  const out: Array<{ roleId: string | null; userId: string | null; permission: Permission; value: PermissionValue }> = [];
  for (const g of groups.values()) {
    for (const [permission, value] of Object.entries(normalizePermissionValues(g.rows)) as [Permission, PermissionValue][]) {
      if (value === 'INHERIT' || !allowed.has(permission)) continue;
      out.push({ roleId: g.roleId, userId: g.userId, permission, value });
    }
  }
  return out;
}

/**
 * Entrée d'un client (éventuellement ancien) → clés actuelles. Une ancienne
 * clé alimente toutes ses cibles, sans écraser une nouvelle clé envoyée
 * explicitement dans la même requête.
 */
export function expandPermissionInput(
  input: Record<string, PermissionValue>
): Partial<Record<Permission, PermissionValue>> {
  const out: Partial<Record<Permission, PermissionValue>> = {};
  for (const [key, value] of Object.entries(input)) {
    if (isPermissionKey(key)) continue;
    for (const target of LEGACY_PERMISSION_TARGETS[key] ?? []) out[target] = value;
  }
  for (const [key, value] of Object.entries(input)) {
    if (isPermissionKey(key)) out[key] = value;
  }
  return out;
}

// ─── Validation Zod ─────────────────────────────────────────────────────────
import { z } from 'zod';

export const permissionSchema = z.enum(PERMISSION_KEYS as [Permission, ...Permission[]]);
export const permissionValueSchema = z.enum(['ALLOW', 'DENY', 'INHERIT']);

/** Clé actuelle ou ancienne clé encore acceptée en entrée. */
export const permissionInputSchema = z.string().refine(
  k => isPermissionKey(k) || k in LEGACY_PERMISSION_TARGETS,
  { message: 'Permission inconnue' }
);

// ─── Permissions par défaut des rôles système ───────────────────────────────

export type DefaultRolePermissions = Record<Permission, PermissionValue>;

const allow = (): DefaultRolePermissions =>
  Object.fromEntries(PERMISSION_KEYS.map(k => [k, 'ALLOW'])) as DefaultRolePermissions;

/** Tout refusé, sauf ce qui est listé. */
const only = (allowed: Permission[]): DefaultRolePermissions =>
  Object.fromEntries(PERMISSION_KEYS.map(k => [k, allowed.includes(k) ? 'ALLOW' : 'DENY'])) as DefaultRolePermissions;

export const SYSTEM_ROLE_DEFAULTS: Record<string, DefaultRolePermissions> = {
  OWNER: allow(),
  ADMIN: allow(),
  MEMBER: only([
    'THREAD_CREATE', 'THREAD_CREATE_PRIVATE',
    'VIEW', 'READ', 'WRITE', 'SHARE',
    'UPLOAD',
    'TASK_CREATE',
  ]),
  GUEST: only(['VIEW', 'READ']),
};

// ─── Rôles système (non-supprimables) ───────────────────────────────────────
export const SYSTEM_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'GUEST'] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

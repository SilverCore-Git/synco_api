/**
 * ============================================================
 * REGISTRE CENTRAL DES PERMISSIONS — UNIQUE SOURCE DE VÉRITÉ
 * ============================================================
 *
 * Pour AJOUTER une permission :
 *   → Ajouter une entrée dans PERMISSION_REGISTRY ci-dessous.
 *   → C'est tout. Types TS, validation Zod et UI se mettent à jour automatiquement.
 *
 * Pour SUPPRIMER une permission :
 *   → Retirer l'entrée du PERMISSION_REGISTRY.
 *   → Créer une migration Prisma pour nettoyer les données orphelines si nécessaire.
 */

export const PERMISSION_REGISTRY = {

  // Visibilité / Lecture
  VIEW:   { label: 'Voir',          icon: 'bi-eye',           description: 'Savoir que la ressource existe (espace, dossier, fichier)' },
  READ:   { label: 'Lire',          icon: 'bi-book-open',     description: 'Ouvrir, prévisualiser, télécharger un fichier' },
  
  // Création / Édition
  WRITE:  { label: 'Écrire',        icon: 'bi-pencil',        description: 'Poster des messages dans les threads' },
  UPLOAD: { label: 'Déposer',       icon: 'bi-upload',        description: 'Uploader des fichiers dans un espace ou dossier' },
  CREATE_SPACE: { label: 'Créer un espace', icon: 'bi-grid-plus', description: 'Créer de nouveaux espaces de travail' },
  CREATE_FOLDER: { label: 'Créer un salon', icon: 'bi-folder-plus', description: 'Créer de nouveaux dossiers ou salons' },
  DELETE: { label: 'Supprimer',     icon: 'bi-trash',         description: 'Supprimer des fichiers, dossiers ou messages' },
  
  // Gestion & Administration
  SHARE:  { label: 'Partager',      icon: 'bi-share',         description: 'Partager une ressource en interne' },
  INVITE_USERS: { label: 'Inviter', icon: 'bi-person-plus',   description: 'Inviter de nouveaux membres dans l\'organisation' },
  MANAGE: { label: 'Gérer',         icon: 'bi-gear',          description: 'Renommer, déplacer, modifier les paramètres' },
  ADMIN:  { label: 'Administrer',   icon: 'bi-shield-lock',   description: 'Gérer les membres et les rôles de la ressource' },

  // ✅ Pour ajouter une permission : ajouter UNE ligne ici.
  // Exemple : EXPORT: { label: 'Exporter', icon: 'bi-box-arrow-up', description: 'Exporter en PDF/CSV' },

} as const;

// ─── Types dérivés automatiquement ─────────────────────────────────────────
// Ne jamais déclarer ces types manuellement — ils se synchronisent avec le registre.

/** Union des clés de permissions valides : 'VIEW' | 'READ' | 'WRITE' | ... */
export type Permission = keyof typeof PERMISSION_REGISTRY;

/** Valeur d'une permission dans un override */
export type PermissionValue = 'ALLOW' | 'DENY' | 'INHERIT';

/** Toutes les clés de permissions sous forme de tableau */
export const PERMISSION_KEYS = Object.keys(PERMISSION_REGISTRY) as Permission[];

/** Métadonnées d'une permission (label, icône, description) */
export type PermissionMeta = (typeof PERMISSION_REGISTRY)[Permission];

// ─── Validation Zod ─────────────────────────────────────────────────────────
// Auto-dérivée : pas besoin de maintenir une liste séparée.
import { z } from 'zod';

export const permissionSchema = z.enum(PERMISSION_KEYS as [Permission, ...Permission[]]);
export const permissionValueSchema = z.enum(['ALLOW', 'DENY', 'INHERIT']);

// ─── Permissions par défaut des rôles système ───────────────────────────────
// Rôles non-modifiables créés automatiquement à la création d'une organisation.

export type DefaultRolePermissions = Record<Permission, PermissionValue>;

export const SYSTEM_ROLE_DEFAULTS: Record<string, DefaultRolePermissions> = {

  OWNER: Object.fromEntries(
    PERMISSION_KEYS.map(k => [k, 'ALLOW'])
  ) as DefaultRolePermissions,

  ADMIN: Object.fromEntries(
    PERMISSION_KEYS.map(k => [k, 'ALLOW'])
  ) as DefaultRolePermissions,

  MEMBER: {
    VIEW:   'ALLOW',
    READ:   'ALLOW',
    WRITE:  'ALLOW',
    UPLOAD: 'ALLOW',
    CREATE_SPACE: 'DENY',
    CREATE_FOLDER: 'ALLOW',
    DELETE: 'DENY',
    SHARE:  'ALLOW',
    INVITE_USERS: 'ALLOW',
    MANAGE: 'DENY',
    ADMIN:  'DENY',
  } as DefaultRolePermissions,

  GUEST: {
    VIEW:   'ALLOW',
    READ:   'ALLOW',
    WRITE:  'DENY',
    UPLOAD: 'DENY',
    CREATE_SPACE: 'DENY',
    CREATE_FOLDER: 'DENY',
    DELETE: 'DENY',
    SHARE:  'DENY',
    INVITE_USERS: 'DENY',
    MANAGE: 'DENY',
    ADMIN:  'DENY',
  } as DefaultRolePermissions,

};

// ─── Rôles système (non-supprimables) ───────────────────────────────────────
export const SYSTEM_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'GUEST'] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

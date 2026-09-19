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

  // Organisation (Paramètres)
  ORG_GENERAL: { label: 'Paramètres généraux', icon: 'bi-gear', description: 'Gérer les paramètres généraux (nom, logo, etc.)' },
  ORG_MEMBERS: { label: 'Gestion des membres', icon: 'bi-people', description: 'Gérer les membres (inviter, expulser)' },
  ORG_ROLES: { label: 'Rôles & Permissions', icon: 'bi-shield-lock', description: 'Gérer les rôles et permissions' },
  ORG_WEBHOOKS: { label: 'Webhooks', icon: 'bi-hdd-network', description: 'Configurer les webhooks' },
  ORG_STORAGE: { label: 'Stockage & Quotas', icon: 'bi-server', description: 'Gérer l\'espace de stockage de l\'organisation' },
  ORG_AI: { label: 'Synco IA', icon: 'bi-robot', description: 'Configurer l\'assistant Synco IA' },

  // Espaces de travail
  SPACE_CREATE: { label: 'Créer un espace', icon: 'bi-grid-plus', description: 'Créer de nouveaux espaces de travail' },
  SPACE_MANAGE: { label: 'Gérer un espace', icon: 'bi-grid', description: 'Modifier les paramètres d\'un espace' },
  SPACE_DELETE: { label: 'Supprimer un espace', icon: 'bi-trash', description: 'Supprimer un espace de travail' },

  // Salons & Dossiers
  FOLDER_CREATE: { label: 'Créer un salon', icon: 'bi-folder-plus', description: 'Créer de nouveaux salons ou dossiers' },
  FOLDER_MANAGE: { label: 'Gérer un salon', icon: 'bi-folder', description: 'Renommer et configurer un salon' },
  FOLDER_DELETE: { label: 'Supprimer un salon', icon: 'bi-trash', description: 'Supprimer un salon ou dossier' },

  // Contenu & Fichiers
  VIEW: { label: 'Voir', icon: 'bi-eye', description: 'Voir l\'existence de la ressource' },
  READ: { label: 'Lire', icon: 'bi-book-open', description: 'Lire les messages, télécharger des fichiers' },
  WRITE: { label: 'Écrire', icon: 'bi-pencil', description: 'Poster des messages dans les threads' },
  UPLOAD: { label: 'Déposer', icon: 'bi-upload', description: 'Uploader des fichiers' },
  CONTENT_DELETE: { label: 'Supprimer le contenu', icon: 'bi-eraser', description: 'Supprimer des messages ou des fichiers' },
  SHARE: { label: 'Partager', icon: 'bi-share', description: 'Partager une ressource' },

  // Tâches (Gestion Globale)
  TASK_UPDATE_ALL: { label: 'Modifier toutes les tâches', icon: 'bi-card-checklist', description: 'Modifier les détails de n\'importe quelle tâche (titre, assignés...)' },
  TASK_DELETE_ALL: { label: 'Supprimer toutes les tâches', icon: 'bi-trash-fill', description: 'Supprimer n\'importe quelle tâche' },
  TASK_STATUS_ALL: { label: 'Statut de toutes les tâches', icon: 'bi-check-all', description: 'Modifier le statut de n\'importe quelle tâche' },
  TASK_SUBTASK_ALL: { label: 'Sous-tâches (Globale)', icon: 'bi-list-nested', description: 'Créer des sous-tâches sur n\'importe quelle tâche' },

  // Tâches (Hiérarchique - Rôles Inférieurs)
  TASK_UPDATE_LOWER: { label: 'Modifier (Rôles Inférieurs)', icon: 'bi-card-text', description: 'Modifier les tâches créées par des rôles inférieurs' },
  TASK_DELETE_LOWER: { label: 'Supprimer (Rôles Inférieurs)', icon: 'bi-trash', description: 'Supprimer les tâches créées par des rôles inférieurs' },
  TASK_STATUS_LOWER: { label: 'Statut (Rôles Inférieurs)', icon: 'bi-check', description: 'Modifier le statut des tâches créées par des rôles inférieurs' },
  TASK_SUBTASK_LOWER: { label: 'Sous-tâches (Rôles Inférieurs)', icon: 'bi-diagram-3', description: 'Créer des sous-tâches sur les tâches de rôles inférieurs' },

  // Salons vocaux
  VOICE_MUTE_OTHERS: { label: 'Couper le micro des autres', icon: 'bi-mic-mute', description: "Forcer la coupure du micro d'un participant en salon vocal" },
  VOICE_DISCONNECT: { label: "Expulser d'un salon vocal", icon: 'bi-telephone-x', description: "Déconnecter un participant d'un salon vocal" },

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
    ORG_GENERAL: 'DENY',
    ORG_MEMBERS: 'DENY',
    ORG_ROLES: 'DENY',
    ORG_WEBHOOKS: 'DENY',
    ORG_STORAGE: 'DENY',
    ORG_AI: 'DENY',
    SPACE_CREATE: 'DENY',
    SPACE_MANAGE: 'DENY',
    SPACE_DELETE: 'DENY',
    FOLDER_CREATE: 'ALLOW',
    FOLDER_MANAGE: 'DENY',
    FOLDER_DELETE: 'DENY',
    VIEW: 'ALLOW',
    READ: 'ALLOW',
    WRITE: 'ALLOW',
    UPLOAD: 'ALLOW',
    CONTENT_DELETE: 'DENY',
    SHARE: 'ALLOW',
    TASK_UPDATE_ALL: 'DENY',
    TASK_DELETE_ALL: 'DENY',
    TASK_STATUS_ALL: 'DENY',
    TASK_SUBTASK_ALL: 'DENY',
    TASK_UPDATE_LOWER: 'DENY',
    TASK_DELETE_LOWER: 'DENY',
    TASK_STATUS_LOWER: 'DENY',
    TASK_SUBTASK_LOWER: 'DENY',
    VOICE_MUTE_OTHERS: 'DENY',
    VOICE_DISCONNECT: 'DENY',
  } as DefaultRolePermissions,

  GUEST: {
    ORG_GENERAL: 'DENY',
    ORG_MEMBERS: 'DENY',
    ORG_ROLES: 'DENY',
    ORG_WEBHOOKS: 'DENY',
    ORG_STORAGE: 'DENY',
    ORG_AI: 'DENY',
    SPACE_CREATE: 'DENY',
    SPACE_MANAGE: 'DENY',
    SPACE_DELETE: 'DENY',
    FOLDER_CREATE: 'DENY',
    FOLDER_MANAGE: 'DENY',
    FOLDER_DELETE: 'DENY',
    VIEW: 'ALLOW',
    READ: 'ALLOW',
    WRITE: 'DENY',
    UPLOAD: 'DENY',
    CONTENT_DELETE: 'DENY',
    SHARE: 'DENY',
    TASK_UPDATE_ALL: 'DENY',
    TASK_DELETE_ALL: 'DENY',
    TASK_STATUS_ALL: 'DENY',
    TASK_SUBTASK_ALL: 'DENY',
    TASK_UPDATE_LOWER: 'DENY',
    TASK_DELETE_LOWER: 'DENY',
    TASK_STATUS_LOWER: 'DENY',
    TASK_SUBTASK_LOWER: 'DENY',
    VOICE_MUTE_OTHERS: 'DENY',
    VOICE_DISCONNECT: 'DENY',
  } as DefaultRolePermissions,

};

// ─── Rôles système (non-supprimables) ───────────────────────────────────────
export const SYSTEM_ROLES = ['OWNER', 'ADMIN', 'MEMBER', 'GUEST'] as const;
export type SystemRole = (typeof SYSTEM_ROLES)[number];

/**
 * Politiques d'org des fonctionnalités IA : liste fermée et constantes (synco_ai_runtime/docs/plan/12 §11.1).
 * Fichier sans import : `conversationDeps.ts` en tire son type `PolicyFeature`.
 */

/** Fonctionnalités actives en v1 : seules celles-ci ont une politique lisible et modifiable. */
export const ACTIVE_FEATURES = ['autonomous_mode', 'runtime_mode', 'tool_auto_accept'] as const;

/** Réservées (PC42) : ni écran ni écriture, `PUT` → `409 feature_reserved`. */
export const RESERVED_FEATURES = ['subagents', 'agent_memory', 'runtime_transcription', 'rich_push'] as const;

export type ActiveFeature = (typeof ACTIVE_FEATURES)[number];
export type ReservedFeature = (typeof RESERVED_FEATURES)[number];
export type PolicyFeature = ActiveFeature | ReservedFeature;

export type PolicyMode = 'all' | 'none' | 'list';
export const POLICY_MODES: readonly PolicyMode[] = ['all', 'none', 'list'];

/** Raison de révocation d'une délégation `auto` au retrait du mode autonome (03 §8.1, 12 §11.4). */
export const AUTONOMY_WITHDRAWN = 'autonomy_withdrawn';

/**
 * Version courante de l'avertissement du mode autonome (C1 §5.4). Un opt-in enregistré avec une version
 * inférieure ne vaut plus « activé » : l'app redemande l'acceptation (12 §11.3, point 5).
 */
export const AUTONOMY_WARNING_VERSION = 1;

/** Liste `list` : au plus 1 000 membres par politique (PC30). */
export const FEATURE_LIST_MAX_MEMBERS = 1000;

export const isPolicyFeature = (v: unknown): v is PolicyFeature =>
    typeof v === 'string' && ([...ACTIVE_FEATURES, ...RESERVED_FEATURES] as string[]).includes(v);
export const isActiveFeature = (v: unknown): v is ActiveFeature => typeof v === 'string' && (ACTIVE_FEATURES as readonly string[]).includes(v);

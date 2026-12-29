/**
 * Politiques d'org des fonctionnalités IA : liste fermée et constantes (synco_ai_runtime/docs/plan/12 §11.1).
 * Fichier sans import : `conversationDeps.ts` en tire son type `PolicyFeature`.
 */

/** Fonctionnalités actives en v1 : seules celles-ci ont une politique lisible et modifiable. */
export const ACTIVE_FEATURES = [
    'autonomous_mode', 'runtime_mode', 'tool_auto_accept', 'web_access',
    // L17-model+byok (PC146) : fermées par défaut, sans opt-in (« activé » suit « autorisé »)
    'subagents', 'agent_memory', 'personal_ai_providers',
    // L19a : transcription des appels vocaux, fermée par défaut (conception CALL_TRANSCRIPTION_FEATURE.md §4.11)
    'call_transcription',
    // Messages vocaux : bouton « Transcrire », transcription locale par le destinataire (spéc synco_messages_vocaux §7)
    'voice_note_transcription',
    // Fournisseurs de transcription cloud (TRANSCRIPTION_PROVIDERS_FEATURE.md §7) : l'audio quitte l'appareil, fermée par défaut
    'cloud_transcription',
] as const;

/** Réservées (PC42) : ni écran ni écriture, `PUT` → `409 feature_reserved`. */
export const RESERVED_FEATURES = ['runtime_transcription', 'rich_push'] as const;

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

/**
 * Version courante de l'avertissement de l'accès web (12 §11.3, L00i, PC92). Même règle que le mode autonome :
 * une version inférieure ne vaut plus « activé ».
 */
export const WEB_ACCESS_WARNING_VERSION = 1;

/** Fonctionnalités activées par l'utilisateur lui-même (`AiFeatureOptIn`, `PUT …/me/:feature/opt-in`). */
export const OPT_IN_FEATURES = ['autonomous_mode', 'web_access'] as const;
export type OptInFeature = (typeof OPT_IN_FEATURES)[number];
export const isOptInFeature = (v: unknown): v is OptInFeature => typeof v === 'string' && (OPT_IN_FEATURES as readonly string[]).includes(v);

/** Version courante de l'avertissement d'une fonctionnalité à opt-in ; `null` pour les autres. */
export const warningVersionOf = (feature: string): number | null =>
    feature === 'autonomous_mode' ? AUTONOMY_WARNING_VERSION : feature === 'web_access' ? WEB_ACCESS_WARNING_VERSION : null;

/** Retrait de l'accès web (12 §11.4) : trame du flux et notification. */
export const WEB_ACCESS_FEATURE = 'web_access';

/**
 * Version courante de l'avertissement d'un fournisseur IA personnel (15 §12.4) : acceptée à l'ajout, portée par
 * la ligne `AiPersonalProvider` ; une version plus récente redemande l'acceptation avant le prochain usage.
 */
export const PERSONAL_PROVIDER_WARNING_VERSION = 1;

/** Au plus 5 fournisseurs personnels par membre et par org (15 §12.3). */
export const PERSONAL_PROVIDER_LIMIT = 5;

/** Liste `list` : au plus 1 000 membres par politique (PC30). */
export const FEATURE_LIST_MAX_MEMBERS = 1000;

export const isPolicyFeature = (v: unknown): v is PolicyFeature =>
    typeof v === 'string' && ([...ACTIVE_FEATURES, ...RESERVED_FEATURES] as string[]).includes(v);
export const isActiveFeature = (v: unknown): v is ActiveFeature => typeof v === 'string' && (ACTIVE_FEATURES as readonly string[]).includes(v);

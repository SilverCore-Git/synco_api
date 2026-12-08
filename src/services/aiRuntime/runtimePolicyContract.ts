/**
 * Politique runtime de l'org, forme NORMALISÉE (synco_ai_runtime/docs/plan/07 §6, 09 §1-§2,
 * décisions D4, D5, D6). Stockée dans `Organization.activeModules.aiConfig.runtime`, sans secret.
 *
 * FICHIER GELÉ (socle L02/L03) : L02 lit et normalise (`runtimePolicy.ts`, `orgAiConfig.ts`,
 * `GET /api/runtime/v1/llm-policy`, second verrou) ; L03 consomme (dépôt de délégation, bascule).
 * La forme STOCKÉE (jetons JSON) est décidée par L02 dans `runtimePolicy.ts` ; ce type ne décrit
 * que ce que lisent les services.
 */

export type RuntimeToolPolicy = 'auto' | 'ask' | 'deny';

/** Plafonds de l'org nommés en 09 §2 et §3 (portée « org ») ; l'org peut les abaisser, jamais les relever. */
export interface OrgRuntimeLimits {
    maxStepsPerTurn: number;
    maxTokensPerConversation: number;
    maxTokensPerTurn: number;
    maxTurnDurationSecs: number;
    maxOutputTokensPerCall: number;
    /** 09 §3 (00 §6 Q14 a = A, L03c) : `awaiting_confirmation` / `awaiting_user` au-delà → `failed` `confirmation_timeout`. */
    confirmationTimeoutSecs: number;
    /** 09 §3 (Q14 a = A) : `awaiting_key` au-delà → `failed` `key_timeout`. */
    keyTimeoutSecs: number;
    /** 15 §2.5, 09 §2 : enfants lancés par tour ; 0 = sous-agents désactivés (l'outil n'est plus offert). */
    maxSubagentsPerTurn: number;
    /** 15 §6.8, 09 §2 : tokens du palier `strong` par tour ; atteint, le routeur redescend à `main`. */
    maxStrongTokensPerTurn: number;
}

export interface OrgRuntimePolicy {
    /** Le mode runtime est proposé aux membres. `runtime` absent = false. */
    enabled: boolean;
    /** Membres autorisés à basculer : tous, ou la liste explicite des userId. */
    allowedMembers: 'all' | readonly string[];
    /** Durée maximale d'une délégation, en jours (fractionnaire admis : 1 h = 1/24), bornée [1 h, 30 j]. */
    maxDelegationDays: number;
    /** Politique par outil en l'absence de l'utilisateur (D5) ; outil absent = défaut par niveau de risque (L14). */
    toolPolicy: Readonly<Record<string, RuntimeToolPolicy>>;
    limits: OrgRuntimeLimits;
}

/** Bornes de `maxDelegationDays` (09 §1, D4). */
export const RUNTIME_DELEGATION_MIN_DAYS = 1 / 24;
export const RUNTIME_DELEGATION_MAX_DAYS = 30;

/**
 * Plancher des délais `awaiting_*` (`confirmationTimeoutSecs`, `keyTimeoutSecs`) : 1 h (00 §6 Q19,
 * décision PC21 du 2026-11-21, L03d). Une valeur plus basse est RAMENÉE à 1 h, à l'écriture
 * (normalisation de `aiConfig.runtime`) comme à l'application (maintenance), pour couvrir une valeur
 * plus basse déjà en base. Le plafond reste le défaut de 7 jours (abaissable seulement).
 */
export const RUNTIME_WAIT_TIMEOUT_MIN_SECS = 3_600;
export const RUNTIME_WAIT_TIMEOUT_KEYS = ['confirmationTimeoutSecs', 'keyTimeoutSecs'] as const;

/** Valeurs par défaut de 09 §2 (D6) et 09 §3 (délais d'attente : 7 jours). */
export const DEFAULT_ORG_RUNTIME_LIMITS: Readonly<OrgRuntimeLimits> = Object.freeze({
    maxStepsPerTurn: 25,
    maxTokensPerConversation: 2_000_000,
    maxTokensPerTurn: 300_000,
    maxTurnDurationSecs: 1_800,
    maxOutputTokensPerCall: 4_096,
    confirmationTimeoutSecs: 604_800,
    keyTimeoutSecs: 604_800,
    maxSubagentsPerTurn: 8,
    maxStrongTokensPerTurn: 100_000,
});

/** Minimum accepté par limite (1 par défaut) : `maxSubagentsPerTurn` vaut 0 pour couper les sous-agents. */
export const RUNTIME_LIMIT_MINIMUMS: Readonly<Partial<Record<keyof OrgRuntimeLimits, number>>> = Object.freeze({ maxSubagentsPerTurn: 0 });

/** Politique d'une org sans sous-clé `runtime` : mode runtime désactivé (lecture tolérante, 07 §6). */
export const DISABLED_ORG_RUNTIME_POLICY: Readonly<OrgRuntimePolicy> = Object.freeze({
    enabled: false,
    allowedMembers: 'all',
    maxDelegationDays: 7,
    toolPolicy: Object.freeze({}),
    limits: DEFAULT_ORG_RUNTIME_LIMITS,
});

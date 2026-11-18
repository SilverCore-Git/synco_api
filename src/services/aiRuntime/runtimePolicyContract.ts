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

/** Plafonds de l'org nommés en 09 §2 (portée « org ») ; l'org peut les abaisser, jamais les relever. */
export interface OrgRuntimeLimits {
    maxStepsPerTurn: number;
    maxTokensPerConversation: number;
    maxTokensPerTurn: number;
    maxTurnDurationSecs: number;
    maxOutputTokensPerCall: number;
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

/** Valeurs par défaut de 09 §2 (D6). */
export const DEFAULT_ORG_RUNTIME_LIMITS: Readonly<OrgRuntimeLimits> = Object.freeze({
    maxStepsPerTurn: 25,
    maxTokensPerConversation: 2_000_000,
    maxTokensPerTurn: 300_000,
    maxTurnDurationSecs: 1_800,
    maxOutputTokensPerCall: 4_096,
});

/** Politique d'une org sans sous-clé `runtime` : mode runtime désactivé (lecture tolérante, 07 §6). */
export const DISABLED_ORG_RUNTIME_POLICY: Readonly<OrgRuntimePolicy> = Object.freeze({
    enabled: false,
    allowedMembers: 'all',
    maxDelegationDays: 7,
    toolPolicy: Object.freeze({}),
    limits: DEFAULT_ORG_RUNTIME_LIMITS,
});

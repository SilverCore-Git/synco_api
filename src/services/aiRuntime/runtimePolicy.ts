import {
    DEFAULT_ORG_RUNTIME_LIMITS,
    DISABLED_ORG_RUNTIME_POLICY,
    RUNTIME_DELEGATION_MAX_DAYS,
    RUNTIME_DELEGATION_MIN_DAYS,
    RUNTIME_LIMIT_MINIMUMS,
    RUNTIME_WAIT_TIMEOUT_KEYS,
    RUNTIME_WAIT_TIMEOUT_MIN_SECS,
    type OrgRuntimeLimits,
    type OrgRuntimePolicy,
    type RuntimeToolPolicy,
} from './runtimePolicyContract.js';
import { isIdentifier } from './runtimeFormats.js';

/**
 * Politique runtime de l'org (synco_ai_runtime/docs/plan/07 §6, 09 §1-§2).
 *
 * PROPRIÉTÉ : L02. Signature de `readOrgRuntimePolicy` gelée (L03 l'appelle).
 *
 * FORME STOCKÉE (`Organization.activeModules.aiConfig.runtime`, JSON lisible par les membres, AUCUN
 * secret) — c'est la seule forme écrite (`normalizeStoredRuntimePolicy`, appelée par
 * `normalizeAiConfig`) :
 *
 *   {
 *     "enabled": true,                       // booléen ; absent/autre = false
 *     "members": "all" | "list",             // "list" = seuls memberIds peuvent basculer
 *     "memberIds": ["<userId>", …],          // identifiants 00 §3.2, dédoublonnés, ≤ 1000 ; [] si "all"
 *     "maxDelegationDays": 7,                // nombre (fraction admise : 1 h = 1/24), borné [1/24, 30]
 *     "toolPolicy": { "<outil>": "auto" | "ask" | "deny" },   // ≤ 200 entrées, nom ^[a-z0-9_]{1,64}$
 *     "limits": { "maxStepsPerTurn": 25, …,   // entiers ≥ 1, bornés par les défauts de 09 §2-§3 (abaissables seulement)
 *                 "confirmationTimeoutSecs": 604800, "keyTimeoutSecs": 604800,  // délais awaiting_* (09 §3, Q14 a), ≥ 3600 (Q19)
 *                 "maxSubagentsPerTurn": 8 (≥ 0), "maxStrongTokensPerTurn": 100000 }  // 15 §2.5, §6.8 ; abaissables seulement
 *   }
 *
 * LECTURE TOLÉRANTE (formats rétrocompatibles) : `runtime` absent ou non objet = mode runtime désactivé ;
 * champ absent = défaut de 09 ; valeur invalide = défaut, SAUF `members` : une valeur inconnue est lue
 * comme une liste (vide si `memberIds` est invalide) — on ne réélargit jamais l'accès sur une donnée
 * corrompue. `members` absent : « tous » seulement si `memberIds` est absent ou `[]` ; sinon liste (les
 * identifiants invalides sont retirés, la liste peut être vide).
 */

export * from './runtimePolicyContract.js';

export const RUNTIME_POLICY_MAX_MEMBER_IDS = 1000;
export const RUNTIME_POLICY_MAX_TOOLS = 200;
const TOOL_NAME = /^[a-z0-9_]{1,64}$/;
const LIMIT_KEYS = Object.keys(DEFAULT_ORG_RUNTIME_LIMITS) as Array<keyof OrgRuntimeLimits>;

export interface StoredOrgRuntimePolicy {
    enabled: boolean;
    members: 'all' | 'list';
    memberIds: string[];
    maxDelegationDays: number;
    toolPolicy: Record<string, RuntimeToolPolicy>;
    limits: OrgRuntimeLimits;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isToolPolicy = (v: unknown): v is RuntimeToolPolicy => v === 'auto' || v === 'ask' || v === 'deny';

function readMemberIds(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const out = new Set<string>();
    for (const id of raw) {
        if (isIdentifier(id)) out.add(id);
        if (out.size >= RUNTIME_POLICY_MAX_MEMBER_IDS) break;
    }
    return [...out];
}

function readDelegationDays(raw: unknown): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return DISABLED_ORG_RUNTIME_POLICY.maxDelegationDays;
    return Math.min(RUNTIME_DELEGATION_MAX_DAYS, Math.max(RUNTIME_DELEGATION_MIN_DAYS, raw));
}

function readToolPolicy(raw: unknown): Record<string, RuntimeToolPolicy> {
    const out: Record<string, RuntimeToolPolicy> = {};
    if (!isObject(raw)) return out;
    let n = 0;
    for (const [name, value] of Object.entries(raw)) {
        if (n >= RUNTIME_POLICY_MAX_TOOLS) break;
        if (TOOL_NAME.test(name) && isToolPolicy(value)) {
            out[name] = value;
            n++;
        }
    }
    return out;
}

function readLimits(raw: unknown): OrgRuntimeLimits {
    const src = isObject(raw) ? raw : {};
    const out = { ...DEFAULT_ORG_RUNTIME_LIMITS };
    for (const key of LIMIT_KEYS) {
        const v = src[key];
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= (RUNTIME_LIMIT_MINIMUMS[key] ?? 1)) out[key] = Math.min(v, DEFAULT_ORG_RUNTIME_LIMITS[key]);
    }
    // Q19 (L03d) : délais awaiting_* jamais sous 1 h (une valeur valide plus basse est ramenée au plancher).
    for (const key of RUNTIME_WAIT_TIMEOUT_KEYS) out[key] = Math.max(out[key], RUNTIME_WAIT_TIMEOUT_MIN_SECS);
    return out;
}

/** Forme stockée normalisée, ou undefined si `raw` n'est pas un objet (sous-clé absente). */
export function normalizeStoredRuntimePolicy(raw: unknown): StoredOrgRuntimePolicy | undefined {
    if (!isObject(raw)) return undefined;
    const memberIds = readMemberIds(raw.memberIds);
    let members: 'all' | 'list';
    if (raw.members === 'all') members = 'all';
    else if (raw.members === 'list') members = 'list';
    // `members` absent : « tous » seulement si `memberIds` est lui aussi absent ou une liste vide ; un
    // `memberIds` présent mais corrompu donne une liste (éventuellement vide), jamais « tous ».
    else if (raw.members === undefined) members = raw.memberIds === undefined || (Array.isArray(raw.memberIds) && raw.memberIds.length === 0) ? 'all' : 'list';
    else members = 'list';
    return {
        enabled: raw.enabled === true,
        members,
        memberIds: members === 'list' ? memberIds : [],
        maxDelegationDays: readDelegationDays(raw.maxDelegationDays),
        toolPolicy: readToolPolicy(raw.toolPolicy),
        limits: readLimits(raw.limits),
    };
}

/** `aiConfig` = `Organization.activeModules.aiConfig` tel que stocké (format quelconque, y compris v1). */
export function readOrgRuntimePolicy(aiConfig: unknown): OrgRuntimePolicy {
    const stored = normalizeStoredRuntimePolicy(isObject(aiConfig) ? aiConfig.runtime : undefined);
    if (!stored) return DISABLED_ORG_RUNTIME_POLICY;
    return {
        enabled: stored.enabled,
        allowedMembers: stored.members === 'all' ? 'all' : Object.freeze([...stored.memberIds]),
        maxDelegationDays: stored.maxDelegationDays,
        toolPolicy: Object.freeze({ ...stored.toolPolicy }),
        limits: Object.freeze({ ...stored.limits }),
    };
}

/** La politique autorise-t-elle cet utilisateur à utiliser le mode runtime ? */
export function isRuntimeAllowedForUser(policy: OrgRuntimePolicy, userId: string): boolean {
    if (!policy.enabled) return false;
    return policy.allowedMembers === 'all' || policy.allowedMembers.includes(userId);
}

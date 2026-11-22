import type { Request, Response } from 'express';

/**
 * Contrat d'authentification du canal interne runtime → API (refonte Synco AI).
 *
 * Spécification : synco_ai_runtime/docs/plan/04-canal-interne.md §1-§3 et §8.
 *
 * FICHIER GELÉ (socle L02/L03) : types, constantes et accesseurs partagés. Ni L02 ni L03 ne le
 * modifient ; l'implémentation des middlewares vit dans `runtimeAuth.ts` (L02), qui réexporte tout
 * ce module. Les consommateurs (routes de L02 et L03) importent depuis `runtimeAuth.ts`.
 */

// ---------------------------------------------------------------------------
// En-têtes et paramètres de la signature (04 §2)
// ---------------------------------------------------------------------------

/** En-têtes HTTP (Express les présente en minuscules). */
export const RUNTIME_ID_HEADER = 'x-synco-runtime';
export const RUNTIME_TIMESTAMP_HEADER = 'x-synco-timestamp';
export const RUNTIME_NONCE_HEADER = 'x-synco-nonce';
/** `authId` de l'autorisation de session, absent pour les routes sans utilisateur. */
export const RUNTIME_AUTH_HEADER = 'x-synco-auth';
export const RUNTIME_SIGNATURE_HEADER = 'x-synco-signature';

/** Étiquette de domaine préfixée aux octets signés (04 §2.2), octet nul compris. */
export const RUNTIME_REQUEST_SIGNATURE_DOMAIN = 'synco-rt-request-v1\0';
/** Valeur de AUTH dans les octets signés quand `x-synco-auth` est absent. */
export const RUNTIME_NO_AUTH_PLACEHOLDER = '-';
/** Fenêtre d'horloge des requêtes internes, en secondes (04 §2.3 étape 2). */
export const RUNTIME_MAX_CLOCK_DRIFT_SECS = 60;
/** Durée de vie d'un nonce dans le cache anti-rejeu, en secondes (≥ 2 × fenêtre). */
export const RUNTIME_NONCE_TTL_SECS = 120;
/** Taille maximale du cache de nonces (LRU en mémoire). */
export const RUNTIME_NONCE_CACHE_MAX = 100_000;

/** Plafonds de corps (04 §1, 09 §4). */
export const RUNTIME_BODY_LIMIT_BYTES = 256 * 1024;
export const RUNTIME_TRANSCRIPT_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
/** `POST …/plans` (12 §12.2, PC61) : le plan chiffré en `pendingToolCall` peut atteindre ~350 Kio en base64. */
export const RUNTIME_PLAN_BODY_LIMIT_BYTES = 1024 * 1024;

/** Préfixe de montage du canal interne dans index.ts. */
export const RUNTIME_CHANNEL_PREFIX = '/api/runtime/v1';

// ---------------------------------------------------------------------------
// Codes d'erreur (04 §8 ; `runtime_disabled` : vibe/features/SYNCOAI_REFONTE_FEATURE.md §2)
// ---------------------------------------------------------------------------

export type RuntimeChannelErrorCode =
    | 'runtime_disabled'
    | 'rt_sig_missing'
    | 'rt_clock_skew'
    | 'rt_unknown'
    | 'rt_revoked'
    | 'rt_sig_invalid'
    | 'rt_replay'
    | 'rt_rate_limited'
    | 'auth_invalid'
    | 'auth_revoked'
    | 'auth_expired'
    | 'delegation_expired'
    | 'delegation_revoked'
    | 'out_of_scope'
    | 'key_not_delegated'
    | 'forbidden'
    | 'lease_conflict'
    | 'rev_conflict'
    | 'invalid_body'
    | 'ai_disabled'
    | 'not_found'
    // 12 §10.4 : second verrou d'une délégation `auto` dont la politique d'org ne permet plus le mode autonome
    | 'feature_not_allowed';

/** Statut HTTP de chaque code (04 §8). */
export const RUNTIME_CHANNEL_ERROR_STATUS: Readonly<Record<RuntimeChannelErrorCode, number>> = {
    runtime_disabled: 503,
    rt_sig_missing: 401,
    rt_clock_skew: 401,
    rt_unknown: 404,
    rt_revoked: 401,
    rt_sig_invalid: 401,
    rt_replay: 401,
    rt_rate_limited: 429,
    auth_invalid: 403,
    auth_revoked: 403,
    auth_expired: 403,
    delegation_expired: 403,
    delegation_revoked: 403,
    out_of_scope: 403,
    key_not_delegated: 403,
    forbidden: 403,
    lease_conflict: 409,
    rev_conflict: 409,
    invalid_body: 400,
    ai_disabled: 403,
    not_found: 404,
    feature_not_allowed: 403,
};

/** Corps de toute réponse d'erreur du canal : un code machine, jamais de détail (00 §3.4). */
export interface RuntimeChannelErrorBody {
    error: RuntimeChannelErrorCode;
}

/** Répond par le code machine et son statut HTTP. */
export function sendRuntimeError(res: Response, code: RuntimeChannelErrorCode): void {
    const body: RuntimeChannelErrorBody = { error: code };
    res.status(RUNTIME_CHANNEL_ERROR_STATUS[code]).json(body);
}

// ---------------------------------------------------------------------------
// Contextes posés par les middlewares
// ---------------------------------------------------------------------------

/**
 * Posé par `requireRuntimeSignature` après les étapes 1 à 5 de 04 §2.3 : la requête vient du
 * runtime `runtimeId`, actif, appairé à l'org `orgId`.
 */
export interface RuntimeRequestContext {
    /** `AiRuntime.id` du signataire (en-tête `x-synco-runtime`, signature vérifiée). */
    runtimeId: string;
    /** `AiRuntime.orgId` lu en base, jamais pris de la requête. */
    orgId: string;
    /** Octets exacts du corps, tels que signés (vide si pas de corps). */
    bodyBytes: Buffer;
    /**
     * Corps JSON analysé à partir de `bodyBytes` (`undefined` si corps vide). Non validé : chaque
     * route le valide (zod) et répond `invalid_body`. `req.body` n'est PAS rempli sur ce canal.
     */
    body: unknown;
}

/**
 * Posé par `requireSessionAuthorization` après les vérifications de 04 §3.2 (second verrou) : le
 * runtime agit pour CET utilisateur, dans CETTE org, sur CETTE conversation. Tous les champs
 * viennent de l'enregistrement `AiSessionAuthorization` (et de la délégation active), jamais du
 * corps ni du chemin de la requête.
 */
export interface SessionAuthorizationContext {
    /** `AiSessionAuthorization.id` (en-tête `x-synco-auth`). */
    authId: string;
    userId: string;
    orgId: string;
    sessionId: string;
    runtimeId: string;
    /** Délégation active de (userId, runtimeId) au moment de la requête. */
    delegationId: string;
    /** = expiration de la délégation active. */
    expiresAt: Date;
}

declare global {
    namespace Express {
        interface Request {
            /** Posé par requireRuntimeSignature (canal /api/runtime/v1 uniquement). */
            runtime?: RuntimeRequestContext;
            /** Posé par requireSessionAuthorization (routes S+A de 04 §4). */
            runtimeSession?: SessionAuthorizationContext;
        }
    }
}

/**
 * Contexte du runtime authentifié. Lève si appelé sur une route non protégée par
 * `requireRuntimeSignature` : c'est une erreur de montage, jamais une condition d'exécution.
 */
export function getRuntimeContext(req: Request): RuntimeRequestContext {
    if (!req.runtime) throw new Error('runtime context missing: route not behind requireRuntimeSignature');
    return req.runtime;
}

/**
 * Contexte de l'autorisation de session. Lève si appelé sur une route non protégée par
 * `requireSessionAuthorization` (erreur de montage).
 */
export function getSessionAuthorization(req: Request): SessionAuthorizationContext {
    if (!req.runtimeSession) {
        throw new Error('session authorization missing: route not behind requireSessionAuthorization');
    }
    return req.runtimeSession;
}

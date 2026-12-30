import type { Response } from 'express';
import type { ConversationDeps, Db } from './conversationDeps.js';

/**
 * Résultat d'un service de L03 : un code machine stable (00 §3.4), jamais de détail interne.
 * Les codes du canal interne sont ceux de 04 §8 ; ceux des routes utilisateur, ceux de 03 §14 et
 * de vibe/features/SYNCOAI_REFONTE_FEATURE.md §10 (L03).
 */
export type L03ErrorCode =
    // 03 §14
    | 'delegation_invalid'
    | 'delegation_entry_forbidden'
    | 'delegation_not_allowed'
    | 'runtime_unavailable'
    | 'delegation_expired'
    | 'delegation_revoked'
    // E2EE v5 (D43) : compte v5 face à un runtime v1 (clés EC), qui ne peut ouvrir ni `srd2` ni un mandat v3
    | 'runtime_update_required'
    // 04 §8
    | 'auth_invalid'
    | 'auth_revoked'
    | 'auth_expired'
    | 'out_of_scope'
    | 'key_not_delegated'
    | 'forbidden'
    | 'lease_conflict'
    | 'rev_conflict'
    | 'invalid_body'
    | 'ai_disabled'
    | 'not_found'
    | 'rt_rate_limited'
    // conversations (L03)
    | 'runtime_owned'
    | 'not_runtime'
    | 'already_runtime'
    | 'session_busy'
    | 'encryption_scheme_conflict'
    | 'inbox_full'
    | 'rate_limited'
    | 'tool_denied_by_policy'
    // enveloppe rt1 posée après la création d'un salon (00 §6 Q11 = B, L03c)
    | 'envelope_exists'
    // create_thread sans categoryId dans une org ou un espace sans catégorie visible (00 §6 Q23, L03d)
    | 'no_default_category'
    // réinitialisation d'une enveloppe rt1 : aucune enveloppe posée (00 §6 Q21, L03d)
    | 'envelope_not_set'
    // réinitialisation refusée : aucune nouvelle pose possible (runtime désappairé, aucune délégation active)
    | 'repose_unavailable'
    // rotation des clés (14 §5.3, L21c) : écriture sous une clé à renouveler ou retirée
    | 'key_rotation_required'
    | 'key_rotated'
    // plans d'action et mode autonome (12 §14, L03g)
    | 'autonomy_required'
    | 'feature_not_allowed'
    // POST …/members hors mode `list` (12 §12.3, §14)
    | 'policy_not_list'
    | 'action_not_accepted'
    // PC69 : empreinte de la décision (recalculée par l'app) ≠ serverDigests déposé par le runtime
    | 'plan_digest_mismatch'
    | 'plan_exists'
    | 'plan_not_pending'
    | 'plan_claimed'
    | 'plan_not_claimable'
    | 'plan_claim_lost'
    | 'plan_not_executing'
    | 'plan_phase_mismatch'
    | 'action_state_conflict'
    | 'action_output_missing'
    // PATCH /e2ee/messages/:id : le message visé n'est pas un m3 rt1: d'une délégation de ce même utilisateur vers ce runtime (12 §4.3, L15-rt)
    | 'not_agent_message'
    // fichier de plus de 256 Kio demandé par `POST /e2ee/files/:fileId/download` (04 §4.3, relais CDN, L15-cdn)
    | 'file_too_large'
    // artefacts (13 §5, L03j)
    | 'artifact_too_large'
    | 'artifact_exists'
    | 'artifact_quota';

export const L03_ERROR_STATUS: Readonly<Record<L03ErrorCode, number>> = {
    delegation_invalid: 400,
    delegation_entry_forbidden: 403,
    delegation_not_allowed: 403,
    runtime_unavailable: 409,
    delegation_expired: 403,
    delegation_revoked: 403,
    runtime_update_required: 409,
    auth_invalid: 403,
    auth_revoked: 403,
    auth_expired: 403,
    out_of_scope: 403,
    key_not_delegated: 403,
    forbidden: 403,
    lease_conflict: 409,
    rev_conflict: 409,
    invalid_body: 400,
    ai_disabled: 403,
    not_found: 404,
    rt_rate_limited: 429,
    runtime_owned: 409,
    not_runtime: 409,
    already_runtime: 409,
    session_busy: 409,
    encryption_scheme_conflict: 409,
    inbox_full: 429,
    rate_limited: 429,
    tool_denied_by_policy: 403,
    envelope_exists: 409,
    no_default_category: 409,
    envelope_not_set: 409,
    key_rotation_required: 409,
    key_rotated: 409,
    repose_unavailable: 409,
    autonomy_required: 403,
    feature_not_allowed: 403,
    policy_not_list: 409,
    action_not_accepted: 403,
    plan_digest_mismatch: 409,
    plan_exists: 409,
    plan_not_pending: 409,
    plan_claimed: 409,
    plan_not_claimable: 409,
    plan_claim_lost: 409,
    plan_not_executing: 409,
    plan_phase_mismatch: 409,
    action_state_conflict: 409,
    action_output_missing: 409,
    not_agent_message: 409,
    file_too_large: 413,
    artifact_too_large: 413,
    artifact_exists: 409,
    artifact_quota: 409,
};

export type Result<T> = { ok: true; value: T } | { ok: false; code: L03ErrorCode };

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });
export const err = <T = never>(code: L03ErrorCode): Result<T> => ({ ok: false, code });

export function sendL03Error(res: Response, code: L03ErrorCode): void {
    res.status(L03_ERROR_STATUS[code]).json({ error: code });
}

/** Contexte d'exécution d'un service : base (ou transaction) + dépendances + horloge. */
export interface ServiceCtx {
    db: Db;
    deps: ConversationDeps;
    now: Date;
}

export async function makeCtx(deps: ConversationDeps): Promise<ServiceCtx> {
    return { db: await deps.db(), deps, now: deps.now() };
}

/** Erreur d'unicité Prisma (P2002), aussi levée par la base en mémoire des tests. */
export function isUniqueViolation(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/** Lève pour annuler une transaction interactive, rattrapée par l'appelant. */
export class AbortTx extends Error {
    constructor(readonly code: L03ErrorCode) {
        super(code);
    }
}

/**
 * Étiquette d'erreur journalisable (04 §7) : nom et code seulement, JAMAIS `message` — Prisma y
 * recopie l'invocation (valeurs comprises) et un outil peut y recopier ses arguments.
 */
export function errorTag(error: unknown): string {
    if (typeof error !== 'object' || error === null) return typeof error;
    const name = (error as { name?: unknown }).name;
    const code = (error as { code?: unknown }).code;
    return [typeof name === 'string' ? name : 'Error', typeof code === 'string' ? code : ''].filter(Boolean).join(':');
}

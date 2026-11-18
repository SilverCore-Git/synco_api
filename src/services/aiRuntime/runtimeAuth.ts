import type { RequestHandler } from 'express';
import { sendRuntimeError } from './runtimeAuthContract.js';

/**
 * Middlewares d'authentification du canal interne runtime → API
 * (synco_ai_runtime/docs/plan/04-canal-interne.md §2-§3).
 *
 * PROPRIÉTÉ : L02 remplit l'implémentation. Les NOMS et SIGNATURES exportés ci-dessous, ainsi que
 * la réexportation du contrat, sont gelés (socle L02/L03) : L03 les consomme tels quels.
 *
 * État socle : implémentation provisoire FERMÉE PAR DÉFAUT — tout est refusé par
 * `503 { "error": "runtime_disabled" }` (cf. runtimeAuth.test.ts).
 */

export * from './runtimeAuthContract.js';

/**
 * Vérifie la requête signée du runtime (04 §2.3, étapes 1 à 5) puis pose `req.runtime`
 * (`RuntimeRequestContext`). Lit lui-même le corps brut (plafonds `RUNTIME_*_BODY_LIMIT_BYTES`) :
 * aucun analyseur de corps n'est monté avant lui sur `/api/runtime/v1`.
 *
 * Erreurs : `rt_sig_missing`, `rt_clock_skew`, `rt_unknown`, `rt_revoked`, `rt_sig_invalid`,
 * `rt_replay`, `invalid_body` (corps trop gros ou JSON illisible), `ai_disabled`.
 */
export const requireRuntimeSignature: RequestHandler = (_req, res) => {
    sendRuntimeError(res, 'runtime_disabled');
};

/**
 * Second verrou (04 §3.2) pour les routes S+A : exige `x-synco-auth`, vérifie l'autorisation de
 * session, la délégation active, l'appartenance de l'utilisateur, la politique de l'org et la
 * conversation (régime runtime, signataire) ; si la route porte `:sessionId`, il doit être celui de
 * l'autorisation. Pose `req.runtimeSession` (`SessionAuthorizationContext`). À monter APRÈS
 * `requireRuntimeSignature`, au niveau de la route, avant toute lecture de données.
 *
 * Erreurs : `auth_invalid`, `auth_revoked`, `auth_expired`, `delegation_expired`,
 * `delegation_revoked`, `out_of_scope`.
 */
export const requireSessionAuthorization: RequestHandler = (_req, res) => {
    sendRuntimeError(res, 'runtime_disabled');
};

/**
 * Chaîne montée devant TOUTES les routes de `/api/runtime/v1` (routes/runtimeInternal/index.ts).
 * L02 peut y ajouter, dans cet ordre conseillé : limiteur d'échecs par IP avant signature,
 * `requireRuntimeSignature`, limiteur par runtimeId (09 §4), contrôle module IA / org bannie (04 §1).
 * Elle doit toujours contenir `requireRuntimeSignature`.
 */
export const runtimeChannelGuards: RequestHandler[] = [requireRuntimeSignature];

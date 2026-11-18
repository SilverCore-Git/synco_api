import { Router } from 'express';

/**
 * Délégations d'un utilisateur vers le runtime de l'org (docs/plan/03).
 *
 * Monté sur `/api/orgs/:orgId/ai/runtime/delegations` par aiRuntimeMounts.ts (après aiChatRouter), sous authMiddleware,
 * orgBanMiddleware et aiLimiter. Les gardes des routeurs IA existants montés avant (appartenance à
 * l'org) s'appliquent déjà.
 *
 * PROPRIÉTÉ : L03. Socle : routeur vide.
 *
 * Routes à implémenter (vibe/features/SYNCOAI_REFONTE_FEATURE.md §4.1) :
 *
 *   POST   /                            [membre autorisé par la politique] dépôt d'une délégation (03 §7.1)
 *   GET    /current                     [membre] état de sa délégation
 *   GET    /current/missing             [membre] clés manquantes (P11, 03 §7.2)
 *   POST   /:delegationId/entries       [propriétaire de la délégation] ajout d'entrées
 *   DELETE /current                     [membre] révocation par l'utilisateur
 *   DELETE /:delegationId               [propriétaire ou ORG_AI] révocation par un admin
 *   GET    /:delegationId/mandate       [membre] mandat public (03 §10)
 *
 * Règles de montage (socle) :
 *   - gardes au niveau de chaque route, JAMAIS un `router.use()` qui répond : ce routeur partage
 *     ses préfixes avec d'autres routeurs IA (cf. aiRuntimeMounts.test.ts) ;
 *   - Déclarer les routes `/current…` AVANT `/:delegationId…` (sinon `DELETE /current` tombe sur `/:delegationId`).
 */
const router = Router({ mergeParams: true });

export default router;

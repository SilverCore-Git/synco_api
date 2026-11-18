import { Router } from 'express';

/**
 * Registre du runtime de l'org (côté utilisateur, Keycloak).
 *
 * Monté sur `/api/orgs/:orgId/ai/runtime` par aiRuntimeMounts.ts (après aiChatRouter), sous authMiddleware,
 * orgBanMiddleware et aiLimiter. Les gardes des routeurs IA existants montés avant (appartenance à
 * l'org) s'appliquent déjà.
 *
 * PROPRIÉTÉ : L02. Socle : routeur vide.
 *
 * Routes à implémenter (vibe/features/SYNCOAI_REFONTE_FEATURE.md §4.1) :
 *
 *   GET    /                            [membre de l'org] runtime de l'org : runtimeId, url, fingerprint, certificate, online, lastSeenAt, politique (01, 04 §6)
 *   POST   /                            [propriétaire ou ORG_AI] dépôt du certificat signé côté client (01 §7) ; 409 runtime_exists
 *   DELETE /                            [propriétaire ou ORG_AI] désappairage, transaction complète de 01 §9 (runtime, délégations, autorisations, conversations)
 *
 * Règles de montage (socle) :
 *   - gardes au niveau de chaque route, JAMAIS un `router.use()` qui répond : ce routeur partage
 *     ses préfixes avec d'autres routeurs IA (cf. aiRuntimeMounts.test.ts) ;
 *   - Ne pas déclarer de route sous /delegations : ce préfixe appartient à aiRuntimeDelegations.ts (L03), monté AVANT ce routeur.
 */
const router = Router({ mergeParams: true });

export default router;

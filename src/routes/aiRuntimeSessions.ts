import { Router } from 'express';

/**
 * Conversation en mode runtime, côté utilisateur (docs/plan/03 §6, 04 §5, 05 §6.2).
 *
 * Monté sur `/api/orgs/:orgId/ai/sessions/:sessionId` par aiRuntimeMounts.ts (après aiChatRouter), sous authMiddleware,
 * orgBanMiddleware et aiLimiter. Les gardes des routeurs IA existants montés avant (appartenance à
 * l'org) s'appliquent déjà.
 *
 * PROPRIÉTÉ : L03. Socle : routeur vide.
 *
 * Routes à implémenter (vibe/features/SYNCOAI_REFONTE_FEATURE.md §4.1) :
 *
 *   GET    /key                         [propriétaire] clé de conversation CK scellée (03 §6.2)
 *   POST   /switch-to-runtime           [propriétaire] bascule vers le runtime, crée l'autorisation (04 §5)
 *   POST   /switch-to-local             [propriétaire] retour en local (04 §5, 08 §3)
 *   POST   /inbox                       [propriétaire] dépôt d'un message / d'une décision (05 §6.2)
 *
 * Règles de montage (socle) :
 *   - gardes au niveau de chaque route, JAMAIS un `router.use()` qui répond : ce routeur partage
 *     ses préfixes avec d'autres routeurs IA (cf. aiRuntimeMounts.test.ts) ;
 *   - Les routes existantes GET/PATCH/DELETE `/:sessionId` restent dans aiSessions.ts (monté avant) ; leurs extensions (régime, garde encryptionScheme, 409 runtime_owned) sont des modifications de aiSessions.ts attribuées à L03.
 */
const router = Router({ mergeParams: true });

export default router;

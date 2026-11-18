import { Router } from 'express';

/**
 * Tickets Ed25519 de la refonte Synco AI (synco_ai_runtime/docs/plan/02-tickets.md), côté utilisateur.
 *
 * PROPRIÉTÉ : L02. Socle : routeurs vides.
 *
 * Routeur par défaut — monté sur `/api/orgs/:orgId/ai` par aiRuntimeMounts.ts (après aiChatRouter),
 * sous authMiddleware, orgBanMiddleware et aiLimiter :
 *
 *   POST   /gateway-ticket                       [membre, fournisseur gateway activé] ticket sgt1 (02 §4)
 *   POST   /sessions/:sessionId/runtime-ticket   [propriétaire, autorisation active]   ticket srt1 (02 §3)
 *
 * `aiTicketKeysRouter` — monté sur `/api/ai/ticket-keys`, PUBLIC (avant authMiddleware) :
 *
 *   GET    /                                     [publique] clés publiques des tickets IA (02 §7)
 *
 * Règles de montage (socle) : gardes au niveau de chaque route, JAMAIS un `router.use()` qui
 * répond — le routeur par défaut est monté sur tout `/api/orgs/:orgId/ai` (cf. aiRuntimeMounts.test.ts).
 */
const router = Router({ mergeParams: true });

export const aiTicketKeysRouter = Router();

export default router;

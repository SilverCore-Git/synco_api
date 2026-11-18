import { Router } from 'express';

/**
 * Canal interne `/api/runtime/v1` — Conversations en régime runtime : liste, bail, historique, statut, boîte, outils, push.
 * Spécification : synco_ai_runtime/docs/plan/04-canal-interne.md §4 (liste FERMÉE : toute route absente
 * de 04 §4 n'existe pas ; en ajouter une = modifier d'abord la spec).
 *
 * Monté par routes/runtimeInternal/index.ts DERRIÈRE `runtimeChannelGuards` (signature Ed25519 du
 * runtime, jamais Keycloak) : `getRuntimeContext(req)` est toujours disponible. Les routes S+A ajoutent
 * `requireSessionAuthorization` AU NIVEAU DE LA ROUTE, puis lisent `getSessionAuthorization(req)`
 * (import depuis '@/services/aiRuntime/runtimeAuth.js'). Le corps est `getRuntimeContext(req).body`
 * (unknown, à valider) : `req.body` n'est pas rempli sur ce canal.
 *
 * PROPRIÉTÉ : L03. Socle : routeur vide.
 *
 * Routes à implémenter (Auth : S = signature seule, S+A = signature + autorisation de session) :
 *
 *   GET    /conversations                                   S    ?state=pending : conversations qui demandent un worker
 *   GET    /conversations/:sessionId                        S+A  conversation chiffrée
 *   POST   /conversations/:sessionId/lease                  S+A  prendre ou renouveler le bail (07 §4) ; 409 lease_conflict
 *   DELETE /conversations/:sessionId/lease                  S+A  rendre le bail
 *   PUT    /conversations/:sessionId/transcript             S+A  écriture conditionnée (07 §4.3), corps ≤ 8 Mio
 *   POST   /conversations/:sessionId/status                 S+A  changement d'état sans réécrire l'historique
 *   GET    /conversations/:sessionId/inbox                  S+A  éléments non consommés (?after=)
 *   POST   /conversations/:sessionId/inbox                  S+A  dépôt durable idempotent (05 §6)
 *   GET    /conversations/:sessionId/tools                  S+A  manifeste des outils
 *   POST   /conversations/:sessionId/tools/:name/execute    S+A  outil server (04 §5)
 *   POST   /conversations/:sessionId/push                   S+A  notification push sans contenu, ≤ 1/30 s
 *
 * Règle de montage (socle) : jamais de `router.use()` qui répond — les quatre routeurs du canal sont
 * montés sur le même préfixe (cf. aiRuntimeMounts.test.ts).
 */
const router = Router({ mergeParams: true });

export default router;

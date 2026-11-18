import { Router } from 'express';

/**
 * Canal interne `/api/runtime/v1` — Délégations et clés de signature des utilisateurs, vues du runtime.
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
 *   GET    /delegations                                     S    délégations actives de l'org pour ce runtime
 *   GET    /delegations/:delegationId/entries               S    entrées paginées (?after=&limit=≤500)
 *   POST   /delegations/:delegationId/status                S    { status: ok | unusable } (03 §12)
 *   POST   /delegations/:delegationId/entries               S+A  le runtime ajoute l'entrée d'une clé qu'il a créée (03 §10)
 *   GET    /users/:userId/sign-key                          S    { publicSignKey, transitions } d'un utilisateur ayant délégué à ce runtime
 *
 * Règle de montage (socle) : jamais de `router.use()` qui répond — les quatre routeurs du canal sont
 * montés sur le même préfixe (cf. aiRuntimeMounts.test.ts).
 */
const router = Router({ mergeParams: true });

export default router;

import { Router } from 'express';

/**
 * Canal interne `/api/runtime/v1` — Données E2EE de l'org dans le périmètre de la délégation (04 §4.3). Jamais de DM, de support ni d'autre org.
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
 *   GET    /e2ee/threads/:threadId/messages                 S+A  messages chiffrés d'un salon (?before=&limit=)
 *   GET    /e2ee/search-index/workspace/:workspaceId        S+A  index chiffrés, sans threadKeys
 *   GET    /e2ee/members/keys                               S+A  clés publiques des membres de l'org
 *   POST   /e2ee/threads                                    S+A  créer un salon, creatorId = rt1:<delegationId> posé par l'API
 *   POST   /e2ee/cdn/uploads                                S+A  ouvrir un envoi CDN pour l'utilisateur
 *
 * Règle de montage (socle) : jamais de `router.use()` qui répond — les quatre routeurs du canal sont
 * montés sur le même préfixe (cf. aiRuntimeMounts.test.ts).
 */
const router = Router({ mergeParams: true });

export default router;

import { Router } from 'express';

/**
 * Canal interne `/api/runtime/v1` — Routes du runtime sans utilisateur (enregistrement, politique, métriques) et ticket LLM.
 * Spécification : synco_ai_runtime/docs/plan/04-canal-interne.md §4 (liste FERMÉE : toute route absente
 * de 04 §4 n'existe pas ; en ajouter une = modifier d'abord la spec).
 *
 * Monté par routes/runtimeInternal/index.ts DERRIÈRE `runtimeChannelGuards` (signature Ed25519 du
 * runtime, jamais Keycloak) : `getRuntimeContext(req)` est toujours disponible. Les routes S+A ajoutent
 * `requireSessionAuthorization` AU NIVEAU DE LA ROUTE, puis lisent `getSessionAuthorization(req)`
 * (import depuis '@/services/aiRuntime/runtimeAuth.js'). Le corps est `getRuntimeContext(req).body`
 * (unknown, à valider) : `req.body` n'est pas rempli sur ce canal.
 *
 * PROPRIÉTÉ : L02. Socle : routeur vide.
 *
 * Routes à implémenter (Auth : S = signature seule, S+A = signature + autorisation de session) :
 *
 *   POST   /register                                        S    appairage terminé ? { orgId, certificate } sinon 404 rt_unknown (01 §7)
 *   POST   /unpair                                          S    désappairage par l'opérateur (01 §9)
 *   GET    /stream                                          S    flux de notifications : mise à niveau WebSocket gérée par services/aiRuntime/runtimeStream.ts (attachRuntimeStream) ; ici seulement la réponse à un GET sans Upgrade
 *   GET    /llm-policy                                      S    politique IA de l'org, AUCUN secret (D1 : pas de route llm-credentials)
 *   POST   /metrics                                         S    état sans contenu, ≤ 1/min
 *   POST   /tickets/llm                                     S+A  ticket sgt1 pour l'utilisateur de l'autorisation, rt renseigné (02 §4)
 *
 * Règle de montage (socle) : jamais de `router.use()` qui répond — les quatre routeurs du canal sont
 * montés sur le même préfixe (cf. aiRuntimeMounts.test.ts).
 */
const router = Router({ mergeParams: true });

export default router;

import { Router, type RequestHandler } from 'express';
import { runtimeChannelGuards, sendRuntimeError } from '@/services/aiRuntime/runtimeAuth.js';
import runtimeRouter from './runtime.js';
import delegationsRouter from './delegations.js';
import conversationsRouter from './conversations.js';
import e2eeRouter from './e2ee.js';
import memoryRouter from './memory.js';
import modelGrantsRouter from './modelGrants.js';

/**
 * Canal interne runtime → API, monté sur `/api/runtime/v1` (04-canal-interne.md §1).
 *
 * FICHIER GELÉ (socle L02/L03). Ordre :
 *   1. `runtimeChannelGuards` (L02, runtimeAuth.ts) pour TOUTE requête, y compris une route
 *      inconnue : sans signature valide on n'apprend même pas qu'une route existe ;
 *   2. les routeurs des lots (chemins disjoints, aucun `router.use()` qui répond) ;
 *   3. 404 `not_found` en JSON : la requête ne retombe jamais sur les routes Keycloak de `/api`.
 * Aucun analyseur de corps n'est monté ici : requireRuntimeSignature lit les octets signés.
 */

export interface RuntimeInternalRouters {
    /** L02 : register, unpair, stream, llm-policy, metrics, tickets/llm. */
    runtime: Router;
    /** L03 : delegations, users/:userId/sign-key. */
    delegations: Router;
    /** L03 : conversations, bail, historique, boîte, outils, push. */
    conversations: Router;
    /** L03 : e2ee/* (données de l'org dans le périmètre de la délégation). */
    e2ee: Router;
    /** L17-mem-api : GET /conversations/:sessionId/memory (lecture seule, 07 §12). Optionnel : les sondes de test ne le fournissent pas. */
    memory?: Router;
    /** L17-model+byok : conversations/:sessionId/model-grants (lecture seule, 15 §6.6) ; optionnel. */
    modelGrants?: Router;
}

const defaultRouters: RuntimeInternalRouters = {
    runtime: runtimeRouter,
    delegations: delegationsRouter,
    conversations: conversationsRouter,
    e2ee: e2eeRouter,
    memory: memoryRouter,
    modelGrants: modelGrantsRouter,
};

/** Paramètres injectables pour les tests de montage uniquement ; index.ts utilise les valeurs par défaut. */
export function createRuntimeInternalRouter(
    routers: RuntimeInternalRouters = defaultRouters,
    guards: RequestHandler[] = runtimeChannelGuards,
): Router {
    const router = Router();
    router.use(guards);
    router.use(routers.runtime);
    router.use(routers.delegations);
    router.use(routers.conversations);
    router.use(routers.e2ee);
    if (routers.memory) router.use(routers.memory);
    if (routers.modelGrants) router.use(routers.modelGrants);
    router.use((_req, res) => {
        sendRuntimeError(res, 'not_found');
    });
    return router;
}

export default createRuntimeInternalRouter();

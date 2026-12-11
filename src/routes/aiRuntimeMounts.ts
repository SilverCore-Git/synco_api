import type { Express, Router } from 'express';
import { RUNTIME_CHANNEL_PREFIX } from '@/services/aiRuntime/runtimeAuthContract.js';
import runtimeInternalRouter from './runtimeInternal/index.js';
import aiRuntimeTicketsRouter, { aiTicketKeysRouter } from './aiRuntimeTickets.js';
import aiRuntimeAdminRouter from './aiRuntimeAdmin.js';
import aiRuntimeDelegationsRouter from './aiRuntimeDelegations.js';
import aiRuntimeSessionsRouter from './aiRuntimeSessions.js';
import aiFeaturePoliciesRouter from './aiFeaturePolicies.js';
import aiRuntimePlansSummaryRouter from './aiRuntimePlansSummary.js';
import aiMemoryRouter from './aiMemory.js';
import aiPersonalProvidersRouter from './aiPersonalProviders.js';
import aiModelGrantsRouter from './aiModelGrants.js';

/**
 * Montage des routes de la refonte Synco AI (runtime auto-hébergé) dans index.ts.
 *
 * FICHIER GELÉ (socle L02/L03). index.ts appelle les deux fonctions à des endroits précis, vérifiés
 * par aiRuntimeMounts.test.ts :
 *
 * - `mountAiRuntimeBeforeAuth(app)` — AVANT tout analyseur de corps (urlencoded, json) et AVANT
 *   `app.use('/api', authMiddleware)` :
 *     /api/runtime/v1      canal interne (signature Ed25519 du runtime, jamais Keycloak) ;
 *     /api/ai/ticket-keys  clés publiques des tickets IA (publique).
 *   Le limiteur global `/api` (300 / 15 min par IP) ignore `/runtime/v1/` : le canal a ses propres
 *   limiteurs (runtimeChannelGuards, L02).
 *
 * - `mountAiRuntimeUserRoutes(app)` — juste APRÈS `app.use('/api/orgs/:orgId/ai', aiChatRouter)`.
 *   Les routeurs existants (aiSessions, aiSessionKey, aiChat) passent donc en premier : aucun
 *   nouveau routeur ne peut masquer une route existante, et les gardes d'appartenance existantes
 *   (checkOrgMember d'aiSessions pour /sessions/…, garde de membre d'aiChat pour tout /ai) s'appliquent
 *   aussi aux nouvelles routes. Ordre entre nouveaux routeurs : le préfixe le plus long d'abord.
 */

export interface AiRuntimeBeforeAuthRouters {
    channel: Router;
    ticketKeys: Router;
}

export interface AiRuntimeUserRouters {
    /** L03 — /api/orgs/:orgId/ai/sessions/:sessionId/{key,switch-to-runtime,switch-to-local,inbox} */
    sessions: Router;
    /** L03 — /api/orgs/:orgId/ai/runtime/delegations/… */
    delegations: Router;
    /** L02 — /api/orgs/:orgId/ai/runtime (GET, POST, DELETE) */
    admin: Router;
    /** L03h — /api/orgs/:orgId/ai/feature-policies/… (politiques d'org des fonctionnalités IA, 12 §12.3) */
    policies: Router;
    /** L13b — /api/orgs/:orgId/ai/plans/summary (optionnel : les sondes de test ne le fournissent pas) */
    plans?: Router;
    /** L17-mem-api — /api/orgs/:orgId/ai/memory/… (mémoire durable de l'agent, 07 §12 ; optionnel comme `plans`) */
    memory?: Router;
    /** L17-model+byok — /api/orgs/:orgId/ai/personal-providers/… (15 §12, 07 §13) ; optionnel comme `plans` */
    personalProviders?: Router;
    /** L17-model+byok — /api/orgs/:orgId/ai/{sessions/:sessionId/model-grants,model-grants} (15 §6.6, 07 §14) ; optionnel */
    modelGrants?: Router;
    /** L02 — /api/orgs/:orgId/ai/{gateway-ticket,sessions/:sessionId/runtime-ticket} */
    tickets: Router;
}

const defaultBeforeAuth: AiRuntimeBeforeAuthRouters = {
    channel: runtimeInternalRouter,
    ticketKeys: aiTicketKeysRouter,
};

const defaultUser: AiRuntimeUserRouters = {
    sessions: aiRuntimeSessionsRouter,
    delegations: aiRuntimeDelegationsRouter,
    admin: aiRuntimeAdminRouter,
    policies: aiFeaturePoliciesRouter,
    plans: aiRuntimePlansSummaryRouter,
    memory: aiMemoryRouter,
    personalProviders: aiPersonalProvidersRouter,
    modelGrants: aiModelGrantsRouter,
    tickets: aiRuntimeTicketsRouter,
};

/** Chemins (relatifs à `/api`) que le limiteur global ne compte pas. */
export function isAiRuntimeChannelApiPath(pathUnderApi: string): boolean {
    return pathUnderApi.startsWith('/runtime/v1/') || pathUnderApi === '/runtime/v1';
}

export function mountAiRuntimeBeforeAuth(app: Express, routers: AiRuntimeBeforeAuthRouters = defaultBeforeAuth): void {
    app.use(RUNTIME_CHANNEL_PREFIX, routers.channel);
    app.use('/api/ai/ticket-keys', routers.ticketKeys);
}

export function mountAiRuntimeUserRoutes(app: Express, routers: AiRuntimeUserRouters = defaultUser): void {
    app.use('/api/orgs/:orgId/ai/sessions/:sessionId', routers.sessions);
    app.use('/api/orgs/:orgId/ai/runtime/delegations', routers.delegations);
    app.use('/api/orgs/:orgId/ai/runtime', routers.admin);
    app.use('/api/orgs/:orgId/ai/feature-policies', routers.policies);
    if (routers.plans) app.use('/api/orgs/:orgId/ai/plans', routers.plans);
    if (routers.memory) app.use('/api/orgs/:orgId/ai/memory', routers.memory);
    if (routers.personalProviders) app.use('/api/orgs/:orgId/ai/personal-providers', routers.personalProviders);
    if (routers.modelGrants) app.use('/api/orgs/:orgId/ai', routers.modelGrants);
    app.use('/api/orgs/:orgId/ai', routers.tickets);
}

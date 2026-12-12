import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { orgWebRoute, webAllowedFor } from '@/services/aiRuntime/webAccessService.js';

/**
 * Outils web offerts HORS runtime à ce membre (chemin de l'API) : `web_search`, et `web_fetch` si la lecture de
 * pages est active. Vide si l'org a un runtime actif (la recherche passe alors par lui seul), si l'API n'a pas de
 * service, ou si `web_access` n'est pas autorisé ET activé pour le membre. Les routes `/ai/web/*` refont ces
 * contrôles à chaque appel : ce filtre ne fait que ne pas montrer au modèle un outil qui serait refusé.
 */
export async function apiWebToolsFor(orgId: string, userId: string, deps: ConversationDeps = defaultConversationDeps): Promise<string[]> {
    const ctx = await makeCtx(deps);
    const route = await orgWebRoute(ctx, orgId);
    if (route?.via !== 'api') return [];
    if (!(await webAllowedFor(ctx, orgId, userId))) return [];
    return route.fetchEnabled ? ['web_search', 'web_fetch'] : ['web_search'];
}

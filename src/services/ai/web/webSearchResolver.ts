import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { apiWebSearchService, type WebSearchService } from './webSearchConfig.js';
import { normalizeOrgWebSearch, orgWebSearchService, parseWebSearchKeys } from './orgWebSearch.js';

/**
 * Point UNIQUE qui choisit le service de recherche web d'une org sans runtime (routes `/ai/web/*`, manifeste,
 * `GET feature-policies/me`). Ordre :
 *
 *   1. runtime actif de l'org → le runtime seul (décidé en amont par `orgWebRoute`) ;
 *   2. service déclaré par l'org dans ses paramètres Synco AI (`aiConfig.webSearch`, clé dans `webSearchKeys`) ;
 *   3. sinon → le service par défaut de Synco, lu dans l'environnement (`WEB_SEARCH_PROVIDER`), s'il existe.
 *
 * Une org qui a déclaré SON service n'est jamais renvoyée en silence vers celui de Synco : si sa clé manque (état
 * incohérent, la mise à jour l'interdit), aucun service (`503 web_unavailable`) plutôt qu'un autre destinataire pour
 * ses requêtes. `web_fetch` ne dépend pas du service : son interrupteur (`WEB_FETCH_ENABLED`) reste celui de l'API.
 */
export async function webSearchServiceFor(ctx: ServiceCtx, orgId: string): Promise<WebSearchService | null> {
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { activeModules: true, webSearchKeys: true } });
    const entry = normalizeOrgWebSearch((org?.activeModules as { aiConfig?: { webSearch?: unknown } } | null)?.aiConfig?.webSearch);
    if (!entry) return apiWebSearchService();
    return orgWebSearchService(entry, parseWebSearchKeys(org?.webSearchKeys), fetchEnabled());
}

/** `WEB_FETCH_ENABLED=false` retire `web_fetch` seul (défaut : activé), quel que soit le service de recherche. */
const fetchEnabled = (): boolean => process.env.WEB_FETCH_ENABLED?.trim().toLowerCase() !== 'false';

import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { webFetchEnabled, type WebSearchService } from './webSearchConfig.js';
import { normalizeOrgWebSearch, orgWebSearchService, parseWebSearchKeys } from './orgWebSearch.js';

/**
 * Point UNIQUE qui choisit le service de recherche web d'une org sans runtime (routes `/ai/web/*`, manifeste,
 * `GET feature-policies/me`). Ordre :
 *
 *   1. runtime actif de l'org → le runtime seul (décidé en amont par `orgWebRoute`) ;
 *   2. service relié par l'org dans ses paramètres Synco AI (`aiConfig.webSearch`, clé dans `webSearchKeys`) ;
 *   3. sinon → aucun service : pas de recherche web (il n'y a plus de service par défaut de Synco).
 *
 * Service relié mais clé absente (état incohérent, la mise à jour l'interdit) : aucun service non plus.
 */
export async function webSearchServiceFor(ctx: ServiceCtx, orgId: string): Promise<WebSearchService | null> {
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { activeModules: true, webSearchKeys: true } });
    const entry = normalizeOrgWebSearch((org?.activeModules as { aiConfig?: { webSearch?: unknown } } | null)?.aiConfig?.webSearch);
    return orgWebSearchService(entry, parseWebSearchKeys(org?.webSearchKeys), webFetchEnabled());
}

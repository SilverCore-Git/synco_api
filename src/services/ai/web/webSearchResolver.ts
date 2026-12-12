import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { apiWebSearchService, type WebSearchService } from './webSearchConfig.js';

/**
 * Point UNIQUE qui choisit le service de recherche web d'une org sans runtime (routes `/ai/web/*`, manifeste,
 * `GET feature-policies/me`). Aujourd'hui : le service par défaut de Synco, lu dans l'environnement
 * (`WEB_SEARCH_PROVIDER` = `linkup`, `brave`, `staan`, `mojeek` ou `searxng`).
 *
 * Évolution prévue (non livrée) : comme pour les fournisseurs IA, une org pourra déclarer SON service dans ses
 * paramètres Synco AI (choix parmi Linkup, Brave et les autres adaptateurs de `searchProviders.ts`, avec sa propre
 * clé, chiffrée au repos comme les clés des fournisseurs IA). Ordre voulu alors :
 *
 *   1. runtime actif de l'org → le runtime seul (inchangé, `orgWebRoute`) ;
 *   2. service déclaré par l'org → celui-là, avec sa clé ;
 *   3. sinon → le service par défaut de Synco (ci-dessous), s'il existe.
 *
 * Seule cette fonction changera : les appelants reçoivent déjà le service résolu pour l'org.
 */
export async function webSearchServiceFor(_ctx: ServiceCtx, _orgId: string): Promise<WebSearchService | null> {
    return apiWebSearchService();
}

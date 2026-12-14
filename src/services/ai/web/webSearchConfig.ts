import type { WebProvider } from '@/services/aiRuntime/webAccessService.js';

/**
 * Service de recherche utilisé par l'API (recherche web sans runtime). Il n'y a plus de service par défaut de Synco
 * (anciennes variables `WEB_SEARCH_*`, retirées) : c'est toujours celui que l'org a relié dans ses paramètres Synco AI,
 * avec sa clé (`orgWebSearch.ts`). Sans service relié et sans runtime, pas de recherche web.
 */
export interface WebSearchService {
    provider: WebProvider;
    /** URL de base, sans `/` final (fixe par service, jamais saisie par l'org). */
    baseUrl: string;
    key: string | null;
    /** `web_fetch` autorisé (`WEB_FETCH_ENABLED`, défaut : oui). */
    fetchEnabled: boolean;
}

/** Noms refusés d'office (suffixes compris), et tout nom sans point (lecture de pages, `webFetch.ts`). */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'lan', 'home.arpa', 'localdomain'];

export function privateName(host: string): boolean {
    const d = host.replace(/\.+$/, '').toLowerCase();
    return !d.includes('.') || PRIVATE_SUFFIXES.some((s) => d === s || d.endsWith(`.${s}`));
}

/** `WEB_FETCH_ENABLED=false` retire `web_fetch` seul (défaut : activé), quel que soit le service de recherche. */
export const webFetchEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
    env.WEB_FETCH_ENABLED?.trim().toLowerCase() !== 'false';

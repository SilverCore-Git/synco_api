import type { WebSearchService } from './webSearchConfig.js';

/**
 * Service de recherche web relié par une org dans ses paramètres Synco AI (sans runtime), comme les fournisseurs IA :
 * l'admin (ORG_AI) choisit un service et y met SA clé. C'est le seul chemin de recherche par l'API : sans service relié
 * (« Aucun »), pas de recherche web hors runtime.
 *
 * - Config lisible par les membres : `activeModules.aiConfig.webSearch = { provider, hasApiKey }` (jamais la clé).
 * - Clés : colonne chiffrée `Organization.webSearchKeys`, JSON `{ "<service>": "<clé>" }`. Une clé par service : repasser
 *   à un service déjà configuré n'oblige pas à ressaisir sa clé.
 * - URL de base FIXE par service, jamais saisie par l'org : aucune adresse choisie par un client n'est appelée par
 *   l'API (SSRF). SearXNG (URL propre à chaque instance) n'est donc pas proposé ici : une org qui héberge le sien passe
 *   par son runtime.
 */

export const ORG_WEB_PROVIDERS = ['linkup', 'brave', 'staan', 'mojeek'] as const;
export type OrgWebProvider = (typeof ORG_WEB_PROVIDERS)[number];

export const isOrgWebProvider = (v: unknown): v is OrgWebProvider =>
    typeof v === 'string' && (ORG_WEB_PROVIDERS as readonly string[]).includes(v);

/** URL de base de chaque service (mêmes chemins que `searchProviders.ts`). */
export const ORG_WEB_BASE_URLS: Record<OrgWebProvider, string> = {
    linkup: 'https://api.linkup.so',
    brave: 'https://api.search.brave.com',
    staan: 'https://api.staan.ai/v2',
    mojeek: 'https://api.mojeek.com',
};

export interface OrgWebSearchEntry {
    provider: OrgWebProvider;
}

export type WebSearchKeys = Partial<Record<OrgWebProvider, string>>;

const MAX_KEY = 4096;

/** Lecture tolérante de `aiConfig.webSearch` : service inconnu ou valeur illisible = aucun service de l'org. */
export function normalizeOrgWebSearch(raw: unknown): OrgWebSearchEntry | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const provider = (raw as { provider?: unknown }).provider;
    return isOrgWebProvider(provider) ? { provider } : undefined;
}

export function parseWebSearchKeys(json: string | null | undefined): WebSearchKeys {
    if (!json) return {};
    try {
        const parsed = JSON.parse(json);
        const keys: WebSearchKeys = {};
        for (const id of ORG_WEB_PROVIDERS) if (typeof parsed?.[id] === 'string' && parsed[id]) keys[id] = parsed[id];
        return keys;
    } catch {
        return {};
    }
}

/**
 * Clé entrante (`aiConfig.webSearch.apiKey`) : `undefined` = inchangée, `null` = suppression, sinon la clé nettoyée.
 * Une clé illisible (retour à la ligne, trop longue) lève une erreur plutôt que d'être tronquée en silence.
 */
export function incomingWebSearchKey(raw: unknown): string | null | undefined | Error {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const v = (raw as { apiKey?: unknown }).apiKey;
    if (v === null) return null;
    if (typeof v !== 'string') return undefined;
    const key = v.trim();
    if (!key) return undefined;
    if (key.length > MAX_KEY || /[\r\n]/.test(key)) return new Error('invalid');
    return key;
}

/** Service prêt à l'emploi ; `null` si l'org n'a pas déclaré de service ou si sa clé manque. */
export function orgWebSearchService(entry: OrgWebSearchEntry | undefined, keys: WebSearchKeys, fetchEnabled: boolean): WebSearchService | null {
    if (!entry) return null;
    const key = keys[entry.provider];
    if (!key) return null;
    return { provider: entry.provider, baseUrl: ORG_WEB_BASE_URLS[entry.provider], key, fetchEnabled };
}

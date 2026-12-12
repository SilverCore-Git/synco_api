import { URL } from 'url';
import type { WebProvider } from '@/services/aiRuntime/webAccessService.js';
import type { WebSearchService } from './webSearchConfig.js';

/**
 * Adaptateurs des services de recherche, portage de `provider_request` et `normalize_results` du superviseur
 * (synco_ai_runtime/crates/supervisor/src/sandbox/web_proxy.rs) : mêmes paramètres, même normalisation. Jamais la
 * ville ni l'IP de l'utilisateur : `lang` seulement.
 */

export type Freshness = 'day' | 'week' | 'month' | 'year';

export interface SearchBody {
    query: string;
    freshness?: Freshness;
    lang?: string;
    count?: number;
}

export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
    age?: string;
}

/** Résultats normalisés au plus (octets du JSON rendu). */
export const SEARCH_RESULTS_MAX_BYTES = 8 * 1024;

export interface ProviderRequest {
    /** URL complète ; pour Mojeek, la clé y figure : jamais journalisée. */
    url: string;
    headers: Record<string, string>;
}

/** Date civile AAAAMMJJ (UTC) de `days` jours avant `now`. */
export function yyyymmddDaysBefore(now: Date, days: number): string {
    const d = new Date(now.getTime() - days * 86_400_000);
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

const STAAN_MARKETS: Record<string, string> = { fr: 'fr-fr', en: 'en-us', de: 'de-de' };
const BRAVE_FRESHNESS: Record<Freshness, string> = { day: 'pd', week: 'pw', month: 'pm', year: 'py' };
const FRESHNESS_DAYS: Record<Freshness, number> = { day: 1, week: 7, month: 30, year: 365 };

export function providerRequest(s: WebSearchService, b: SearchBody, now: Date = new Date()): ProviderRequest {
    const path = s.provider === 'staan' ? '/search/web' : s.provider === 'brave' ? '/res/v1/web/search' : '/search';
    const u = new URL(`${s.baseUrl}${path}`);
    const q = u.searchParams;
    const count = String(b.count ?? 10);
    q.append('q', b.query);
    switch (s.provider) {
        case 'staan': {
            // Marchés admis : fr-fr, en-us, de-de ; sinon défaut du service. Pas de fraîcheur.
            const m = b.lang ? STAAN_MARKETS[b.lang] : undefined;
            if (m) q.append('market', m);
            break;
        }
        case 'mojeek':
            q.append('fmt', 'json');
            q.append('t', count);
            if (b.lang) q.append('lb', b.lang.toUpperCase());
            // Toujours une date AAAAMMJJ (jamais un mot-clé que le service pourrait ignorer).
            if (b.freshness) q.append('since', yyyymmddDaysBefore(now, FRESHNESS_DAYS[b.freshness]));
            if (s.key) q.append('api_key', s.key);
            break;
        case 'searxng':
            q.append('format', 'json');
            if (b.lang) q.append('language', b.lang);
            if (b.freshness) q.append('time_range', b.freshness);
            break;
        case 'brave':
            q.append('count', count);
            if (b.lang) q.append('search_lang', b.lang);
            if (b.freshness) q.append('freshness', BRAVE_FRESHNESS[b.freshness]);
            break;
    }
    const headers: Record<string, string> = { accept: 'application/json', 'accept-encoding': 'identity' };
    if (s.key && s.provider === 'staan') headers.authorization = `Bearer ${s.key}`;
    if (s.key && s.provider === 'brave') headers['x-subscription-token'] = s.key;
    return { url: u.toString(), headers };
}

const at = (v: unknown, path: string[]): unknown => {
    let cur = v;
    for (const k of path) {
        if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
        cur = (cur as Record<string, unknown>)[k];
    }
    return cur;
};

// eslint-disable-next-line no-control-regex -- retrait voulu des caractères de contrôle
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/** Texte d'un champ : contrôles retirés, `max` caractères (points de code), espaces de bord retirés. */
function textOf(v: unknown, max: number): string {
    if (typeof v !== 'string') return '';
    return [...v.replace(CONTROL, '')].slice(0, max).join('').trim();
}

const httpUrl = (s: string): boolean => {
    try {
        const u = new URL(s);
        return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
    } catch {
        return false;
    }
};

export class ProviderResponseError extends Error {}

/**
 * Réponse d'un service → `[{ title ≤ 200, url ≤ 2 000 (http/https), snippet ≤ 500, age? }]`, `count` au plus,
 * JSON ≤ 8 Kio (extraits raccourcis, puis résultats retirés depuis la fin).
 */
export function normalizeResults(provider: WebProvider, v: unknown, count: number): SearchResult[] {
    let list: unknown;
    let snippetKey: string;
    let ageKey: string | null = null;
    switch (provider) {
        case 'staan':
            list = at(v, ['web', 'results']);
            snippetKey = 'snippet';
            break;
        case 'mojeek': {
            const status = at(v, ['response', 'status']);
            if (typeof status === 'string' && status !== 'OK') throw new ProviderResponseError('web_provider');
            list = at(v, ['response', 'results']);
            snippetKey = 'desc';
            ageKey = 'date';
            break;
        }
        case 'searxng':
            list = at(v, ['results']);
            snippetKey = 'content';
            ageKey = 'publishedDate';
            break;
        case 'brave':
            list = at(v, ['web', 'results']);
            snippetKey = 'description';
            ageKey = 'age';
            break;
    }
    if (!Array.isArray(list)) {
        // Aucune liste : réponse vide admise seulement si c'est un objet (recherche sans résultat).
        if (v && typeof v === 'object' && !Array.isArray(v)) return [];
        throw new ProviderResponseError('web_provider');
    }
    const out: SearchResult[] = [];
    const max = Math.min(count, 10);
    for (const r of list) {
        if (out.length >= max) break;
        const rec = r && typeof r === 'object' ? (r as Record<string, unknown>) : {};
        const url = textOf(rec.url, 2001);
        if (url.length > 2000 || !httpUrl(url)) continue;
        const item: SearchResult = { title: textOf(rec.title, 200), url, snippet: textOf(rec[snippetKey], 500) };
        const age = ageKey ? textOf(rec[ageKey], 40) : '';
        if (age) item.age = age;
        out.push(item);
    }
    const size = () => Buffer.byteLength(JSON.stringify({ results: out }));
    let cap = 500;
    while (size() > SEARCH_RESULTS_MAX_BYTES && cap > 100) {
        cap -= 100;
        for (const item of out) item.snippet = [...item.snippet].slice(0, cap).join('');
    }
    while (size() > SEARCH_RESULTS_MAX_BYTES && out.length) out.pop();
    return out;
}

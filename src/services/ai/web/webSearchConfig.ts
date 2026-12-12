import { URL } from 'url';
import net from 'net';
import { isPrivateIp } from '@/utils/ssrfGuard.js';
import { isWebProvider, type WebProvider } from '@/services/aiRuntime/webAccessService.js';

/**
 * Service de recherche de l'API (recherche web sans runtime). Mêmes règles que la section `[web]` du runtime
 * (synco_ai_runtime/docs/plan/10 §4.2), lues dans l'environnement de l'API :
 *
 * | Variable | Règle |
 * |---|---|
 * | `WEB_SEARCH_PROVIDER` | `linkup`, `brave`, `staan`, `mojeek`, `searxng` ; absent : pas de recherche par l'API |
 * | `WEB_SEARCH_BASE_URL` | `https`, port 443, nom public, sans identifiants, requête ni fragment |
 * | `WEB_SEARCH_API_KEY` | obligatoire sauf `searxng` ; jamais journalisée ni rendue |
 * | `WEB_SEARCH_ALLOW_PRIVATE_HOST` | `true` : `searxng` seulement, instance sur un réseau privé (`http` admis) |
 * | `WEB_FETCH_ENABLED` | `false` retire `web_fetch` seul (défaut : `true`) |
 *
 * Configuration invalide : aucun service (fermé), avec un avertissement au démarrage, sans la clé.
 */
export interface WebSearchService {
    provider: WebProvider;
    /** URL de base, sans `/` final. */
    baseUrl: string;
    key: string | null;
    allowPrivate: boolean;
    fetchEnabled: boolean;
}

/** Noms refusés d'office (suffixes compris), et tout nom sans point. */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'lan', 'home.arpa', 'localdomain'];

export function privateName(host: string): boolean {
    const d = host.replace(/\.+$/, '').toLowerCase();
    return !d.includes('.') || PRIVATE_SUFFIXES.some((s) => d === s || d.endsWith(`.${s}`));
}

const needsKey = (p: WebProvider): boolean => p !== 'searxng';

/** URL de base admise pour ce service (10 §4.2). */
export function searchBaseAllowed(provider: WebProvider, raw: string, allowPrivate: boolean): boolean {
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        return false;
    }
    const clean = !u.username && !u.password && !u.search && !u.hash;
    if (provider === 'searxng' && allowPrivate) return clean && (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const publicHost = net.isIP(host) ? !isPrivateIp(host) : !!host && !privateName(host);
    return clean && publicHost && u.protocol === 'https:' && (u.port === '' || u.port === '443');
}

export type ConfigResult = { ok: true; service: WebSearchService | null } | { ok: false; error: string };

/** Lecture pure (testable) de l'environnement. */
export function readWebSearchConfig(env: Record<string, string | undefined>): ConfigResult {
    const provider = env.WEB_SEARCH_PROVIDER?.trim();
    if (!provider) return { ok: true, service: null };
    if (!isWebProvider(provider)) return { ok: false, error: `WEB_SEARCH_PROVIDER inconnu (${WEB_PROVIDERS_TEXT})` };
    const allowPrivate = env.WEB_SEARCH_ALLOW_PRIVATE_HOST?.trim().toLowerCase() === 'true';
    if (allowPrivate && provider !== 'searxng') return { ok: false, error: 'WEB_SEARCH_ALLOW_PRIVATE_HOST : réservé à searxng' };
    const baseUrl = (env.WEB_SEARCH_BASE_URL ?? '').trim().replace(/\/+$/, '');
    if (!searchBaseAllowed(provider, baseUrl, allowPrivate)) return { ok: false, error: 'WEB_SEARCH_BASE_URL refusée (https, port 443, nom public, sans identifiants ni requête)' };
    const key = env.WEB_SEARCH_API_KEY?.trim() || null;
    if (needsKey(provider) && !key) return { ok: false, error: `WEB_SEARCH_API_KEY obligatoire pour ${provider}` };
    if (key && /[\r\n]/.test(key)) return { ok: false, error: 'WEB_SEARCH_API_KEY invalide' };
    const fetchEnabled = env.WEB_FETCH_ENABLED?.trim().toLowerCase() !== 'false';
    return { ok: true, service: { provider, baseUrl, key, allowPrivate, fetchEnabled } };
}

const WEB_PROVIDERS_TEXT = 'linkup, brave, staan, mojeek, searxng';

let cached: WebSearchService | null | undefined;

/** Service de l'API (lu une fois) ; `null` si absent ou invalide. */
export function apiWebSearchService(): WebSearchService | null {
    if (cached !== undefined) return cached;
    const r = readWebSearchConfig(process.env);
    if (!r.ok) {
        console.warn(`[web] recherche par l'API désactivée : ${r.error}`);
        cached = null;
    } else {
        cached = r.service;
    }
    return cached;
}

/** Tests seulement. */
export function setApiWebSearchServiceForTests(s: WebSearchService | null | undefined): void {
    cached = s;
}

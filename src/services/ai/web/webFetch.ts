import https from 'https';
import http from 'http';
import net from 'net';
import { URL } from 'url';
import { resolveAndPinHost } from '@/utils/ssrfGuard.js';
import { privateName } from './webSearchConfig.js';

/**
 * `web_fetch` par l'API (recherche web sans runtime) : mêmes règles que `fetch` du proxy `web` du superviseur
 * (synco_ai_runtime/docs/plan/10 §4.2) :
 *
 * - `https` (443) ou `http` (80) seulement, sans identifiants, un nom (jamais une IP littérale), public, hors
 *   des hôtes de Synco ; chaque saut résolu puis **épinglé** (anti-rebinding), toute adresse privée refusée ;
 * - 5 redirections au plus, chacune recontrôlée, `https` → `http` refusé ;
 * - `GET` avec `User-Agent: SyncoAI-Fetch/1`, `Accept` texte, `Accept-Encoding: identity`, sans cookie ni
 *   `Authorization` / `Referer` / `Origin` ;
 * - types texte seulement, corps compressé refusé (rien n'est décompressé), 2 Mio au plus, 20 s en tout.
 *
 * Rend les octets bruts : la conversion HTML → texte se fait dans l'appareil, jamais sur l'API.
 */

export const MAX_FETCH_BYTES = 2 * 1024 * 1024;
export const MIN_FETCH_BYTES = 1024;
export const MAX_REDIRECTS = 5;
export const FETCH_TOTAL_TIMEOUT_MS = 20_000;
export const FETCH_CONNECT_TIMEOUT_MS = 10_000;
export const FETCH_USER_AGENT = 'SyncoAI-Fetch/1';
export const FETCH_ACCEPT = 'text/html, text/plain, text/markdown, application/json, application/xml';
export const ALLOWED_TYPES = ['text/html', 'text/plain', 'text/markdown', 'application/json', 'application/xml'];

export type FetchErrorCode =
    | 'web_url_refused'
    | 'web_redirect_limit'
    | 'web_too_large'
    | 'web_unsupported_type'
    | 'web_http_status'
    | 'web_timeout'
    | 'web_provider';

export const FETCH_ERROR_STATUS: Record<FetchErrorCode, number> = {
    web_url_refused: 403,
    web_redirect_limit: 403,
    web_too_large: 413,
    web_unsupported_type: 415,
    web_http_status: 502,
    web_timeout: 504,
    web_provider: 502,
};

export class WebFetchError extends Error {
    constructor(readonly code: FetchErrorCode, readonly status?: number) {
        super(code);
    }
}

export interface Fetched {
    finalUrl: string;
    contentType: string;
    body: Buffer;
}

/** Réponse d'un saut (sans suivre de redirection). */
export interface Hop {
    status: number;
    location?: string;
    contentType?: string;
    contentEncoding?: string;
    body: Buffer;
}

/** Résolution : adresses publiques seulement, sinon `null` (refus). Injectable pour les tests. */
export type Resolver = (host: string) => Promise<string | null>;
/** Un `GET` vers l'adresse épinglée, `max` octets au plus (au-delà : `web_too_large`). Injectable pour les tests. */
export type Transport = (url: URL, pinnedIp: string, max: number, timeoutMs: number) => Promise<Hop>;

/** Hôtes de Synco refusés (suffixes compris) : API, app, CDN, plus `WEB_SYNCO_HOSTS` (liste séparée par des virgules). */
export function syncoHosts(env: Record<string, string | undefined> = process.env): string[] {
    const out = new Set<string>();
    for (const k of ['API_PUBLIC_URL', 'FRONTEND_URL', 'APP_URL', 'CDN_URL', 'KEYCLOAK_URL']) {
        const v = env[k];
        if (!v) continue;
        try {
            out.add(new URL(v).hostname.toLowerCase());
        } catch {
            /* valeur illisible : ignorée */
        }
    }
    for (const h of (env.WEB_SYNCO_HOSTS ?? '').split(',')) {
        const clean = h.trim().toLowerCase();
        if (clean) out.add(clean);
    }
    return [...out].filter((h) => h && h !== 'localhost');
}

/** Hôte et port d'une URL admise, sinon `web_url_refused`. */
export function checkUrl(u: URL, synco: readonly string[]): { host: string; port: number } {
    const port = u.protocol === 'https:' && (u.port === '' || u.port === '443') ? 443 : u.protocol === 'http:' && (u.port === '' || u.port === '80') ? 80 : 0;
    if (!port || u.username || u.password) throw new WebFetchError('web_url_refused');
    const host = u.hostname.replace(/\.+$/, '').toLowerCase();
    if (!host || host.startsWith('[') || net.isIP(host) || privateName(host)) throw new WebFetchError('web_url_refused');
    if (synco.some((s) => host === s || host.endsWith(`.${s}`))) throw new WebFetchError('web_url_refused');
    return { host, port };
}

export const typeAllowed = (contentType: string): boolean => ALLOWED_TYPES.includes(contentType.split(';')[0]!.trim().toLowerCase());
export const encodingAllowed = (enc: string | undefined): boolean => !enc || !enc.trim() || enc.trim().toLowerCase() === 'identity';

export const defaultResolver: Resolver = async (host) => {
    const r = await resolveAndPinHost(host);
    return r.safe && r.resolvedIp ? r.resolvedIp : null;
};

export const defaultTransport: Transport = (url, pinnedIp, max, timeoutMs) =>
    new Promise<Hop>((resolve, reject) => {
        let settled = false;
        const done = (fn: () => void) => {
            if (settled) return;
            settled = true;
            clearTimeout(deadline);
            fn();
        };
        const client = url.protocol === 'https:' ? https : http;
        const req = client.request({
            // Connexion épinglée sur l'adresse contrôlée : une seconde résolution pourrait viser une adresse privée.
            hostname: pinnedIp,
            servername: url.protocol === 'https:' ? url.hostname : undefined,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            method: 'GET',
            headers: {
                host: url.host,
                'user-agent': FETCH_USER_AGENT,
                accept: FETCH_ACCEPT,
                'accept-encoding': 'identity',
            },
            timeout: FETCH_CONNECT_TIMEOUT_MS,
        }, (res) => {
            const status = res.statusCode ?? 0;
            const header = (name: string): string | undefined => {
                const v = res.headers[name];
                return Array.isArray(v) ? v[0] : v;
            };
            const base: Omit<Hop, 'body'> = { status, location: header('location'), contentType: header('content-type'), contentEncoding: header('content-encoding') };
            if (status >= 300 && status < 400) {
                res.resume();
                done(() => resolve({ ...base, body: Buffer.alloc(0) }));
                return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (c: Buffer) => {
                total += c.length;
                if (total > max) {
                    req.destroy();
                    done(() => reject(new WebFetchError('web_too_large')));
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => done(() => resolve({ ...base, body: Buffer.concat(chunks) })));
            res.on('error', () => done(() => reject(new WebFetchError('web_provider'))));
        });
        const deadline = setTimeout(() => {
            req.destroy();
            done(() => reject(new WebFetchError('web_timeout')));
        }, Math.max(1, timeoutMs));
        req.on('timeout', () => {
            req.destroy();
            done(() => reject(new WebFetchError('web_timeout')));
        });
        req.on('error', () => done(() => reject(new WebFetchError('web_provider'))));
        req.end();
    });

export interface FetchDeps {
    resolver?: Resolver;
    transport?: Transport;
    synco?: readonly string[];
    now?: () => number;
}

/** Lecture d'une URL : chaque saut contrôlé, adresse épinglée, 5 redirections au plus, 20 s en tout. */
export async function webFetch(raw: string, max: number = MAX_FETCH_BYTES, deps: FetchDeps = {}): Promise<Fetched> {
    const resolver = deps.resolver ?? defaultResolver;
    const transport = deps.transport ?? defaultTransport;
    const synco = deps.synco ?? syncoHosts();
    const now = deps.now ?? Date.now;
    const deadline = now() + FETCH_TOTAL_TIMEOUT_MS;
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new WebFetchError('web_url_refused');
    }
    for (let redirects = 0; ; ) {
        const { host } = checkUrl(url, synco);
        if (now() >= deadline) throw new WebFetchError('web_timeout');
        const ip = await resolver(host);
        if (!ip) throw new WebFetchError('web_url_refused');
        url.hash = '';
        const left = deadline - now();
        if (left <= 0) throw new WebFetchError('web_timeout');
        const hop = await transport(url, ip, max, left);
        if ([301, 302, 303, 307, 308].includes(hop.status)) {
            if (!hop.location) throw new WebFetchError('web_http_status', hop.status);
            if (redirects >= MAX_REDIRECTS) throw new WebFetchError('web_redirect_limit');
            redirects += 1;
            let next: URL;
            try {
                next = new URL(hop.location, url);
            } catch {
                throw new WebFetchError('web_url_refused');
            }
            // Rétrogradation https → http refusée (le site ne peut pas faire lire en clair).
            if (url.protocol === 'https:' && next.protocol !== 'https:') throw new WebFetchError('web_url_refused');
            url = next;
            continue;
        }
        if (hop.status < 200 || hop.status >= 300) throw new WebFetchError('web_http_status', hop.status);
        if (!encodingAllowed(hop.contentEncoding)) throw new WebFetchError('web_unsupported_type');
        const ct = hop.contentType ?? '';
        if (!typeAllowed(ct)) throw new WebFetchError('web_unsupported_type');
        if (hop.body.length > max) throw new WebFetchError('web_too_large');
        return { finalUrl: url.toString(), contentType: ct, body: hop.body };
    }
}

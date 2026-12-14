import { createHash } from 'crypto';
import type { WebSearchService } from './webSearchConfig.js';
import { readCapped, type HttpGet } from './webSearch.js';

/**
 * État du compte relié par l'org chez son service de recherche (paramètres Synco AI), lu avec SA clé. Chaque service
 * expose autre chose (documentations relues le 2026-12-14) :
 *
 * | Service | Source | Donnée |
 * |---|---|---|
 * | Linkup | `GET /v1/credits/balance` | crédits restants (dollars) |
 * | Brave | en-têtes `X-RateLimit-*` de chaque recherche (2e valeur = mois) | quota mensuel et restant ; aucun appel dédié |
 * | Staan | `GET /v1/usage` (clé créée dans la console Staan) | requêtes facturées du mois |
 * | Mojeek | rien | — |
 *
 * Brave n'a pas d'appel gratuit : on garde la dernière mesure vue sur une recherche (ou un test de clé) de l'org, en
 * mémoire, rattachée à l'empreinte de la clé (une nouvelle clé efface l'ancienne mesure). Jamais la clé elle-même.
 */

export type AccountInfo =
    | { kind: 'credits'; balance: number; currency: 'USD' }
    | { kind: 'monthly_quota'; limit: number; remaining: number; resetsAt: string; observedAt: string }
    | { kind: 'pay_as_you_go'; observedAt: string }
    | { kind: 'monthly_usage'; used: number; from: string; to: string };

export type AccountError = 'unsupported' | 'not_observed' | 'key_rejected' | 'scope_not_granted' | 'unreachable' | 'provider_error';

export interface AccountStatus {
    account: AccountInfo | null;
    error?: AccountError;
    checkedAt: string;
}

const ACCOUNT_TIMEOUT_MS = 8_000;
const ACCOUNT_RESPONSE_MAX = 64 * 1024;
/** Une lecture par org au plus toutes les 60 s ; « Actualiser » force, mais pas plus d'une fois toutes les 10 s. */
const CACHE_MS = 60_000;
const REFRESH_MIN_MS = 10_000;

const fingerprint = (key: string | null): string => createHash('sha256').update(key ?? '').digest('hex').slice(0, 16);

interface Observation {
    fp: string;
    info: AccountInfo;
}

const observations = new Map<string, Observation>();
const cache = new Map<string, { fp: string; at: number; status: AccountStatus }>();

/** Deuxième valeur (fenêtre du mois) d'un en-tête `X-RateLimit-*` de Brave (« 1, 15000 »). */
const second = (h: string | null): number | null => {
    const v = h?.split(',')[1]?.trim();
    const n = v !== undefined ? Number(v) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Mesure Brave tirée des en-têtes d'une réponse ; `null` si absents. Limite mensuelle 0 = pas de quota (à l'usage). */
export function braveQuotaFromHeaders(headers: Headers, now: Date): AccountInfo | null {
    const limit = second(headers.get('x-ratelimit-limit'));
    if (limit === null) return null;
    const observedAt = now.toISOString();
    if (limit === 0) return { kind: 'pay_as_you_go', observedAt };
    const remaining = second(headers.get('x-ratelimit-remaining')) ?? 0;
    const reset = second(headers.get('x-ratelimit-reset')) ?? 0;
    return { kind: 'monthly_quota', limit, remaining: Math.min(remaining, limit), resetsAt: new Date(now.getTime() + reset * 1000).toISOString(), observedAt };
}

/** À brancher sur chaque recherche de l'org (`webSearch(..., observe)`). */
export function observeSearchResponse(orgId: string, s: WebSearchService, headers: Headers, now: Date = new Date()): void {
    if (s.provider !== 'brave') return;
    const info = braveQuotaFromHeaders(headers, now);
    if (!info) return;
    const fp = fingerprint(s.key);
    if (observations.size > 10_000) observations.clear();
    observations.set(orgId, { fp, info });
    cache.delete(orgId);
}

const monthStart = (now: Date) => `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
const isoDay = (now: Date) => now.toISOString().slice(0, 10);

async function getJson(get: HttpGet, url: string, key: string): Promise<{ status: number; body: unknown }> {
    const signal = AbortSignal.timeout(ACCOUNT_TIMEOUT_MS);
    const res = await get(url, { method: 'GET', headers: { accept: 'application/json', 'accept-encoding': 'identity', authorization: `Bearer ${key}` }, signal, redirect: 'error' });
    let body: unknown = null;
    try {
        body = JSON.parse(new TextDecoder().decode(await readCapped(res, ACCOUNT_RESPONSE_MAX)));
    } catch {
        body = null;
    }
    return { status: res.status, body };
}

const refusal = (status: number): AccountError => (status === 401 || status === 403 ? 'key_rejected' : 'provider_error');

/** Lecture chez le service (sans cache). */
export async function readAccount(orgId: string, s: WebSearchService, now: Date, get: HttpGet = fetch as unknown as HttpGet): Promise<AccountStatus> {
    const checkedAt = now.toISOString();
    if (s.provider === 'brave') {
        const o = observations.get(orgId);
        return o && o.fp === fingerprint(s.key) ? { account: o.info, checkedAt } : { account: null, error: 'not_observed', checkedAt };
    }
    if (!s.key || (s.provider !== 'linkup' && s.provider !== 'staan')) return { account: null, error: 'unsupported', checkedAt };
    try {
        if (s.provider === 'linkup') {
            const r = await getJson(get, `${s.baseUrl}/v1/credits/balance`, s.key);
            if (r.status < 200 || r.status >= 300) return { account: null, error: refusal(r.status), checkedAt };
            const balance = (r.body as { balance?: unknown } | null)?.balance;
            if (typeof balance !== 'number' || !Number.isFinite(balance)) return { account: null, error: 'provider_error', checkedAt };
            return { account: { kind: 'credits', balance, currency: 'USD' }, checkedAt };
        }
        // Staan : l'usage est sous `/v1`, à côté de la recherche (`/v2`).
        const from = monthStart(now);
        const to = isoDay(now);
        const r = await getJson(get, `${new URL(s.baseUrl).origin}/v1/usage?from=${from}&to=${to}&granularity=monthly`, s.key);
        if (r.status === 403 && JSON.stringify(r.body ?? '').includes('SCOPE_NOT_GRANTED')) return { account: null, error: 'scope_not_granted', checkedAt };
        if (r.status < 200 || r.status >= 300) return { account: null, error: refusal(r.status), checkedAt };
        const used = (r.body as { total?: { total?: unknown } } | null)?.total?.total;
        if (typeof used !== 'number' || !Number.isFinite(used)) return { account: null, error: 'provider_error', checkedAt };
        return { account: { kind: 'monthly_usage', used, from, to }, checkedAt };
    } catch {
        return { account: null, error: 'unreachable', checkedAt };
    }
}

/** Lecture avec cache par org (60 s) ; `refresh` force une nouvelle lecture, au plus toutes les 10 s. */
export async function accountStatus(orgId: string, s: WebSearchService, refresh: boolean, now: Date = new Date(), get?: HttpGet): Promise<AccountStatus> {
    const fp = fingerprint(s.key);
    const hit = cache.get(orgId);
    const age = hit ? now.getTime() - hit.at : Infinity;
    if (hit && hit.fp === fp && age < (refresh ? REFRESH_MIN_MS : CACHE_MS)) return hit.status;
    const status = await readAccount(orgId, s, now, get);
    cache.set(orgId, { fp, at: now.getTime(), status });
    if (cache.size > 10_000) cache.clear();
    return status;
}

/** Tests seulement. */
export function resetWebSearchAccounts(): void {
    observations.clear();
    cache.clear();
}

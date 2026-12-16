import { normalizeResults, providerRequest, ProviderResponseError, type SearchBody, type SearchResult } from './searchProviders.js';
import type { WebSearchService } from './webSearchConfig.js';

/** Durée totale d'une recherche. */
export const SEARCH_TIMEOUT_MS = 10_000;
/** Réponse d'un service lue au plus. */
export const SEARCH_RESPONSE_MAX = 1024 * 1024;

export class WebSearchError extends Error {
    constructor(readonly code: 'web_provider' | 'web_timeout') {
        super(code);
    }
}

/** `fetch` injectable pour les tests (aucun appel réseau réel). */
export type HttpGet = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: 'error' }) => Promise<Response>;

export async function readCapped(res: Response, max: number): Promise<Uint8Array> {
    if (!res.body) return new Uint8Array();
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > max) {
            await reader.cancel().catch(() => undefined);
            throw new WebSearchError('web_provider');
        }
        parts.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
}

/**
 * Une recherche chez le service configuré ; jamais la clé ni la requête dans un journal. `observe` reçoit les en-têtes
 * de la réponse (quota restant de Brave, `webSearchAccount.ts`), même quand le service refuse la requête.
 */
export async function webSearch(
    s: WebSearchService,
    body: SearchBody,
    get: HttpGet = fetch as unknown as HttpGet,
    observe?: (status: number, headers: Headers) => void,
): Promise<SearchResult[]> {
    const req = providerRequest(s, body);
    const signal = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    let res: Response;
    try {
        // Hôte fixe choisi par l'administrateur : aucune redirection suivie.
        res = await get(req.url, { method: req.method, headers: req.headers, ...(req.body !== undefined && { body: req.body }), signal, redirect: 'error' });
    } catch (e) {
        throw new WebSearchError(signal.aborted || (e as Error)?.name === 'TimeoutError' ? 'web_timeout' : 'web_provider');
    }
    try {
        observe?.(res.status, res.headers);
    } catch {
        /* lecture du quota : jamais bloquante */
    }
    if (!res.ok) {
        console.warn(`[web] recherche refusée par le service (${s.provider}, ${res.status})`);
        throw new WebSearchError('web_provider');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder().decode(await readCapped(res, SEARCH_RESPONSE_MAX)));
    } catch (e) {
        if (e instanceof WebSearchError) throw e;
        throw new WebSearchError(signal.aborted ? 'web_timeout' : 'web_provider');
    }
    try {
        return normalizeResults(s.provider, parsed, body.count ?? 10);
    } catch (e) {
        if (e instanceof ProviderResponseError) throw new WebSearchError('web_provider');
        throw e;
    }
}

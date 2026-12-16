import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { memberNamesForGuard, orgWebRoute, webAllowedFor } from '@/services/aiRuntime/webAccessService.js';
import type { WebSearchService } from '@/services/ai/web/webSearchConfig.js';
import { webSearchServiceFor } from '@/services/ai/web/webSearchResolver.js';
import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { webSearch, WebSearchError } from '@/services/ai/web/webSearch.js';
import { FETCH_ERROR_STATUS, MAX_FETCH_BYTES, MIN_FETCH_BYTES, webFetch, WebFetchError, type FetchDeps } from '@/services/ai/web/webFetch.js';
import { webQuota as defaultQuota, type WebQuota } from '@/services/ai/web/webQuota.js';
import type { SearchResult } from '@/services/ai/web/searchProviders.js';
import { isOrgWebProvider, ORG_WEB_BASE_URLS, parseWebSearchKeys } from '@/services/ai/web/orgWebSearch.js';
import getPermission from '@/utils/getPermission.js';
import { accountStatus, observeSearchResponse } from '@/services/ai/web/webSearchAccount.js';

/**
 * Recherche web par l'API, sans runtime (monté sous `/api/orgs/:orgId/ai/web`, derrière le contrôle d'appartenance
 * de `aiChat.ts`). Seule barrière côté serveur des outils `web_search` / `web_fetch` hors runtime : l'appareil les
 * exécute (catégorie `client`) et fait la garde de fuite et la provenance AVANT d'appeler ces routes (10 §4.4).
 *
 *   POST /search { query, freshness?, lang?, count? } → { results: [{ title, url, snippet, age? }] }
 *   POST /fetch  { url, maxBytes? }                   → { finalUrl, contentType, body } (texte décodé, jamais du HTML servi)
 *   GET  /guard-names                                 → { names } : noms affichés des membres, pour la garde de l'appareil
 *                                                       (comme `GET …/web-guard/names` du runtime, 10 000 au plus)
 *   GET  /provider-status?refresh=1                    → état du compte relié (ORG_AI) : `{ provider, account, error?,
 *                                                       checkedAt, synco }` ; `synco` = quotas de Synco sur l'heure.
 *   POST /test-provider { provider, apiKey? }          → { ok: true, results } : « Tester la connexion » des paramètres
 *                                                       Synco AI (ORG_AI). Une vraie recherche d'un résultat, avec la clé
 *                                                       saisie ou, à défaut, celle déjà enregistrée pour ce service.
 *
 * Refus, dans cet ordre : module IA coupé (403), pas de chemin par l'API (`409 web_via_runtime` si l'org a un
 * runtime actif, sinon `503 web_unavailable`), `web_access` non autorisé ou non activé (`403 feature_not_allowed`),
 * corps invalide (`400 web_bad_request`), quota (`429 web_quota`). Journaux : codes seulement, jamais de requête,
 * d'URL ni de corps.
 */

const CONTROL = /\p{Cc}/u;

export const searchBodySchema = z.object({
    query: z.string().refine((q) => [...q].length >= 2 && [...q].length <= 200 && !CONTROL.test(q)),
    freshness: z.enum(['day', 'week', 'month', 'year']).optional(),
    lang: z.string().regex(/^[A-Za-z]{2}$/).transform((l) => l.toLowerCase()).optional(),
    count: z.number().int().min(1).max(10).optional(),
}).strict();

export const fetchBodySchema = z.object({
    url: z.string().min(1).max(2000),
    maxBytes: z.number().int().min(MIN_FETCH_BYTES).max(MAX_FETCH_BYTES).optional(),
}).strict();

export interface AiWebDeps {
    conversationDeps?: ConversationDeps;
    /** Module IA inclus et activé pour l'org (`checkAiModuleEnabled` de `aiChat.ts`). */
    checkAiModule: (orgId: string) => Promise<{ error: string; status: number } | null>;
    /** Service de l'org (`webSearchServiceFor` : défaut de Synco aujourd'hui, service de l'org demain). */
    service?: (ctx: ServiceCtx, orgId: string) => Promise<WebSearchService | null>;
    quota?: WebQuota;
    search?: typeof webSearch;
    /** État du compte chez le service (`webSearchAccount.ts`) ; injectable pour les tests. */
    account?: typeof accountStatus;
    /** Droit de configurer Synco AI (propriétaire ou ORG_AI), pour `POST /test-provider`. */
    canConfigureAi?: (userId: string, orgId: string) => Promise<boolean>;
    fetchDeps?: FetchDeps;
}

const sendError = (res: Response, status: number, error: string, extra: Record<string, unknown> = {}) => {
    res.status(status).json({ error, ...extra });
};

/** Jeu de caractères : en-tête, sinon `<meta charset>` au début d'un HTML, sinon UTF-8. */
export function decodeBody(body: Buffer, contentType: string): string {
    const fromHeader = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1];
    const fromMeta = /text\/html/i.test(contentType)
        ? /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(body.subarray(0, 2048).toString('latin1'))?.[1]
        : undefined;
    for (const label of [fromHeader, fromMeta, 'utf-8']) {
        if (!label) continue;
        try {
            // Étiquette lue sur la page : TextDecoder la refuse (RangeError) si elle est inconnue.
            return new TextDecoder(label.toLowerCase() as 'utf-8').decode(body);
        } catch {
            /* étiquette inconnue : suivante */
        }
    }
    return body.toString('utf-8');
}

export const testProviderSchema = z.object({
    provider: z.string().refine(isOrgWebProvider),
    apiKey: z.string().trim().min(1).max(4096).refine((k) => !/[\r\n]/.test(k)).optional(),
}).strict();

const defaultCanConfigureAi = async (userId: string, orgId: string): Promise<boolean> => {
    const perm = await getPermission(userId, { orgId });
    return !!perm && (perm.isOwner || perm.permissions['ORG_AI'] === true);
};

export function createAiWebRouter(deps: AiWebDeps): Router {
    const router = Router({ mergeParams: true });
    const service = deps.service ?? webSearchServiceFor;
    const quota = deps.quota ?? defaultQuota;
    const search = deps.search ?? webSearch;
    const convDeps = deps.conversationDeps ?? defaultConversationDeps;
    const canConfigureAi = deps.canConfigureAi ?? defaultCanConfigureAi;
    const account = deps.account ?? accountStatus;
    /** Mesure du quota chez le service (Brave) relevée sur chaque réponse de l'org. */
    const observer = (orgId: string, s: WebSearchService) => (_status: number, headers: Headers) => observeSearchResponse(orgId, s, headers);

    /** Contrôles communs ; rend le service, ou `null` après avoir répondu. */
    const admit = async (req: Request, res: Response, kind: 'search' | 'fetch' | 'names'): Promise<WebSearchService | null> => {
        const orgId = String(req.params.orgId);
        const userId = req.user!.sub;
        const moduleErr = await deps.checkAiModule(orgId);
        if (moduleErr) {
            sendError(res, moduleErr.status, moduleErr.error);
            return null;
        }
        const ctx = await makeCtx(convDeps);
        const s = await service(ctx, orgId);
        const route = await orgWebRoute(ctx, orgId, s);
        if (route?.via === 'runtime') {
            sendError(res, 409, 'web_via_runtime');
            return null;
        }
        if (route?.via !== 'api' || !s || (kind === 'fetch' && !s.fetchEnabled)) {
            sendError(res, 503, 'web_unavailable');
            return null;
        }
        if (!(await webAllowedFor(ctx, orgId, userId))) {
            sendError(res, 403, 'feature_not_allowed');
            return null;
        }
        return s;
    };

    const take = (req: Request, res: Response, kind: 'search' | 'fetch'): boolean => {
        if (quota.admit(kind, String(req.params.orgId), req.user!.sub)) return true;
        sendError(res, 429, 'web_quota');
        return false;
    };

    router.get('/guard-names', async (req: Request, res: Response) => {
        try {
            if (!(await admit(req, res, 'names'))) return;
            res.json({ names: await memberNamesForGuard(await makeCtx(convDeps), String(req.params.orgId)) });
        } catch {
            console.error('[web] GET /guard-names : erreur interne');
            sendError(res, 500, 'internal');
        }
    });

    router.post('/search', async (req: Request, res: Response) => {
        try {
            const s = await admit(req, res, 'search');
            if (!s) return;
            const body = searchBodySchema.safeParse(req.body);
            if (!body.success) return sendError(res, 400, 'web_bad_request');
            if (!take(req, res, 'search')) return;
            let results: SearchResult[];
            try {
                results = await search(s, body.data, undefined, observer(String(req.params.orgId), s));
            } catch (e) {
                if (e instanceof WebSearchError) return sendError(res, e.code === 'web_timeout' ? 504 : 502, e.code);
                throw e;
            }
            res.json({ results });
        } catch {
            console.error('[web] POST /search : erreur interne');
            sendError(res, 500, 'internal');
        }
    });

    router.post('/fetch', async (req: Request, res: Response) => {
        try {
            const s = await admit(req, res, 'fetch');
            if (!s) return;
            const body = fetchBodySchema.safeParse(req.body);
            if (!body.success) return sendError(res, 400, 'web_bad_request');
            if (!take(req, res, 'fetch')) return;
            try {
                const f = await webFetch(body.data.url, body.data.maxBytes ?? MAX_FETCH_BYTES, deps.fetchDeps);
                res.json({ finalUrl: f.finalUrl, contentType: f.contentType, body: decodeBody(f.body, f.contentType) });
            } catch (e) {
                if (e instanceof WebFetchError) {
                    return sendError(res, FETCH_ERROR_STATUS[e.code], e.code, e.status !== undefined ? { status: e.status } : {});
                }
                throw e;
            }
        } catch {
            console.error('[web] POST /fetch : erreur interne');
            sendError(res, 500, 'internal');
        }
    });

    router.get('/provider-status', async (req: Request, res: Response) => {
        try {
            const orgId = String(req.params.orgId);
            const moduleErr = await deps.checkAiModule(orgId);
            if (moduleErr) return sendError(res, moduleErr.status, moduleErr.error);
            if (!(await canConfigureAi(req.user!.sub, orgId))) return sendError(res, 403, 'forbidden');
            const u = quota.orgUsage(orgId);
            const synco = {
                searches: u.search, searchLimit: u.limits.searchPerOrg,
                fetches: u.fetch, fetchLimit: u.limits.fetchPerOrg,
                resetsAt: u.resetsAt === null ? null : new Date(u.resetsAt).toISOString(),
            };
            const s = await service(await makeCtx(convDeps), orgId);
            if (!s) return res.json({ provider: null, account: null, synco });
            const st = await account(orgId, s, req.query.refresh === '1');
            res.json({ provider: s.provider, account: st.account, ...(st.error && { error: st.error }), checkedAt: st.checkedAt, synco });
        } catch {
            console.error('[web] GET /provider-status : erreur interne');
            sendError(res, 500, 'internal');
        }
    });

    router.post('/test-provider', async (req: Request, res: Response) => {
        try {
            const orgId = String(req.params.orgId);
            const userId = req.user!.sub;
            const moduleErr = await deps.checkAiModule(orgId);
            if (moduleErr) return sendError(res, moduleErr.status, moduleErr.error);
            if (!(await canConfigureAi(userId, orgId))) return sendError(res, 403, 'forbidden');
            const body = testProviderSchema.safeParse(req.body);
            if (!body.success || !isOrgWebProvider(body.data.provider)) return sendError(res, 400, 'web_bad_request');
            const provider = body.data.provider;
            let key = body.data.apiKey ?? null;
            if (!key) {
                const ctx = await makeCtx(convDeps);
                const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { webSearchKeys: true } });
                key = parseWebSearchKeys(org?.webSearchKeys)[provider] ?? null;
            }
            if (!key) return sendError(res, 400, 'web_search_key_required');
            // Une vraie recherche est facturée par le service : comptée dans le quota de l'admin comme les autres.
            if (!take(req, res, 'search')) return;
            const s: WebSearchService = { provider, baseUrl: ORG_WEB_BASE_URLS[provider], key, fetchEnabled: false };
            try {
                const results = await search(s, { query: 'Synco', count: 1 }, undefined, observer(orgId, s));
                res.json({ ok: true, results: results.length });
            } catch (e) {
                if (e instanceof WebSearchError) return sendError(res, e.code === 'web_timeout' ? 504 : 502, e.code);
                throw e;
            }
        } catch {
            console.error('[web] POST /test-provider : erreur interne');
            sendError(res, 500, 'internal');
        }
    });

    return router;
}

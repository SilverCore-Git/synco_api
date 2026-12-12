import { Router, type Request, type Response } from 'express';
import { normalizeAiConfig } from '@/services/ai/orgAiConfig.js';
import { getRuntimeContext, getSessionAuthorization, requireSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuth.js';
import { readOrgRuntimePolicy } from '@/services/aiRuntime/runtimePolicy.js';
import { unpairAndNotify } from '@/services/aiRuntime/runtimeRegistry.js';
import { configuredGatewayUrl, defaultAiRuntimeRouteDeps, type AiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';
import type { RequestHandler } from 'express';
import { declareWebProvider, isWebProvider, type WebProvider } from '@/services/aiRuntime/webAccessService.js';

/**
 * Canal interne `/api/runtime/v1` — Routes du runtime sans utilisateur (enregistrement, politique, métriques) et ticket LLM.
 * Spécification : synco_ai_runtime/docs/plan/04-canal-interne.md §4 (liste FERMÉE : toute route absente
 * de 04 §4 n'existe pas ; en ajouter une = modifier d'abord la spec).
 *
 * Monté par routes/runtimeInternal/index.ts DERRIÈRE `runtimeChannelGuards` (signature Ed25519 du
 * runtime, jamais Keycloak) : `getRuntimeContext(req)` est toujours disponible. Le corps est
 * `getRuntimeContext(req).body` (unknown, à valider) : `req.body` n'est pas rempli sur ce canal.
 *
 * PROPRIÉTÉ : L02.
 *
 *   POST   /register     S    corps { url, software: { version } } → { orgId, certificate } ; met à jour
 *                             registeredAt, lastSeenAt, softwareVersion (404 rt_unknown avant appairage : garde)
 *   POST   /unpair       S    désappairage par l'opérateur (01 §9) → { ok: true }
 *   GET    /stream       S    sans en-tête Upgrade → 426 { error: "upgrade_required" } (la mise à niveau
 *                             est traitée par services/aiRuntime/runtimeStream.ts avant Express)
 *   GET    /llm-policy   S    politique IA de l'org, AUCUN secret (D1 : pas de route llm-credentials)
 *   POST   /metrics      S    { workers, queued, version? } sans contenu, ≤ 1 / min (429 rt_rate_limited)
 *   PUT    /web-provider S    { provider: staan | mojeek | searxng | brave | null } → 204 (L00i, 10 §4.2) ; 400 invalid_body
 *   POST   /tickets/llm  S+A  ticket sgt1 pour l'utilisateur de l'autorisation, rt renseigné (02 §4)
 *                             → { ticket, expiresAt (ms), url } ; 409 gateway_not_configured
 *
 * Règle de montage (socle) : jamais de `router.use()` qui répond — les quatre routeurs du canal sont
 * montés sur le même préfixe (cf. aiRuntimeMounts.test.ts).
 */

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/;

/** Service de recherche déclaré par un runtime (`PUT /web-provider`) ; injectable pour les tests. */
export type WebProviderSink = (runtimeId: string, provider: WebProvider | null) => void;

export function createRuntimeChannelRouter(
    deps: AiRuntimeRouteDeps = defaultAiRuntimeRouteDeps,
    sessionGuard: RequestHandler = requireSessionAuthorization,
    webProviders: WebProviderSink = declareWebProvider,
): Router {
    const router = Router({ mergeParams: true });

    router.post('/register', async (req: Request, res: Response): Promise<void> => {
        try {
            const { runtimeId, body } = getRuntimeContext(req);
            const software = isRecord(body) ? body.software : undefined;
            if (!isRecord(body) || typeof body.url !== 'string' || body.url.length > 255 || !isRecord(software)
                || typeof software.version !== 'string' || !VERSION.test(software.version)) {
                sendRuntimeError(res, 'invalid_body');
                return;
            }
            const runtime = await deps.store.findRuntime(runtimeId);
            if (!runtime || runtime.status !== 'active') {
                sendRuntimeError(res, runtime ? 'rt_revoked' : 'rt_unknown');
                return;
            }
            await deps.store.markRegistered(runtimeId, software.version);
            // Le runtime compare lui-même le certificat à ses clés et à son URL configurée (01 §7).
            res.json({ orgId: runtime.orgId, certificate: runtime.certificate });
        } catch (e) {
            console.error('[AI_RUNTIME] register impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/unpair', async (req: Request, res: Response): Promise<void> => {
        try {
            const { runtimeId, orgId } = getRuntimeContext(req);
            const result = await unpairAndNotify(deps, runtimeId, null, orgId);
            if (!result) {
                sendRuntimeError(res, 'rt_revoked');
                return;
            }
            res.json({ ok: true });
        } catch (e) {
            console.error('[AI_RUNTIME] unpair impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/stream', (_req: Request, res: Response): void => {
        res.status(426).setHeader('Upgrade', 'websocket');
        res.json({ error: 'upgrade_required' });
    });

    router.get('/llm-policy', async (req: Request, res: Response): Promise<void> => {
        try {
            const { orgId } = getRuntimeContext(req);
            const org = await deps.store.findOrgAiState(orgId);
            const cfg = normalizeAiConfig(org?.aiConfig);
            const policy = readOrgRuntimePolicy(org?.aiConfig);
            const providers = Object.entries(cfg.providers)
                .filter(([, e]) => e?.enabled)
                // Paliers (15 §6.3) : champs absents = non posés (le runtime lit light = strong = main). Jamais un fournisseur
                // personnel (PC143) : `cfg.providers` ne contient que ceux de l'org.
                .map(([id, e]) => ({
                    id,
                    ...(e?.modelId && { modelId: e.modelId }),
                    ...(e?.lightModelId && { lightModelId: e.lightModelId }),
                    ...(e?.strongModelId && { strongModelId: e.strongModelId }),
                    // Modèles ajoutés par l'admin (un runtime ancien ignore ce champ).
                    ...(e?.models?.length && { models: e.models }),
                    ...(id === 'gateway' && e?.gatewayUrl && { gatewayUrl: e.gatewayUrl }),
                }));
            // AUCUN secret (D1) : ni clé API, ni hasApiKey, ni liste des membres autorisés.
            res.json({
                v: 1,
                orgId,
                defaultProvider: cfg.defaultProvider,
                reasoningEffort: cfg.reasoningEffort,
                providers,
                runtime: { enabled: policy.enabled, maxDelegationDays: policy.maxDelegationDays, toolPolicy: policy.toolPolicy, limits: policy.limits },
            });
        } catch (e) {
            console.error('[AI_RUNTIME] llm-policy impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/metrics', (req: Request, res: Response): void => {
        const { runtimeId, body } = getRuntimeContext(req);
        const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000;
        if (!isRecord(body) || !count(body.workers) || !count(body.queued)
            || (body.version !== undefined && (typeof body.version !== 'string' || !VERSION.test(body.version)))) {
            sendRuntimeError(res, 'invalid_body');
            return;
        }
        const ok = deps.metrics.record(runtimeId, {
            version: typeof body.version === 'string' ? body.version : null, workers: body.workers as number, queued: body.queued as number,
        }, deps.nowSecs() * 1000);
        if (!ok) {
            sendRuntimeError(res, 'rt_rate_limited');
            return;
        }
        res.json({ ok: true });
    });

    router.put('/web-provider', (req: Request, res: Response): void => {
        const { runtimeId, body } = getRuntimeContext(req);
        const keys = isRecord(body) ? Object.keys(body) : [];
        const provider = isRecord(body) ? body.provider : undefined;
        if (keys.length !== 1 || keys[0] !== 'provider' || (provider !== null && !isWebProvider(provider))) {
            sendRuntimeError(res, 'invalid_body');
            return;
        }
        webProviders(runtimeId, provider);
        res.status(204).end();
    });

    router.post('/tickets/llm', sessionGuard, async (req: Request, res: Response): Promise<void> => {
        try {
            const auth = getSessionAuthorization(req);
            const org = await deps.store.findOrgAiState(auth.orgId);
            const gw = configuredGatewayUrl(org?.aiConfig);
            if (!gw) {
                res.status(409).json({ error: 'gateway_not_configured' });
                return;
            }
            const signed = deps.issueGatewayTicket({ sub: auth.userId, org: auth.orgId, gw, rt: auth.runtimeId });
            res.json({ ticket: signed.ticket, expiresAt: signed.expiresAt, url: gw });
        } catch (e) {
            console.error('[AI_RUNTIME] tickets/llm impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createRuntimeChannelRouter();

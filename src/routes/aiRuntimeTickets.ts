import { Router, type Request, type Response } from 'express';
import { isRuntimeAllowedForUser, readOrgRuntimePolicy } from '@/services/aiRuntime/runtimePolicy.js';
import { configuredGatewayUrl, defaultAiRuntimeRouteDeps, type AiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';
import { publishedTicketKeys } from '@/services/aiRuntime/runtimeTickets.js';
import { PersonalProviderError } from '@/services/ai/personalProviders.js';
import { normalizeSttConfig } from '@/services/ai/transcription/sttConfig.js';

const PERSONAL_ID = /^[A-Za-z0-9_:.@+-]{1,200}$/;

/**
 * Tickets Ed25519 de la refonte Synco AI (synco_ai_runtime/docs/plan/02-tickets.md), côté utilisateur.
 *
 * PROPRIÉTÉ : L02.
 *
 * Routeur par défaut — monté sur `/api/orgs/:orgId/ai` par aiRuntimeMounts.ts (après aiChatRouter),
 * sous authMiddleware, orgBanMiddleware et aiLimiter :
 *
 *   POST   /gateway-ticket                       [membre, module IA, fournisseur gateway activé]  → { ticket: "sgt1…", expiresAt (ms), url }
 *          corps facultatif { personalId } : passerelle personnelle du membre (15 §12.5), mêmes contrôles qu'à l'usage
 *          corps facultatif { purpose: 'transcription' } : passerelle de transcription de l'org (`aiConfig.transcription`)
 *          403 forbidden · 403 ai_disabled · 409 gateway_not_configured · codes de personal-providers pour { personalId }
 *   POST   /sessions/:sessionId/runtime-ticket   [propriétaire, régime runtime, autorisation active] → { ticket: "srt1…", expiresAt (ms), url }
 *          403 forbidden · 403 ai_disabled · 403 runtime_not_allowed · 404 session_not_found
 *          409 not_runtime · 409 runtime_unavailable · 409 authorization_inactive
 *   Toutes : 503 runtime_disabled si AI_TICKET_* absent.
 *
 * `aiTicketKeysRouter` — monté sur `/api/ai/ticket-keys`, PUBLIC (avant authMiddleware) :
 *
 *   GET    /   { v: 1, keys: { <kid>: <clé publique Ed25519 b64u> } } (02 §7) ; 503 runtime_disabled
 *
 * Gardes au niveau de chaque route, JAMAIS un `router.use()` qui répond (le routeur par défaut est
 * monté sur tout `/api/orgs/:orgId/ai`). Aucun ticket n'est journalisé.
 */

/** Passerelle de transcription de l'org (TRANSCRIPTION_PROVIDERS_FEATURE.md §3.3), activée ; sinon null. */
function configuredSttGatewayUrl(aiConfig: unknown): string | null {
    const entry = normalizeSttConfig((aiConfig as { transcription?: unknown } | null | undefined)?.transcription).providers.gateway;
    return entry?.enabled && entry.gatewayUrl ? entry.gatewayUrl : null;
}

export function createAiRuntimeTicketsRouter(deps: AiRuntimeRouteDeps = defaultAiRuntimeRouteDeps): Router {
    const router = Router({ mergeParams: true });

    /** Membre, module runtime configuré, module IA actif, org non bannie. */
    const memberContext = async (req: Request, res: Response) => {
        if (!deps.isEnabled()) {
            res.status(503).json({ error: 'runtime_disabled' });
            return null;
        }
        const userId = req.user?.sub;
        const orgId = String(req.params.orgId);
        const perm = userId ? await deps.store.getPermission(userId, orgId) : null;
        if (!userId || !perm) {
            res.status(403).json({ error: 'forbidden' });
            return null;
        }
        const org = await deps.store.findOrgAiState(orgId);
        if (!org || !org.aiEnabled || org.banned) {
            res.status(403).json({ error: 'ai_disabled' });
            return null;
        }
        return { userId, orgId, org };
    };

    router.post('/gateway-ticket', async (req: Request, res: Response): Promise<void> => {
        try {
            const ctx = await memberContext(req, res);
            if (!ctx) return;
            // Passerelle personnelle du membre (15 §12.5) : `{ personalId }`, `gw` = l'URL de SA ligne, contrôlée à chaque ticket.
            const personalId = typeof req.body?.personalId === 'string' ? req.body.personalId : null;
            if (personalId !== null && (!deps.personalGatewayUrl || !PERSONAL_ID.test(personalId))) {
                res.status(400).json({ error: 'invalid_body' });
                return;
            }
            const purpose = req.body?.purpose;
            if (purpose !== undefined && (purpose !== 'transcription' || personalId !== null)) {
                res.status(400).json({ error: 'invalid_body' });
                return;
            }
            let gw: string | null;
            try {
                gw = purpose === 'transcription'
                    ? configuredSttGatewayUrl(ctx.org.aiConfig)
                    : personalId !== null ? await deps.personalGatewayUrl!(ctx.orgId, ctx.userId, personalId) : configuredGatewayUrl(ctx.org.aiConfig);
            } catch (e) {
                if (e instanceof PersonalProviderError) {
                    res.status(e.status).json({ error: e.code });
                    return;
                }
                throw e;
            }
            if (!gw) {
                res.status(409).json({ error: 'gateway_not_configured' });
                return;
            }
            const signed = deps.issueGatewayTicket({ sub: ctx.userId, org: ctx.orgId, gw });
            res.setHeader('Cache-Control', 'no-store');
            res.json({ ticket: signed.ticket, expiresAt: signed.expiresAt, url: gw });
        } catch (e) {
            console.error('[AI_RUNTIME] émission sgt1 impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/sessions/:sessionId/runtime-ticket', async (req: Request, res: Response): Promise<void> => {
        try {
            const ctx = await memberContext(req, res);
            if (!ctx) return;
            const modeAllowed = deps.isRuntimeModeAllowed
                ? await deps.isRuntimeModeAllowed(ctx.orgId, ctx.userId, ctx.org.aiConfig)
                : isRuntimeAllowedForUser(readOrgRuntimePolicy(ctx.org.aiConfig), ctx.userId);
            if (!modeAllowed) {
                res.status(403).json({ error: 'runtime_not_allowed' });
                return;
            }
            const sessionId = String(req.params.sessionId);
            const session = await deps.store.findSession(sessionId);
            // Conversation d'un autre ou d'une autre org : même réponse qu'une conversation absente.
            if (!session || session.orgId !== ctx.orgId || session.userId !== ctx.userId) {
                res.status(404).json({ error: 'session_not_found' });
                return;
            }
            if (session.regime !== 'runtime' || !session.runtimeId) {
                res.status(409).json({ error: 'not_runtime' });
                return;
            }
            const runtime = await deps.store.findActiveRuntimeForOrg(ctx.orgId);
            if (!runtime || runtime.id !== session.runtimeId) {
                res.status(409).json({ error: 'runtime_unavailable' });
                return;
            }
            const nowMs = deps.nowSecs() * 1000;
            const auth = await deps.store.findActiveAuthorizationForSession(sessionId);
            const delegation = auth ? await deps.store.findDelegation(auth.delegationId) : null;
            if (!auth || auth.revokedAt || auth.expiresAt.getTime() <= nowMs || auth.userId !== ctx.userId || auth.orgId !== ctx.orgId
                || auth.runtimeId !== runtime.id || !delegation || delegation.status !== 'active' || delegation.expiresAt.getTime() <= nowMs
                || delegation.userId !== ctx.userId || delegation.runtimeId !== runtime.id) {
                res.status(409).json({ error: 'authorization_inactive' });
                return;
            }
            const signed = deps.issueRuntimeTicket({ sub: ctx.userId, org: ctx.orgId, rt: runtime.id, conv: sessionId });
            res.setHeader('Cache-Control', 'no-store');
            res.json({ ticket: signed.ticket, expiresAt: signed.expiresAt, url: runtime.url });
        } catch (e) {
            console.error('[AI_RUNTIME] émission srt1 impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export function createAiTicketKeysRouter(keys: () => ReturnType<typeof publishedTicketKeys> = publishedTicketKeys): Router {
    const router = Router();
    router.get('/', (_req: Request, res: Response): void => {
        const body = keys();
        if (!body) {
            res.status(503).json({ error: 'runtime_disabled' });
            return;
        }
        // Le runtime et la passerelle relisent toutes les 10 min ; la rotation publie ≥ 10 min d'avance.
        res.setHeader('Cache-Control', 'public, max-age=60');
        res.json(body);
    });
    return router;
}

export const aiTicketKeysRouter = createAiTicketKeysRouter();

export default createAiRuntimeTicketsRouter();

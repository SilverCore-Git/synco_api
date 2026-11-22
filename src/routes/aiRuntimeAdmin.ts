import { Router, type Request, type Response } from 'express';
import type { PermissionResult } from '@/utils/getPermission.js';
import { readOrgRuntimePolicy, isRuntimeAllowedForUser } from '@/services/aiRuntime/runtimePolicy.js';
import {
    announceRuntime,
    pairingInputFromCertificate,
    unpairAndNotify,
    validateRuntimeCertificate,
} from '@/services/aiRuntime/runtimeRegistry.js';
import { defaultAiRuntimeRouteDeps, type AiRuntimeRouteDeps } from '@/services/aiRuntime/runtimeRouteDeps.js';
import type { RuntimeRecord } from '@/services/aiRuntime/runtimeStore.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { resetRuntimeThreadEnvelope } from '@/services/aiRuntime/threadEnvelopeReset.js';

/**
 * Registre du runtime de l'org (côté utilisateur, Keycloak).
 *
 * Monté sur `/api/orgs/:orgId/ai/runtime` par aiRuntimeMounts.ts (après aiChatRouter), sous authMiddleware,
 * orgBanMiddleware et aiLimiter. Les gardes des routeurs IA existants montés avant (appartenance à
 * l'org) s'appliquent déjà ; chaque route revérifie quand même ses droits (gardes au niveau de la
 * route, jamais de `router.use()` qui répond : ce routeur partage ses préfixes avec d'autres routeurs IA).
 * Ne pas déclarer de route sous /delegations (aiRuntimeDelegations.ts, L03).
 *
 * PROPRIÉTÉ : L02.
 *
 *   GET    /   [membre]                  { runtime: RuntimeView | null, policy, allowedForMe }
 *   POST   /   [propriétaire ou ORG_AI]  corps { certificate } (01 §6.2, signé CÔTÉ CLIENT) → 201 (200 si recertification)
 *              400 cert_invalid · 403 forbidden · 403 ai_disabled · 409 runtime_exists · 409 runtime_already_paired
 *              409 runtime_id_conflict (runtimeId désappairé revenu avec une autre org ou d'autres clés)
 *   DELETE /   [propriétaire ou ORG_AI]  désappairage, transaction de 01 §9 → { ok, sessions } · 404 runtime_not_found
 *   Ces trois-là : 503 runtime_disabled si AI_TICKET_* absent.
 *   POST   /threads/:threadId/key-envelope/reset   [propriétaire, ORG_AI ou délégant créateur]
 *              réinitialise l'enveloppe rt1 d'un salon créé par le runtime (00 §6 Q21, L03d)
 *              → 200 { threadId, reset, envelopeResetAt } · 403 forbidden · 404 not_found · 409 envelope_not_set
 *
 * Rappel (piège de L02) : le rôle d'admin vient de l'API ; ce contrôle ne suffit pas. Le client
 * vérifie la signature avec la clé épinglée de l'admin, fait le défi de possession et épingle (L10).
 */

const isAdmin = (perm: PermissionResult | null): boolean => !!perm && (perm.isOwner || perm.permissions['ORG_AI'] === true);

export async function runtimeView(deps: AiRuntimeRouteDeps, runtime: RuntimeRecord) {
    const signer = runtime.certificate && typeof runtime.certificate === 'object' && !Array.isArray(runtime.certificate)
        ? (runtime.certificate as Record<string, unknown>).adminId
        : undefined;
    const signerPerm = typeof signer === 'string' ? await deps.store.getPermission(signer, runtime.orgId) : null;
    const presence = deps.presence(runtime.id);
    return {
        runtimeId: runtime.id,
        url: runtime.url,
        fingerprint: runtime.fingerprint,
        certificate: runtime.certificate,
        certSerial: runtime.certSerial,
        online: presence.online,
        lastSeenAt: runtime.lastSeenAt,
        registeredAt: runtime.registeredAt,
        pairedAt: runtime.pairedAt,
        pairedById: runtime.pairedById,
        softwareVersion: runtime.softwareVersion,
        // 01 §6.3 étape 2 : l'API indique si le signataire est ACTUELLEMENT propriétaire ou ORG_AI.
        signer: { adminId: typeof signer === 'string' ? signer : null, isAdmin: isAdmin(signerPerm) },
        workers: presence.workers,
        metrics: deps.metrics.get(runtime.id),
    };
}

export function createAiRuntimeAdminRouter(
    deps: AiRuntimeRouteDeps = defaultAiRuntimeRouteDeps,
    conversationDeps: ConversationDeps = defaultConversationDeps,
): Router {
    const router = Router({ mergeParams: true });

    // Q21 (L03d) : réparation d'une enveloppe rt1 fausse (threadEnvelopeReset.ts). Indépendante de
    // l'état du module runtime : retirer une enveloppe ne donne accès à rien.
    router.post('/threads/:threadId/key-envelope/reset', async (req: Request, res: Response): Promise<void> => {
        try {
            const userId = req.user?.sub;
            const orgId = String(req.params.orgId);
            const perm = userId ? await conversationDeps.getPermission(userId, { orgId }) : null;
            if (!userId || !perm) return sendL03Error(res, 'forbidden');
            const ctx = await makeCtx(conversationDeps);
            const r = await resetRuntimeThreadEnvelope(ctx, { orgId, userId, perm, threadId: String(req.params.threadId) });
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[AI_RUNTIME] réinitialisation d’enveloppe impossible:', errorTag(error));
            if (!res.headersSent) res.status(500).json({ error: 'internal' });
        }
    });

    const context = async (req: Request, res: Response): Promise<{ userId: string; orgId: string; perm: PermissionResult } | null> => {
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
        return { userId, orgId, perm };
    };

    router.get('/', async (req: Request, res: Response): Promise<void> => {
        try {
            const ctx = await context(req, res);
            if (!ctx) return;
            const [runtime, org] = await Promise.all([deps.store.findActiveRuntimeForOrg(ctx.orgId), deps.store.findOrgAiState(ctx.orgId)]);
            const policy = readOrgRuntimePolicy(org?.aiConfig);
            res.json({
                runtime: runtime ? await runtimeView(deps, runtime) : null,
                policy,
                allowedForMe: !!org?.aiEnabled && (deps.isRuntimeModeAllowed
                    ? await deps.isRuntimeModeAllowed(ctx.orgId, ctx.userId, org.aiConfig)
                    : isRuntimeAllowedForUser(policy, ctx.userId)),
            });
        } catch (e) {
            console.error('[AI_RUNTIME] lecture du registre impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/', async (req: Request, res: Response): Promise<void> => {
        try {
            const ctx = await context(req, res);
            if (!ctx) return;
            if (!isAdmin(ctx.perm)) {
                res.status(403).json({ error: 'forbidden' });
                return;
            }
            const org = await deps.store.findOrgAiState(ctx.orgId);
            if (!org || !org.aiEnabled || org.banned) {
                res.status(403).json({ error: 'ai_disabled' });
                return;
            }
            const body: unknown = req.body;
            const raw = body && typeof body === 'object' ? (body as Record<string, unknown>).certificate : undefined;
            const checked = validateRuntimeCertificate(raw, {
                orgId: ctx.orgId, adminId: ctx.userId, nowSecs: deps.nowSecs(), allowDevHttp: deps.allowDevHttpRuntimeUrl?.() === true,
            });
            if (!checked.ok) {
                res.status(400).json({ error: checked.code });
                return;
            }
            const result = await deps.store.pairRuntime(pairingInputFromCertificate(checked.cert, ctx.userId));
            if (!result.ok) {
                res.status(409).json({ error: result.code });
                return;
            }
            const runtime = await deps.store.findActiveRuntimeForOrg(ctx.orgId);
            announceRuntime(deps, ctx.orgId, checked.cert.runtimeId, result.recertified ? 'recertified' : 'paired');
            res.status(result.recertified ? 200 : 201).json({ runtime: runtime ? await runtimeView(deps, runtime) : null, recertified: result.recertified });
        } catch (e) {
            console.error('[AI_RUNTIME] appairage impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    router.delete('/', async (req: Request, res: Response): Promise<void> => {
        try {
            const ctx = await context(req, res);
            if (!ctx) return;
            if (!isAdmin(ctx.perm)) {
                res.status(403).json({ error: 'forbidden' });
                return;
            }
            const runtime = await deps.store.findActiveRuntimeForOrg(ctx.orgId);
            const result = runtime ? await unpairAndNotify(deps, runtime.id, ctx.userId, ctx.orgId) : null;
            if (!result) {
                res.status(404).json({ error: 'runtime_not_found' });
                return;
            }
            res.json({ ok: true, runtimeId: result.runtimeId, sessions: result.sessions.length });
        } catch (e) {
            console.error('[AI_RUNTIME] désappairage impossible', e instanceof Error ? e.name : 'erreur');
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createAiRuntimeAdminRouter();

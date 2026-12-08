import { Router, type Request, type Response } from 'express';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { z } from 'zod';
import { getRuntimeContext, getSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuthContract.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, sendL03Error, type ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import {
    cursorSchema,
    leaseBodySchema,
    listInbox,
    listPendingConversations,
    loadAuthorizedConversation,
    pushBodySchema,
    readConversation,
    releaseLease,
    statusSchema,
    takeOrRenewLease,
    transcriptSchema,
    writeStatus,
    writeTranscript,
    releaseBodySchema,
    type AuthorizedConversation,
} from '@/services/aiRuntime/conversationLease.js';
import { depositArtifact } from '@/services/aiRuntime/artifactService.js';
import { agentResult, createPlan, depositInbox, getPlanViewForRuntime } from '@/services/aiRuntime/actionPlanService.js';
import { agentResultSchema, createPlanSchema, planRefSchema, refsMapSchema } from '@/services/aiRuntime/actionPlanSchemas.js';
import { ID_PATTERN } from '@/services/aiRuntime/conversationValidation.js';
import { inboxFrameSchema } from '@/services/aiRuntime/conversationValidation.js';
import { executeServerTool } from '@/services/aiRuntime/conversationTools.js';
import { buildVersionedManifest } from '@/services/ai/toolManifest.js';
import { withConfigTool } from '@/services/aiRuntime/actionPlanConfig.js';
import { inboxDepositLimiter, pushLimiter, pushOnceLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { PUSH_STATUS } from '@/services/aiRuntime/conversationState.js';
import { WEB_TOOL_NAMES, memberNamesForGuard, webAllowedFor } from '@/services/aiRuntime/webAccessService.js';
import { PROPOSE_MEMORY, SPAWN_SUBAGENT } from '@/services/ai/tools/agent.js';
import { memoryUsable } from '@/services/ai/memory/memoryService.js';

/**
 * `isFeatureAllowed(subagents)` autorisé ET activé (12 §11.1, PC146 : fermée par défaut, relue à chaque bail), et
 * `maxSubagentsPerTurn` de l'org supérieur à 0 (15 §5.2 : à 0, ni l'outil ni le bloc `subagents` ne sont offerts).
 */
async function subagentsAllowedFor(ctx: ServiceCtx, orgId: string, userId: string): Promise<boolean> {
    const d = await ctx.deps.isFeatureAllowed(orgId, userId, 'subagents');
    if (!d.allowed || !d.enabled) return false;
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { activeModules: true } });
    const modules = (org?.activeModules ?? {}) as Record<string, unknown>;
    return (await ctx.deps.readPolicy(modules.aiConfig)).limits.maxSubagentsPerTurn > 0;
}

/**
 * Canal interne `/api/runtime/v1` — Conversations en régime runtime (04 §4.1, §4.2, 07 §4, 08).
 *
 * Monté DERRIÈRE `runtimeChannelGuards` (signature du runtime). Chaque route S+A passe par le
 * second verrou de L02 (`deps.sessionAuthorization`, monté au niveau de la route) PUIS par le
 * contrôle métier `loadAuthorizedConversation` (autorisation, délégation, conversation relues en
 * base) avant toute lecture de contenu.
 *
 *   GET    /conversations?state=pending                     S    conversations qui demandent un worker
 *   GET    /conversations/:sessionId                        S+A  conversation chiffrée
 *   POST   /conversations/:sessionId/lease                  S+A  prendre (corps vide) ou renouveler ({ leaseEpoch }) le bail
 *                                                               → { leaseEpoch, expiresAt, features: { webAllowed, subagentsAllowed } }
 *                                                               (12 §11.2 ; `subagentsAllowed` : politique `subagents`, fermée par défaut, PC146)
 *   DELETE /conversations/:sessionId/lease                  S+A  rendre le bail ({ leaseEpoch })
 *   PUT    /conversations/:sessionId/transcript             S+A  écriture conditionnée (07 §4.3)
 *   POST   /conversations/:sessionId/status                 S+A  changement d'état sans réécrire l'historique
 *   GET    /conversations/:sessionId/inbox                  S+A  éléments non consommés (?after=)
 *   POST   /conversations/:sessionId/inbox                  S+A  dépôt durable idempotent (05 §6)
 *   GET    /conversations/:sessionId/tools                  S+A  manifeste des outils (web_search / web_fetch seulement si webAllowed,
 *                                                               spawn_subagent seulement si subagentsAllowed)
 *   GET    /conversations/:sessionId/web-guard/names        S+A  noms des membres pour la garde de fuite (10 §4.4) ; 403 sans webAllowed
 *   POST   /conversations/:sessionId/tools/:name/execute    S+A  outil server (04 §5) ; `plan: { planId, n }` : verrou des plans (12 §8.4)
 *   POST   /conversations/:sessionId/plans                  S+A  transcript + plan d'action, une transaction (12 §12.2, corps ≤ 1 Mio)
 *   GET    /conversations/:sessionId/plans/:planId          S+A  PlanView
 *   POST   /conversations/:sessionId/artifacts              S+A  dépôt d'un fichier chiffré (13 §5.1, corps ≤ 1 Mio) ; 201, rejeu identique 200
 *   POST   /conversations/:sessionId/plans/:planId/agent-result  S+A  résultat de phase d'agent (12 §8.3)
 *   POST   /conversations/:sessionId/push                   S+A  notification sans contenu, une par entrée d'état (≤ 6 / min)
 *
 * Journaux : jamais de corps, de valeur gcm1:, d'argument ni de résultat d'outil (04 §7).
 */

type Handler = (req: Request, res: Response, ctx: ServiceCtx, conv: AuthorizedConversation) => Promise<void>;

function internalError(res: Response, route: string, error: unknown): void {
    console.error(`[runtime] ${route}:`, errorTag(error));
    if (!res.headersSent) res.status(500).json({ error: 'internal' });
}

export function createRuntimeConversationsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    /** Route S+A : second verrou (L02) puis contrôle métier (L03), puis le handler. */
    const sa = (path: string, method: 'get' | 'post' | 'put' | 'delete', handler: Handler) => {
        router[method](path, deps.sessionAuthorization, async (req: Request, res: Response) => {
            try {
                const ctx = await makeCtx(deps);
                const conv = await loadAuthorizedConversation(
                    ctx,
                    getRuntimeContext(req),
                    getSessionAuthorization(req),
                    String(req.params.sessionId),
                );
                if (!conv.ok) return sendL03Error(res, conv.code);
                await handler(req, res, ctx, conv.value);
            } catch (error) {
                internalError(res, `${method.toUpperCase()} ${path}`, error);
            }
        });
    };

    router.get('/conversations', async (req: Request, res: Response) => {
        try {
            if (req.query.state !== 'pending') return sendRuntimeError(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const rt = getRuntimeContext(req);
            res.json(await listPendingConversations(ctx, rt.runtimeId, rt.orgId));
        } catch (error) {
            internalError(res, 'GET /conversations', error);
        }
    });

    sa('/conversations/:sessionId', 'get', async (_req, res, ctx, conv) => {
        const s = await readConversation(ctx, conv.session.id);
        res.json({
            id: s.id,
            title: s.title,
            messages: s.messages,
            rev: s.rev,
            status: s.status,
            pendingToolCall: s.pendingToolCall,
            encryptionScheme: s.encryptionScheme,
            leaseEpoch: s.leaseEpoch,
            lastErrorCode: s.lastErrorCode,
            awaitingKey: s.awaitingKey,
        });
    });

    sa('/conversations/:sessionId/lease', 'post', async (req, res, ctx, conv) => {
        const body = leaseBodySchema.safeParse(getRuntimeContext(req).body ?? {});
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        const r = await takeOrRenewLease(ctx, getRuntimeContext(req).runtimeId, conv.session.id, body.data.leaseEpoch);
        if (!r.ok) return sendL03Error(res, r.code);
        // L00i : accès web de l'utilisateur de l'autorisation, relu à chaque prise et renouvellement (socket `web`).
        // L17-sub-rt-2 : `subagentsAllowed` relu de même ; absent ou faux, le superviseur refuse tout `child_spawn`.
        const { orgId, userId } = conv.session;
        res.json({
            ...r.value,
            features: { webAllowed: await webAllowedFor(ctx, orgId, userId), subagentsAllowed: await subagentsAllowedFor(ctx, orgId, userId) },
        });
    });

    sa('/conversations/:sessionId/lease', 'delete', async (req, res, ctx, conv) => {
        const body = releaseBodySchema.safeParse(getRuntimeContext(req).body);
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        const r = await releaseLease(ctx, getRuntimeContext(req).runtimeId, conv.session.id, body.data.leaseEpoch);
        if (!r.ok) return sendL03Error(res, r.code);
        res.status(204).end();
    });

    sa('/conversations/:sessionId/transcript', 'put', async (req, res, ctx, conv) => {
        const body = transcriptSchema.safeParse(getRuntimeContext(req).body);
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        const r = await writeTranscript(ctx, getRuntimeContext(req).runtimeId, conv, body.data);
        if (!r.ok) return sendL03Error(res, r.code);
        res.json(r.value);
    });

    sa('/conversations/:sessionId/status', 'post', async (req, res, ctx, conv) => {
        const body = statusSchema.safeParse(getRuntimeContext(req).body);
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        const r = await writeStatus(ctx, getRuntimeContext(req).runtimeId, conv, body.data);
        if (!r.ok) return sendL03Error(res, r.code);
        res.json(r.value);
    });

    sa('/conversations/:sessionId/inbox', 'get', async (req, res, ctx, conv) => {
        const after = cursorSchema.safeParse(typeof req.query.after === 'string' ? req.query.after : undefined);
        if (!after.success) return sendRuntimeError(res, 'invalid_body');
        res.json({ items: await listInbox(ctx, conv.session.id, after.data) });
    });

    sa('/conversations/:sessionId/inbox', 'post', async (req, res, ctx, conv) => {
        const frame = inboxFrameSchema.safeParse(getRuntimeContext(req).body);
        if (!frame.success) return sendRuntimeError(res, 'invalid_body');
        if (!inboxDepositLimiter.take(`ws:${conv.session.id}`, ctx.now.getTime())) return sendRuntimeError(res, 'rt_rate_limited');
        const r = await depositInbox(ctx, conv.session, frame.data, 'ws');
        if (!r.ok) return sendL03Error(res, r.code);
        res.status(r.value.duplicate ? 200 : 201).json({ id: r.value.id, status: r.value.status });
    });

    sa('/conversations/:sessionId/tools', 'get', async (_req, res, ctx, conv) => {
        // Manifeste versionné `{ version, tools }` (le worker lit aussi l'ancien tableau), sans les outils `device_only`.
        // `web_search` / `web_fetch` seulement si `webAllowed` (12 §11.2 ; la version reste celle du manifeste complet).
        const webAllowed = await webAllowedFor(ctx, conv.session.orgId, conv.session.userId);
        // `spawn_subagent` seulement si la politique `subagents` est autorisée (PC146) : le worker ne l'offre qu'alors.
        const subagentsAllowed = await subagentsAllowedFor(ctx, conv.session.orgId, conv.session.userId);
        // `propose_memory` seulement si la politique `agent_memory` est ouverte ET l'interrupteur du compte allumé (15 §4.4, PC160).
        const memoryOffered = await memoryUsable(ctx, conv.session.orgId, conv.session.userId);
        const tools = await ctx.deps.listTools();
        // L17-conf : `change_org_settings` (`device_only`) y figure, pour que les kinds de configuration soient proposables.
        const manifest = withConfigTool(buildVersionedManifest(tools, { forRuntime: true }), tools);
        const hidden = (name: string) => (!webAllowed && WEB_TOOL_NAMES.includes(name)) || (!subagentsAllowed && name === SPAWN_SUBAGENT) || (!memoryOffered && name === PROPOSE_MEMORY);
        res.json({ ...manifest, tools: manifest.tools.filter((t) => !hidden(t.name)) });
    });

    sa('/conversations/:sessionId/web-guard/names', 'get', async (_req, res, ctx, conv) => {
        // Garde de fuite du worker (10 §4.4) : noms affichés seulement, jamais d'identifiant ni d'e-mail ; refusé sans accès web.
        if (!(await webAllowedFor(ctx, conv.session.orgId, conv.session.userId))) return sendRuntimeError(res, 'feature_not_allowed');
        res.json({ names: await memberNamesForGuard(ctx, conv.session.orgId) });
    });

    sa('/conversations/:sessionId/tools/:name/execute', 'post', async (req, res, ctx, conv) => {
        // `leaseEpoch` obligatoire (extension L03 de 04 §5) : seul le worker du bail courant exécute.
        const body = z
            .object({
                leaseEpoch: z.number().int().min(0),
                args: z.unknown().optional(),
                // Plans d'action (12 §8.4) : `args` NON résolus, `argsRefs` du plan, `refs` résolues par le worker.
                argsRefs: refsMapSchema.optional(),
                refs: refsMapSchema.optional(),
                plan: planRefSchema.optional(),
            })
            .strict()
            .safeParse(getRuntimeContext(req).body);
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        const name = String(req.params.name);
        const r = await executeServerTool(ctx, conv.session.orgId, conv.session.userId, name, body.data.args, {
            sessionId: conv.session.id,
            authId: conv.authId,
            runtimeId: getRuntimeContext(req).runtimeId,
            leaseEpoch: body.data.leaseEpoch,
        }, { plan: body.data.plan, argsRefs: body.data.argsRefs, refs: body.data.refs });
        if (!r.ok) return sendL03Error(res, r.code);
        res.json(r.value);
    });

    // Plans d'action (12 §12.2) : création (corps ≤ 1 Mio, runtimeBodyLimit), lecture, résultat de phase d'agent.
    sa('/conversations/:sessionId/plans', 'post', async (req, res, ctx, conv) => {
        const body = createPlanSchema.safeParse(getRuntimeContext(req).body);
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        const r = await createPlan(ctx, getRuntimeContext(req).runtimeId, conv, body.data);
        // 12 §4.2 bis : `n` de la première action de configuration refusée (permission absente).
        if (!r.ok && 'n' in r) return void res.status(403).json({ error: r.code, n: r.n });
        if (!r.ok) return sendL03Error(res, r.code);
        res.status(201).json(r.value);
    });

    sa('/conversations/:sessionId/plans/:planId', 'get', async (req, res, ctx, conv) => {
        const planId = String(req.params.planId);
        if (!ID_PATTERN.test(planId)) return sendRuntimeError(res, 'not_found');
        const r = await getPlanViewForRuntime(ctx, conv, planId);
        if (!r.ok) return sendL03Error(res, r.code);
        res.json(r.value);
    });

    sa('/conversations/:sessionId/plans/:planId/agent-result', 'post', async (req, res, ctx, conv) => {
        const planId = String(req.params.planId);
        const body = agentResultSchema.safeParse(getRuntimeContext(req).body);
        if (!ID_PATTERN.test(planId) || !body.success) return sendRuntimeError(res, 'invalid_body');
        const r = await agentResult(ctx, getRuntimeContext(req).runtimeId, conv, planId, body.data);
        if (!r.ok) return sendL03Error(res, r.code);
        res.json(r.value);
    });

    // Artefacts (13 §5.1) : dépôt seulement, aucune lecture côté runtime. Corps ≤ 1 Mio (runtimeBodyLimit).
    sa('/conversations/:sessionId/artifacts', 'post', async (req, res, ctx, conv) => {
        const r = await depositArtifact(ctx, getRuntimeContext(req).runtimeId, conv, getRuntimeContext(req).body);
        if (!r.ok) return sendL03Error(res, r.code);
        res.status(r.value.created ? 201 : 200).json({ id: r.value.id });
    });

    sa('/conversations/:sessionId/push', 'post', async (req, res, ctx, conv) => {
        const body = pushBodySchema.safeParse(getRuntimeContext(req).body);
        if (!body.success) return sendRuntimeError(res, 'invalid_body');
        // Q19 / PC21 (L03d) : la notification annonce l'état COURANT de la conversation, une fois par
        // entrée dans cet état. État déjà quitté (l'utilisateur a répondu, un message a relancé le tour)
        // ou notification déjà envoyée pour cette entrée → rien à envoyer (`sent: false`).
        const row = await ctx.db.aiChatSession.findUnique({ where: { id: conv.session.id }, select: { status: true, statusChangedAt: true } });
        if (!row || row.status !== PUSH_STATUS[body.data.type]) return void res.status(202).json({ sent: false });
        // Relecture I1 : plafond par minute AVANT le jeton « une fois », et jeton rendu si l'envoi échoue :
        // une question refusée en 429 ou dont l'envoi a levé est notifiée au nouvel essai du runtime.
        const now = ctx.now.getTime();
        if (!pushLimiter.take(conv.session.id, now)) return sendRuntimeError(res, 'rt_rate_limited');
        const once = `${conv.session.id}:${body.data.type}:${row.statusChangedAt?.getTime() ?? 0}`;
        if (!pushOnceLimiter.take(once, now)) {
            pushLimiter.release(conv.session.id); // un doublon ne consomme pas le plafond
            return void res.status(202).json({ sent: false });
        }
        try {
            await ctx.deps.sendPush(conv.session.userId, body.data.type, { orgId: conv.session.orgId, sessionId: conv.session.id });
        } catch (error) {
            pushOnceLimiter.release(once);
            pushLimiter.release(conv.session.id);
            throw error;
        }
        res.status(202).json({ sent: true });
    });

    return router;
}

export default createRuntimeConversationsRouter();

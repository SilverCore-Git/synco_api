import { Router, type Request, type Response } from 'express';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { z } from 'zod';
import { getRuntimeContext, getSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuthContract.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, sendL03Error, type ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { loadAuthorizedConversation } from '@/services/aiRuntime/conversationLease.js';
import { threadOrg } from '@/services/aiRuntime/conversationE2ee.js';
import { addEntries } from '@/services/aiRuntime/delegationService.js';
import { ID_PATTERN, checkEntryKind, entriesAddSchema, type DelegationEntryInput } from '@/services/aiRuntime/conversationValidation.js';
import { AUTHORIZATIONS_PAGE_MAX, displayNamesFor, listActiveAuthorizations } from '@/services/aiRuntime/runtimeDirectory.js';

/**
 * Canal interne `/api/runtime/v1` — Délégations et clés de signature des utilisateurs, vues du runtime.
 * Spécification : synco_ai_runtime/docs/plan/04-canal-interne.md §4.1, 03 §9, §10, §12.
 *
 * Monté par routes/runtimeInternal/index.ts DERRIÈRE `runtimeChannelGuards` (signature Ed25519 du
 * runtime) : `getRuntimeContext(req)` est toujours disponible ; le corps est
 * `getRuntimeContext(req).body` (unknown, validé ici). Les routes S+A ajoutent le second verrou de
 * L02 au niveau de la route, puis le contrôle métier `loadAuthorizedConversation`.
 *
 *   GET    /delegations                                     S    délégations actives de l'org pour ce runtime (+ displayName, PC17)
 *   GET    /delegations/:delegationId/entries               S    entrées paginées (?after=&limit=≤500)
 *   POST   /delegations/:delegationId/status                S    { status: ok | unusable } (03 §12)
 *   POST   /delegations/:delegationId/entries               S+A  le runtime ajoute l'entrée d'une clé qu'il a créée (03 §10)
 *   GET    /users/:userId/sign-key                          S    { publicSignKey, transitions }
 *   GET    /authorizations?state=active                     S    autorisations de session actives (Q18, L03d), paginées (?after=&limit=≤500)
 *
 * Aucun `router.use()` qui répond (routeurs du canal montés sur le même préfixe).
 */

const toSecs = (d: Date): number => Math.floor(d.getTime() / 1000);

/** Délégation de CE runtime, de SON org, active et non expirée (second verrou, 03 §8). */
async function activeDelegationOfRuntime(ctx: ServiceCtx, req: Request, delegationId: string) {
    const rt = getRuntimeContext(req);
    if (!ID_PATTERN.test(delegationId)) return null;
    return ctx.db.aiRuntimeDelegation.findFirst({
        where: { id: delegationId, runtimeId: rt.runtimeId, orgId: rt.orgId, status: 'active', expiresAt: { gt: ctx.now } },
        select: { id: true, userId: true, runtimeId: true },
    });
}

const entriesQuerySchema = z.object({
    after: z.string().min(1).max(64).optional(),
    limit: z.coerce.number().int().min(1).max(500).optional(),
});

const authorizationsQuerySchema = z.object({
    state: z.literal('active'),
    after: z.string().regex(ID_PATTERN).optional(),
    limit: z.coerce.number().int().min(1).max(AUTHORIZATIONS_PAGE_MAX).optional(),
}).strict();

const runtimeStatusSchema = z.object({ status: z.enum(['ok', 'unusable']) }).strict();

export function createRuntimeDelegationsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    router.get('/delegations', async (req: Request, res: Response) => {
        try {
            const ctx = await makeCtx(deps);
            const rt = getRuntimeContext(req);
            const rows = await ctx.db.aiRuntimeDelegation.findMany({
                where: { runtimeId: rt.runtimeId, orgId: rt.orgId, status: 'active', expiresAt: { gt: ctx.now } },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: {
                    id: true, userId: true, scope: true, issuedAt: true, expiresAt: true, wrap: true, mandateSignature: true,
                    mandateVersion: true, mode: true, ownerRsaSpkiHex: true, ownerEncKeyFp: true,
                },
            });
            // PC17 (L03d) : nom d'affichage du délégant pour le dashboard du runtime, jamais l'e-mail.
            const names = await displayNamesFor(ctx, rows.map((d) => d.userId));
            res.json(rows.map((d) => ({
                delegationId: d.id,
                userId: d.userId,
                scope: d.scope,
                iat: toSecs(d.issuedAt),
                exp: toSecs(d.expiresAt),
                wrap: d.wrap,
                mandateSignature: d.mandateSignature,
                // Mandat v2 / v3 (03 §4.1, D41) : le runtime se fie au mode du mandat VÉRIFIÉ, jamais à ce champ seul.
                mandateVersion: d.mandateVersion,
                mode: d.mandateVersion >= 2 ? d.mode : 'plan',
                ownerRsaSpkiHex: d.mandateVersion === 2 ? d.ownerRsaSpkiHex : null,
                ownerEncKeyFp: d.mandateVersion === 3 ? d.ownerEncKeyFp : null,
                displayName: names.get(d.userId) ?? null,
            })));
        } catch (error) {
            console.error('[runtime] GET /delegations:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/delegations/:delegationId/entries', async (req: Request, res: Response) => {
        try {
            const query = entriesQuerySchema.safeParse(req.query);
            if (!query.success) return sendRuntimeError(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const d = await activeDelegationOfRuntime(ctx, req, String(req.params.delegationId));
            if (!d) return sendRuntimeError(res, 'not_found');
            const limit = query.data.limit ?? 500;
            let cursor = {};
            if (query.data.after) {
                const c = await ctx.db.aiRuntimeDelegationEntry.findFirst({
                    where: { delegationId: d.id, id: query.data.after },
                    select: { createdAt: true },
                });
                if (!c) return sendRuntimeError(res, 'invalid_body');
                cursor = { OR: [{ createdAt: { gt: c.createdAt } }, { createdAt: c.createdAt, id: { gt: query.data.after } }] };
            }
            const entries = await ctx.db.aiRuntimeDelegationEntry.findMany({
                where: { delegationId: d.id, ...cursor },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take: limit,
                select: { id: true, kind: true, ref: true, version: true, ciphertext: true },
            });
            res.json({ entries, next: entries.length === limit ? entries[entries.length - 1].id : null });
        } catch (error) {
            console.error('[runtime] GET /delegations/:delegationId/entries:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/delegations/:delegationId/status', async (req: Request, res: Response) => {
        try {
            const body = runtimeStatusSchema.safeParse(getRuntimeContext(req).body);
            if (!body.success) return sendRuntimeError(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const rt = getRuntimeContext(req);
            const delegationId = String(req.params.delegationId);
            if (!ID_PATTERN.test(delegationId)) return sendRuntimeError(res, 'not_found');
            const updated = await ctx.db.aiRuntimeDelegation.updateMany({
                where: { id: delegationId, runtimeId: rt.runtimeId, orgId: rt.orgId },
                data: { runtimeStatus: body.data.status },
            });
            if (updated.count !== 1) return sendRuntimeError(res, 'not_found');
            res.status(204).end();
        } catch (error) {
            console.error('[runtime] POST /delegations/:delegationId/status:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/delegations/:delegationId/entries', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const ctx = await makeCtx(deps);
            const rt = getRuntimeContext(req);
            const conv = await loadAuthorizedConversation(ctx, rt, getSessionAuthorization(req));
            if (!conv.ok) return sendL03Error(res, conv.code);
            const delegationId = String(req.params.delegationId);
            if (delegationId !== conv.value.delegationId) return sendRuntimeError(res, 'out_of_scope');
            const body = entriesAddSchema.safeParse(rt.body);
            if (!body.success) return sendRuntimeError(res, 'invalid_body');

            const { userId, orgId } = conv.value.session;
            const entries: DelegationEntryInput[] = [];
            for (const raw of body.data.entries) {
                const e = checkEntryKind(raw);
                if (!e) return sendRuntimeError(res, 'forbidden');
                if (e.kind === 'thread') {
                    // 03 §10 : seulement une clé créée par le runtime pour CETTE délégation, d'un salon
                    // de l'org de l'autorisation auquel l'utilisateur a accès MAINTENANT (M5).
                    if ((await threadOrg(ctx, e.ref)) !== orgId) return sendRuntimeError(res, 'out_of_scope');
                    const access = await ctx.deps.requireThreadAccess(userId, e.ref);
                    if (!access.ok) return sendRuntimeError(res, 'forbidden');
                    const key = await ctx.db.threadKey.findFirst({
                        where: { threadId: e.ref, userId, creatorId: `rt1:${delegationId}` },
                        select: { id: true },
                    });
                    if (!key) return sendRuntimeError(res, 'forbidden');
                } else if (e.kind === 'conv') {
                    // M5 : uniquement la CK de LA conversation de l'autorisation.
                    if (e.ref !== conv.value.session.id) return sendRuntimeError(res, 'out_of_scope');
                    const ck = await ctx.db.aiConversationKey.findFirst({
                        where: { sessionId: e.ref, userId, version: e.version },
                        select: { id: true },
                    });
                    if (!ck) return sendRuntimeError(res, 'forbidden');
                } else {
                    return sendRuntimeError(res, 'forbidden');
                }
                entries.push(e);
            }
            const result = await addEntries(ctx, { id: delegationId, userId, runtimeId: rt.runtimeId }, entries, 'runtime');
            if (!result.ok) return sendL03Error(res, result.code);
            res.status(201).json(result.value);
        } catch (error) {
            console.error('[runtime] POST /delegations/:delegationId/entries:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // Q18 (L03d) : réconciliation du superviseur au démarrage / à la reconnexion du flux, en un appel
    // (au lieu d'un GET /conversations/:sessionId par conversation connue).
    router.get('/authorizations', async (req: Request, res: Response) => {
        try {
            const query = authorizationsQuerySchema.safeParse(req.query);
            if (!query.success) return sendRuntimeError(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const rt = getRuntimeContext(req);
            const page = await listActiveAuthorizations(ctx, rt, query.data.after, query.data.limit ?? AUTHORIZATIONS_PAGE_MAX);
            if (!page) return sendRuntimeError(res, 'invalid_body');
            res.json(page);
        } catch (error) {
            console.error('[runtime] GET /authorizations:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/users/:userId/sign-key', async (req: Request, res: Response) => {
        try {
            const ctx = await makeCtx(deps);
            const rt = getRuntimeContext(req);
            const userId = String(req.params.userId);
            if (!ID_PATTERN.test(userId)) return sendRuntimeError(res, 'not_found');
            // Seulement un utilisateur ayant (eu) une délégation vers CE runtime (04 §4.1).
            const delegated = await ctx.db.aiRuntimeDelegation.findFirst({
                where: { userId, runtimeId: rt.runtimeId, orgId: rt.orgId },
                select: { id: true },
            });
            if (!delegated) return sendRuntimeError(res, 'not_found');
            const user = await ctx.db.user.findUnique({ where: { id: userId }, select: { publicSignKey: true } });
            const transitions = await ctx.db.identityTransition.findMany({
                where: { userId },
                orderBy: { seq: 'asc' },
                select: { seq: true, oldPublicSignKey: true, newPublicKey: true, newPublicSignKey: true, signature: true, createdAt: true },
            });
            res.json({ publicSignKey: user?.publicSignKey ?? null, transitions });
        } catch (error) {
            console.error('[runtime] GET /users/:userId/sign-key:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createRuntimeDelegationsRouter();

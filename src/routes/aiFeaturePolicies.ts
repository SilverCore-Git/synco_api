import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx, sendL03Error, type ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { isActiveFeature, isOptInFeature, isPolicyFeature, POLICY_MODES, type ActiveFeature } from '@/services/aiRuntime/featurePolicyContract.js';
import {
    addMembers,
    listEvents,
    listMembers,
    listPolicies,
    myFeatures,
    optIn,
    optOut,
    removeMembers,
    setMode,
    setModeList,
    MEMBER_WRITE_MAX,
} from '@/services/aiRuntime/featurePolicyService.js';
import type { PermissionResult } from '@/utils/getPermission.js';

/**
 * Politiques d'org des fonctionnalités IA (synco_ai_runtime/docs/plan/12 §11, §12.3, L03h).
 *
 * Monté sur `/api/orgs/:orgId/ai/feature-policies` par aiRuntimeMounts.ts (après aiChatRouter, sous authMiddleware,
 * orgBanMiddleware et aiLimiter). Gardes au niveau de chaque route (jamais de `router.use()` qui répond).
 *
 *   GET    /                                  [admin]  { policies: [{ feature, mode, memberCount, enabledCount, updatedAt, updatedBy }] }
 *   PUT    /:feature                          [admin]  { mode } | { mode: 'list', userIds: [1..100] } → { feature, mode, revoked }  400 · 403 · 404 · 409 feature_reserved
 *                                                       (avec userIds : mode + membres en UNE transaction ; retrait §11.4 hors liste seulement)
 *   GET    /:feature/members                  [admin]  ?after=&limit=1..100&q= → { members: [{ userId, addedAt, enabled }], next }
 *   POST   /:feature/members                  [admin]  { userIds: [1..100] } (membres de l'org) → { added }  409 policy_not_list (mode ≠ list)
 *   POST   /:feature/members/remove           [admin]  { userIds: [1..100] } → { removed, revoked }
 *   GET    /:feature/events                   [admin]  ?before=&limit=1..100 → { events, next }
 *   GET    /me                                [membre] { features: [{ feature, allowed, enabled, warningVersion, provider? }] }
 *                                                       (`provider` : web_access seulement, service déclaré par le runtime)
 *   PUT    /me/:feature/opt-in                [membre] { warningVersion } → { feature, enabled: true }  403 feature_not_allowed · 404
 *                                                       (autonomous_mode et web_access)
 *   DELETE /me/:feature/opt-in                [membre] → { feature, enabled: false, revoked: [delegationId…] }  404
 *
 * Admin = propriétaire de l'org ou `ORG_AI` (même règle que le registre du runtime). Aucune réponse par membre non
 * bornée : pages ≤ 100, écritures ≤ 100 identifiants, liste `list` ≤ 1 000 membres (PC30).
 */

const isAdmin = (perm: PermissionResult | null): boolean => !!perm && (perm.isOwner || perm.permissions['ORG_AI'] === true);

const ID = /^[A-Za-z0-9_:.@+-]{1,200}$/;
// `userIds` n'accompagne que `list` : passage en liste ET membres en une transaction (§11.4).
const modeBody = z.union([
    z.object({ mode: z.enum(['all', 'none']) }).strict(),
    z.object({ mode: z.literal('list'), userIds: z.array(z.string().regex(ID)).min(1).max(MEMBER_WRITE_MAX).optional() }).strict(),
]);
const userIdsBody = z.object({ userIds: z.array(z.string().regex(ID)).min(1).max(MEMBER_WRITE_MAX) }).strict();
const optInBody = z.object({ warningVersion: z.number().int().min(1).max(1_000_000) }).strict();
const membersQuery = z.object({
    after: z.string().regex(ID).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    q: z.string().max(100).optional(),
});
const eventsQuery = z.object({
    before: z.string().regex(ID).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** Un paramètre de requête répété (`?q=a&q=b`) ou imbriqué n'est pas une chaîne : refus plutôt que coercition. */
const flat = (query: Request['query']): Record<string, unknown> =>
    Object.fromEntries(Object.entries(query).map(([k, v]) => [k, typeof v === 'string' ? v : v === undefined ? undefined : null]));

export function createAiFeaturePoliciesRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });
    const orgOf = (req: Request): string => String(req.params.orgId);
    const userOf = (req: Request): string => req.user!.sub;

    const fail = (res: Response, route: string, error: unknown): void => {
        console.error(`[aiFeaturePolicies] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    const member = async (req: Request, res: Response): Promise<{ ctx: ServiceCtx; perm: PermissionResult } | null> => {
        const perm = await deps.getPermission(userOf(req), { orgId: orgOf(req) });
        if (!perm) {
            sendL03Error(res, 'forbidden');
            return null;
        }
        return { ctx: await makeCtx(deps), perm };
    };

    const admin = async (req: Request, res: Response): Promise<ServiceCtx | null> => {
        const m = await member(req, res);
        if (!m) return null;
        if (!isAdmin(m.perm)) {
            sendL03Error(res, 'forbidden');
            return null;
        }
        return m.ctx;
    };

    /** Fonctionnalité d'une route d'admin : inconnue ou réservée sans écran → 404 ; (`reserved` : 409 seulement au `PUT`). */
    const activeFeature = (req: Request, res: Response, { allowReservedPut = false } = {}): ActiveFeature | null => {
        const feature = String(req.params.feature);
        if (!isPolicyFeature(feature)) {
            sendL03Error(res, 'not_found');
            return null;
        }
        if (!isActiveFeature(feature)) {
            if (allowReservedPut) res.status(409).json({ error: 'feature_reserved' });
            else sendL03Error(res, 'not_found');
            return null;
        }
        return feature;
    };

    router.get('/', async (req, res) => {
        try {
            const ctx = await admin(req, res);
            if (!ctx) return;
            res.json({ policies: await listPolicies(ctx, orgOf(req)) });
        } catch (error) {
            fail(res, 'GET /', error);
        }
    });

    // `/me` avant `/:feature` : le segment fixe prime.
    router.get('/me', async (req, res) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            res.json({ features: await myFeatures(m.ctx, orgOf(req), userOf(req)) });
        } catch (error) {
            fail(res, 'GET /me', error);
        }
    });

    router.put('/me/:feature/opt-in', async (req, res) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const feature = activeFeature(req, res);
            if (!feature) return;
            if (!isOptInFeature(feature)) return sendL03Error(res, 'not_found');
            const body = optInBody.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await optIn(m.ctx, orgOf(req), userOf(req), feature, body.data.warningVersion);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'PUT /me/:feature/opt-in', error);
        }
    });

    router.delete('/me/:feature/opt-in', async (req, res) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const feature = activeFeature(req, res);
            if (!feature) return;
            const r = await optOut(m.ctx, orgOf(req), userOf(req), feature);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'DELETE /me/:feature/opt-in', error);
        }
    });

    router.put('/:feature', async (req, res) => {
        try {
            const ctx = await admin(req, res);
            if (!ctx) return;
            const feature = activeFeature(req, res, { allowReservedPut: true });
            if (!feature) return;
            const body = modeBody.safeParse(req.body);
            if (!body.success || !POLICY_MODES.includes(body.data.mode)) return sendL03Error(res, 'invalid_body');
            const r = body.data.mode === 'list' && body.data.userIds
                ? await setModeList(ctx, orgOf(req), feature, body.data.userIds, userOf(req))
                : await setMode(ctx, orgOf(req), feature, body.data.mode, userOf(req));
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'PUT /:feature', error);
        }
    });

    router.get('/:feature/members', async (req, res) => {
        try {
            const ctx = await admin(req, res);
            if (!ctx) return;
            const feature = activeFeature(req, res);
            if (!feature) return;
            const query = membersQuery.safeParse(flat(req.query));
            if (!query.success) return sendL03Error(res, 'invalid_body');
            res.json(await listMembers(ctx, orgOf(req), feature, query.data));
        } catch (error) {
            fail(res, 'GET /:feature/members', error);
        }
    });

    router.post('/:feature/members', async (req, res) => {
        try {
            const ctx = await admin(req, res);
            if (!ctx) return;
            const feature = activeFeature(req, res);
            if (!feature) return;
            const body = userIdsBody.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await addMembers(ctx, orgOf(req), feature, body.data.userIds, userOf(req));
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /:feature/members', error);
        }
    });

    router.post('/:feature/members/remove', async (req, res) => {
        try {
            const ctx = await admin(req, res);
            if (!ctx) return;
            const feature = activeFeature(req, res);
            if (!feature) return;
            const body = userIdsBody.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'invalid_body');
            const r = await removeMembers(ctx, orgOf(req), feature, body.data.userIds, userOf(req));
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /:feature/members/remove', error);
        }
    });

    router.get('/:feature/events', async (req, res) => {
        try {
            const ctx = await admin(req, res);
            if (!ctx) return;
            const feature = activeFeature(req, res);
            if (!feature) return;
            const query = eventsQuery.safeParse(flat(req.query));
            if (!query.success) return sendL03Error(res, 'invalid_body');
            const r = await listEvents(ctx, orgOf(req), feature, query.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /:feature/events', error);
        }
    });

    return router;
}

export default createAiFeaturePoliciesRouter();

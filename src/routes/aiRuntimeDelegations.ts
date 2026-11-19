import { Router, type Request, type Response } from 'express';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { ID_PATTERN, delegationDepositSchema, entriesAddSchema } from '@/services/aiRuntime/conversationValidation.js';
import {
    addClientEntries,
    adminRevokeDelegation,
    depositDelegation,
    getCurrentDelegation,
    getMandate,
    listMissingKeys,
    revokeDelegations,
} from '@/services/aiRuntime/delegationService.js';
import { delegationDepositLimiter, entriesAddLimiter } from '@/services/aiRuntime/conversationRateLimit.js';

/**
 * Délégations d'un utilisateur vers le runtime de l'org (synco_ai_runtime/docs/plan/03).
 *
 * Monté sur `/api/orgs/:orgId/ai/runtime/delegations` par aiRuntimeMounts.ts (après aiChatRouter),
 * sous authMiddleware, orgBanMiddleware et aiLimiter. Gardes au niveau de chaque route, jamais
 * un `router.use()` qui répond ; `/current…` déclaré AVANT `/:delegationId…`.
 *
 *   POST   /                            [membre autorisé par la politique] dépôt (03 §7.1)        → 201 DelegationView
 *   DELETE /                            [propriétaire de l'org ou ORG_AI] révocation de toutes les délégations de l'org → 200 { revoked: string[] }
 *   GET    /current                     [membre] état de sa délégation                            → 200 { delegation: DelegationView | null }
 *   GET    /current/missing             [membre] clés manquantes (P11, 03 §7.2)                   → 200 [{ kind, ref, version }] | 404 not_found
 *   DELETE /current                     [membre] révocation par l'utilisateur (03 §7.3)           → 200 { revoked: string[] }
 *   POST   /:delegationId/entries       [propriétaire de la délégation] ajout d'entrées            → 201 { added }
 *   DELETE /:delegationId               [propriétaire de l'org ou ORG_AI] révocation admin        → 200 { revoked: boolean }
 *   GET    /:delegationId/mandate       [membre] mandat public (03 §10)
 *
 * Erreurs : `{ error: <code> }` (03 §14) — delegation_invalid 400, delegation_entry_forbidden 403,
 * delegation_not_allowed 403, runtime_unavailable 409, ai_disabled 403, forbidden 403,
 * not_found 404, delegation_expired/delegation_revoked 403, rate_limited 429.
 */
export function createAiRuntimeDelegationsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const userOf = (req: Request): string => req.user!.sub;
    const orgOf = (req: Request): string => String(req.params.orgId);

    /** Membre de l'org (les gardes des routeurs IA montés avant le vérifient déjà ; défense en profondeur). */
    const member = async (req: Request, res: Response) => {
        const ctx = await makeCtx(deps);
        const perm = await deps.getPermission(userOf(req), { orgId: orgOf(req) });
        if (!perm) {
            sendL03Error(res, 'forbidden');
            return null;
        }
        return { ctx, perm };
    };

    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[aiRuntimeDelegations] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };

    router.post('/', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const body = delegationDepositSchema.safeParse(req.body);
            if (!body.success) return sendL03Error(res, 'delegation_invalid');
            if (!delegationDepositLimiter.take(userOf(req), m.ctx.now.getTime())) return sendL03Error(res, 'rate_limited');
            const r = await depositDelegation(m.ctx, userOf(req), orgOf(req), body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            fail(res, 'POST /', error);
        }
    });

    // R2 : révocation par un admin de TOUTES les délégations actives de l'org (03 §8).
    router.delete('/', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            if (!m.perm.isOwner && !m.perm.permissions['ORG_AI']) return sendL03Error(res, 'forbidden');
            const revoked = await revokeDelegations(m.ctx, { orgId: orgOf(req) }, 'admin_revoked');
            res.json({ revoked });
        } catch (error) {
            fail(res, 'DELETE /', error);
        }
    });

    router.get('/current', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            res.json({ delegation: await getCurrentDelegation(m.ctx, userOf(req), orgOf(req)) });
        } catch (error) {
            fail(res, 'GET /current', error);
        }
    });

    router.get('/current/missing', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const r = await listMissingKeys(m.ctx, userOf(req), orgOf(req));
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /current/missing', error);
        }
    });

    router.delete('/current', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const revoked = await revokeDelegations(m.ctx, { orgId: orgOf(req), userId: userOf(req) }, 'user_revoked');
            res.json({ revoked });
        } catch (error) {
            fail(res, 'DELETE /current', error);
        }
    });

    router.post('/:delegationId/entries', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const delegationId = String(req.params.delegationId);
            const body = entriesAddSchema.safeParse(req.body);
            if (!ID_PATTERN.test(delegationId) || !body.success) return sendL03Error(res, 'delegation_invalid');
            if (!entriesAddLimiter.take(userOf(req), m.ctx.now.getTime())) return sendL03Error(res, 'rate_limited');
            const r = await addClientEntries(m.ctx, userOf(req), orgOf(req), delegationId, body.data.entries);
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            fail(res, 'POST /:delegationId/entries', error);
        }
    });

    router.delete('/:delegationId', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            if (!m.perm.isOwner && !m.perm.permissions['ORG_AI']) return sendL03Error(res, 'forbidden');
            const delegationId = String(req.params.delegationId);
            if (!ID_PATTERN.test(delegationId)) return sendL03Error(res, 'not_found');
            const r = await adminRevokeDelegation(m.ctx, orgOf(req), delegationId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'DELETE /:delegationId', error);
        }
    });

    router.get('/:delegationId/mandate', async (req: Request, res: Response) => {
        try {
            const m = await member(req, res);
            if (!m) return;
            const delegationId = String(req.params.delegationId);
            if (!ID_PATTERN.test(delegationId)) return sendL03Error(res, 'not_found');
            const mandate = await getMandate(m.ctx, orgOf(req), delegationId);
            if (!mandate) return sendL03Error(res, 'not_found');
            res.json(mandate);
        } catch (error) {
            fail(res, 'GET /:delegationId/mandate', error);
        }
    });

    return router;
}

export default createAiRuntimeDelegationsRouter();

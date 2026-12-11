import { Router, type NextFunction, type Request, type Response } from 'express';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx } from '@/services/aiRuntime/conversationResult.js';
import {
    ENTRY_ID_PATTERN,
    MEMORY_ERROR_STATUS,
    memoryCursorSchema,
    memoryEntryBodySchema,
    memoryKeyBodySchema,
    memorySettingsBodySchema,
    type MemoryErrorCode,
} from '@/services/ai/memory/memoryContract.js';
import {
    createKey, deleteAll, deleteEntry, getKey, isMemoryEnabledFor, keepEntry, listEntries, putEntry, setMemoryEnabled,
} from '@/services/ai/memory/memoryService.js';

/**
 * Mémoire de l'agent, côté utilisateur (synco_ai_runtime/docs/plan/07 §12, 15 §4). Montée sur
 * `/api/orgs/:orgId/ai/memory` par aiRuntimeMounts.ts. Membre de l'org, SA mémoire seulement : `userId` vient du jeton,
 * jamais du corps ni de l'URL. `Cache-Control: no-store` ; `content` et `encryptedKey` ne sont jamais journalisés.
 *
 *   GET    /key                  → { mkVersion, encryptedKey, commitment, signature } · 404 { error, nextMkVersion } (PC158)
 *   POST   /key                  → 201 { mkVersion } · 409 memory_key_exists · 409 { error: memory_key_stale, nextMkVersion }
 *                                  · 400 invalid_envelope · politique `agent_memory`
 *   GET    /entries?cursor       → { entries: [{ id, mkVersion, content, length, createdAt, updatedAt, expiresAt }], next }
 *   PUT    /entries/:id          → 200|201 { expiresAt } · 400 invalid_body · 409 memory_full | memory_key_stale · politique
 *   POST   /entries/:id/keep     → 200 { expiresAt } · 404 · politique
 *   DELETE /entries/:id          → 204
 *   DELETE /                     → 204 (« Tout effacer » : lignes, clé et entrées de délégation)
 *   GET    /settings             → { enabled } : interrupteur « Utiliser ma mémoire » du COMPTE (PC160, toutes les orgs)
 *   PUT    /settings             { enabled } → { enabled } ; éteint : l'entrée `memory` sort aussitôt des délégations
 *                                  actives de la personne (`entries_removed`) et le runtime ne lit plus les souvenirs
 *
 * Politique `agent_memory` fermée (défaut, PC146) : toute ÉCRITURE est refusée (`403 feature_not_allowed`) ; la lecture
 * et l'effacement de ses propres données restent ouverts. Le runtime n'a aucune route d'écriture (runtimeInternal/memory.ts).
 */
export function createAiMemoryRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const send = (res: Response, code: MemoryErrorCode, nextMkVersion?: number) =>
        void res.status(MEMORY_ERROR_STATUS[code]).json(nextMkVersion === undefined ? { error: code } : { error: code, nextMkVersion });
    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[aiMemory] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };
    const ids = (req: Request) => ({ userId: req.user!.sub, orgId: String(req.params.orgId) });

    router.use(async (req: Request, res: Response, next: NextFunction) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            if (!req.user?.sub) return send(res, 'forbidden');
            const { userId, orgId } = ids(req);
            const ctx = await makeCtx(deps);
            const member = await ctx.db.orgMember.findFirst({ where: { organizationId: orgId, userId }, select: { id: true } });
            if (!member) return send(res, 'forbidden');
            next();
        } catch (error) {
            fail(res, 'garde', error);
        }
    });

    router.get('/key', async (req, res) => {
        try {
            const { userId, orgId } = ids(req);
            const r = await getKey(await makeCtx(deps), userId, orgId);
            if (!r.ok) return send(res, r.code, r.nextMkVersion);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /key', error);
        }
    });

    router.post('/key', async (req, res) => {
        try {
            const body = memoryKeyBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            const r = await createKey(await makeCtx(deps), userId, orgId, body.data);
            if (!r.ok) return send(res, r.code, r.nextMkVersion);
            res.status(201).json(r.value);
        } catch (error) {
            fail(res, 'POST /key', error);
        }
    });

    router.get('/entries', async (req, res) => {
        try {
            const cursor = memoryCursorSchema.safeParse(typeof req.query.cursor === 'string' ? req.query.cursor : undefined);
            if (!cursor.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            res.json(await listEntries(await makeCtx(deps), userId, orgId, cursor.data));
        } catch (error) {
            fail(res, 'GET /entries', error);
        }
    });

    router.put('/entries/:id', async (req, res) => {
        try {
            const entryId = String(req.params.id);
            if (!ENTRY_ID_PATTERN.test(entryId)) return send(res, 'invalid_body');
            const body = memoryEntryBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            const r = await putEntry(await makeCtx(deps), userId, orgId, entryId, body.data);
            if (!r.ok) return send(res, r.code);
            res.status(r.value.created ? 201 : 200).json({ expiresAt: r.value.expiresAt });
        } catch (error) {
            fail(res, 'PUT /entries/:id', error);
        }
    });

    router.post('/entries/:id/keep', async (req, res) => {
        try {
            const entryId = String(req.params.id);
            if (!ENTRY_ID_PATTERN.test(entryId)) return send(res, 'not_found');
            const { userId, orgId } = ids(req);
            const r = await keepEntry(await makeCtx(deps), userId, orgId, entryId);
            if (!r.ok) return send(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'POST /entries/:id/keep', error);
        }
    });

    router.delete('/entries/:id', async (req, res) => {
        try {
            const entryId = String(req.params.id);
            if (!ENTRY_ID_PATTERN.test(entryId)) return send(res, 'not_found');
            const { userId, orgId } = ids(req);
            await deleteEntry(await makeCtx(deps), userId, orgId, entryId);
            res.status(204).end();
        } catch (error) {
            fail(res, 'DELETE /entries/:id', error);
        }
    });

    router.get('/settings', async (req, res) => {
        try {
            const ctx = await makeCtx(deps);
            res.json({ enabled: await isMemoryEnabledFor(ctx.db, ids(req).userId) });
        } catch (error) {
            fail(res, 'GET /settings', error);
        }
    });

    router.put('/settings', async (req, res) => {
        try {
            const body = memorySettingsBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            res.json(await setMemoryEnabled(await makeCtx(deps), ids(req).userId, body.data.enabled));
        } catch (error) {
            fail(res, 'PUT /settings', error);
        }
    });

    router.delete('/', async (req, res) => {
        try {
            const { userId, orgId } = ids(req);
            await deleteAll(await makeCtx(deps), userId, orgId);
            res.status(204).end();
        } catch (error) {
            fail(res, 'DELETE /', error);
        }
    });

    return router;
}

export default createAiMemoryRouter();

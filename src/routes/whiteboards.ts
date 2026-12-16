import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { errorTag, makeCtx } from '@/services/aiRuntime/conversationResult.js';
import {
    BOARD_ID_PATTERN,
    WHITEBOARD_BODY_LIMIT,
    WHITEBOARD_ERROR_STATUS,
    boardCursorSchema,
    createBoardBodySchema,
    patchBoardBodySchema,
    putSceneBodySchema,
    whiteboardKeyBodySchema,
    type WhiteboardErrorCode,
} from '@/services/whiteboards/whiteboardContract.js';
import {
    createBoard, createKey, deleteBoard, getBoard, getKey, listBoards, putScene, renameBoard,
} from '@/services/whiteboards/whiteboardService.js';

/**
 * Tableaux blancs personnels, montés sur `/api/orgs/:orgId/whiteboards` AVANT le parseur JSON global (1 Mo) : une
 * scène chiffrée peut peser jusqu'à ≈ 27 Mo. Membre de l'org, SES tableaux seulement : `userId` vient du jeton.
 * `Cache-Control: no-store` ; titres, scènes et clés ne sont jamais journalisés.
 *
 *   GET    /key            → { wkVersion, encryptedKey } · 404 key_missing
 *   POST   /key            { wkVersion, encryptedKey } → 201 { wkVersion } · 409 key_exists | key_stale
 *   GET    /?cursor        → { boards: [{ id, wkVersion, title, sceneBytes, revision, createdAt, updatedAt }], next }
 *   POST   /               { id, wkVersion, title, scene } → 201 résumé · 409 board_exists | too_many_boards | key_stale
 *   GET    /:id            → résumé + scene · 404
 *   PUT    /:id            { wkVersion, scene, expectedRevision } → { revision, updatedAt } · 409 { error: board_changed, revision }
 *   PATCH  /:id            { wkVersion, title } → { updatedAt } · 404
 *   DELETE /:id            → 204
 */
export function createWhiteboardsRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const send = (res: Response, code: WhiteboardErrorCode, revision?: number) =>
        void res.status(WHITEBOARD_ERROR_STATUS[code]).json(revision === undefined ? { error: code } : { error: code, revision });
    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[whiteboards] ${route}:`, errorTag(error));
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };
    const ids = (req: Request) => ({ userId: req.user!.sub, orgId: String(req.params.orgId) });
    const boardId = (req: Request): string | null => {
        const id = String(req.params.id);
        return BOARD_ID_PATTERN.test(id) ? id : null;
    };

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
    // Après la garde : un non-membre ne fait jamais lire 30 Mo au serveur.
    router.use(express.json({ limit: WHITEBOARD_BODY_LIMIT }));
    router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
        if (!error) return next();
        const status = (error as { status?: unknown }).status;
        if (status === 413) return void res.status(413).json({ error: 'too_large' });
        send(res, 'invalid_body');
    });

    router.get('/key', async (req, res) => {
        try {
            const { userId, orgId } = ids(req);
            const r = await getKey(await makeCtx(deps), userId, orgId);
            if (!r.ok) return send(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /key', error);
        }
    });

    router.post('/key', async (req, res) => {
        try {
            const body = whiteboardKeyBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            const r = await createKey(await makeCtx(deps), userId, orgId, body.data);
            if (!r.ok) return send(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            fail(res, 'POST /key', error);
        }
    });

    router.get('/', async (req, res) => {
        try {
            let cursor: { updatedAt: Date; id: string } | undefined;
            if (req.query.cursor !== undefined) {
                const c = boardCursorSchema.safeParse(req.query.cursor);
                if (!c.success) return send(res, 'invalid_body');
                const [at, id] = c.data.split('|') as [string, string];
                const updatedAt = new Date(at);
                if (Number.isNaN(updatedAt.getTime())) return send(res, 'invalid_body');
                cursor = { updatedAt, id };
            }
            const { userId, orgId } = ids(req);
            res.json(await listBoards(await makeCtx(deps), userId, orgId, cursor));
        } catch (error) {
            fail(res, 'GET /', error);
        }
    });

    router.post('/', async (req, res) => {
        try {
            const body = createBoardBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            const r = await createBoard(await makeCtx(deps), userId, orgId, body.data);
            if (!r.ok) return send(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            fail(res, 'POST /', error);
        }
    });

    router.get('/:id', async (req, res) => {
        try {
            const id = boardId(req);
            if (!id) return send(res, 'not_found');
            const { userId, orgId } = ids(req);
            const r = await getBoard(await makeCtx(deps), userId, orgId, id);
            if (!r.ok) return send(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'GET /:id', error);
        }
    });

    router.put('/:id', async (req, res) => {
        try {
            const id = boardId(req);
            if (!id) return send(res, 'not_found');
            const body = putSceneBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            const r = await putScene(await makeCtx(deps), userId, orgId, id, body.data);
            if (!r.ok) return send(res, r.code, r.revision);
            res.json(r.value);
        } catch (error) {
            fail(res, 'PUT /:id', error);
        }
    });

    router.patch('/:id', async (req, res) => {
        try {
            const id = boardId(req);
            if (!id) return send(res, 'not_found');
            const body = patchBoardBodySchema.safeParse(req.body);
            if (!body.success) return send(res, 'invalid_body');
            const { userId, orgId } = ids(req);
            const r = await renameBoard(await makeCtx(deps), userId, orgId, id, body.data);
            if (!r.ok) return send(res, r.code);
            res.json(r.value);
        } catch (error) {
            fail(res, 'PATCH /:id', error);
        }
    });

    router.delete('/:id', async (req, res) => {
        try {
            const id = boardId(req);
            if (!id) return void res.status(204).end();
            const { userId, orgId } = ids(req);
            await deleteBoard(await makeCtx(deps), userId, orgId, id);
            res.status(204).end();
        } catch (error) {
            fail(res, 'DELETE /:id', error);
        }
    });

    return router;
}

export default createWhiteboardsRouter();

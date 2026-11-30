import { Router, type Request, type Response } from 'express';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { z } from 'zod';
import { getRuntimeContext, getSessionAuthorization, sendRuntimeError } from '@/services/aiRuntime/runtimeAuthContract.js';
import { defaultConversationDeps, type ConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx, sendL03Error } from '@/services/aiRuntime/conversationResult.js';
import { loadAuthorizedConversation } from '@/services/aiRuntime/conversationLease.js';
import {
    createRuntimeThread,
    listMemberKeys,
    listSpaceMemberKeysForRuntime,
    openRuntimeUpload,
    postRuntimeThreadEnvelope,
    reposeRuntimeThreadEnvelope,
    runtimeReposeEnvelopeSchema,
    readThreadMessages,
    readKeyChain,
    readWorkspaceSearchIndex,
    runtimeCreateThreadSchema,
    runtimeThreadEnvelopeSchema,
    runtimeUploadSchema,
} from '@/services/aiRuntime/conversationE2ee.js';
import { listPendingEnvelopeResets } from '@/services/aiRuntime/threadEnvelopeReset.js';
import {
    addRuntimeThreadMembers,
    editRuntimeThreadMessage,
    postRuntimeThreadMessage,
    readRuntimeMessage,
    runtimeAddMembersSchema,
    runtimeEditMessageSchema,
    runtimeSendMessageSchema,
} from '@/services/aiRuntime/runtimeMessages.js';
import { openRuntimeFileDownload, runtimeFileDownloadSchema } from '@/services/aiRuntime/runtimeFiles.js';
import { ID_PATTERN } from '@/services/aiRuntime/conversationValidation.js';

/**
 * Canal interne `/api/runtime/v1` — Données E2EE de l'org dans le périmètre de la délégation (04 §4.3).
 * Jamais de DM, de support ni d'autre org : ces routes n'existent pas.
 *
 * Toutes S+A : second verrou de L02, puis contrôle métier de l'autorisation, puis contrôles de
 * périmètre (conversationE2ee.ts).
 *
 *   GET    /e2ee/threads/:threadId/messages                 S+A  messages chiffrés d'un salon (?before=|after=<messageId>&limit=≤100)
 *   GET    /e2ee/key-chain/:kind/:ref?from=&limit=          S+A  maillons skc1 d'un salon ou d'un espace (rotation des clés, L21c)
 *   GET    /e2ee/messages/:messageId                        S+A  un message et ses réponses (?limit=0..50), authoredByRuntime (L15-rt)
 *   POST   /e2ee/threads/:threadId/messages                 S+A  message m3 rt1: d'une action de plan (mode autonome, L15-rt)
 *   PATCH  /e2ee/messages/:messageId                        S+A  révision rt1: d'un message de l'agent autonome (L15-rt)
 *   POST   /e2ee/threads/:threadId/members                  S+A  accès à un salon privé, clés scellées par le worker (L15-rt)
 *   GET    /e2ee/search-index/workspace/:workspaceId        S+A  index chiffrés, sans threadKeys
 *   GET    /e2ee/members/keys                               S+A  clés publiques des membres de l'org
 *   GET    /e2ee/members/keys?spaceId=<id>                  S+A  … des membres d'un espace visible du délégant (Q23 b, L03d)
 *   POST   /e2ee/threads                                    S+A  créer un salon (outil create_thread, L03b)
 *   POST   /e2ee/threads/:threadId/key-envelope             S+A  poser l'enveloppe rt1 du salon créé (Q11 = B, L03c)
 *   POST   /e2ee/threads/:threadId/key-envelope/repose      S    reposer l'enveloppe rt1 après une réinitialisation (Q21, L03d)
 *   GET    /e2ee/threads/envelope-resets?limit=&cursor=     S    réinitialisations rt1 en attente de nouvelle pose (PC31, L03f)
 *   POST   /e2ee/cdn/uploads                                S+A  ouvrir un envoi CDN (outil create_file, L03b)
 *   POST   /e2ee/files/:fileId/download                     S+A  ticket CDN `down` (60 s) d'un fichier d'espace ≤ 256 Kio (relais CDN, L15-cdn)
 *
 * Les deux routes d'écriture réutilisent EXACTEMENT les services des routes HTTP de l'utilisateur
 * (threadCreationService.createThread, cdnTransfers.openCreateTransfer) avec l'utilisateur de
 * l'autorisation ; elles exigent le bail courant (`leaseEpoch`) et la politique D5 de l'org.
 * Réponses : 201 `Thread` (même forme que `POST /api/threads/…`) ; 201 `{ tid, fileId, cdnUrl,
 * ticket, expiresAt, size, partSize, partCount }` (même forme que `POST /api/cdn/transfers/uploads`).
 */

const messagesQuerySchema = z.object({
    before: z.string().regex(ID_PATTERN).optional(),
    after: z.string().regex(ID_PATTERN).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
});

const keyChainQuerySchema = z.object({
    from: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(100),
}).strict();

const messageQuerySchema = z.object({ limit: z.coerce.number().int().min(0).max(50).optional() }).strict();

const envelopeResetsQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(500).default(100),
    cursor: z.string().min(1).max(512).optional(),
}).strict();

const membersKeysQuerySchema = z.object({ spaceId: z.string().regex(ID_PATTERN).optional() }).strict();

export function createRuntimeE2eeRouter(deps: ConversationDeps = defaultConversationDeps): Router {
    const router = Router({ mergeParams: true });

    const authorize = async (req: Request, res: Response) => {
        const ctx = await makeCtx(deps);
        const conv = await loadAuthorizedConversation(ctx, getRuntimeContext(req), getSessionAuthorization(req));
        if (!conv.ok) {
            sendL03Error(res, conv.code);
            return null;
        }
        return { ctx, conv: conv.value };
    };

    router.get('/e2ee/threads/:threadId/messages', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const threadId = String(req.params.threadId);
            const query = messagesQuerySchema.safeParse(req.query);
            if (!ID_PATTERN.test(threadId) || !query.success) return sendRuntimeError(res, 'invalid_body');
            const r = await readThreadMessages(a.ctx, a.conv, threadId, query.data.before, query.data.limit ?? 50, query.data.after);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/threads/:threadId/messages:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // L21c (docs/plan/14 §7) : maillons de la chaîne de clés, ouverts par le superviseur depuis la délégation du propriétaire.
    router.get('/e2ee/key-chain/:kind/:ref', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const kind = String(req.params.kind);
            const ref = String(req.params.ref);
            const query = keyChainQuerySchema.safeParse(req.query);
            if ((kind !== 'thread' && kind !== 'space') || !ID_PATTERN.test(ref) || !query.success) return sendRuntimeError(res, 'invalid_body');
            const r = await readKeyChain(a.ctx, a.conv, kind, ref, query.data.from, query.data.limit);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/key-chain/:kind/:ref:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // L15-rt : écritures de messages et de membres d'une action de plan d'agent (12 §4.2, §8.4 point 6, §10.7).
    router.post('/e2ee/threads/:threadId/messages', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const threadId = String(req.params.threadId);
            const body = runtimeSendMessageSchema.safeParse(rt.body);
            if (!ID_PATTERN.test(threadId) || !body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await postRuntimeThreadMessage({ ctx: a.ctx, conv: a.conv, runtimeId: rt.runtimeId }, threadId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/threads/:threadId/messages:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.patch('/e2ee/messages/:messageId', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const messageId = String(req.params.messageId);
            const body = runtimeEditMessageSchema.safeParse(rt.body);
            if (!ID_PATTERN.test(messageId) || !body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await editRuntimeThreadMessage({ ctx: a.ctx, conv: a.conv, runtimeId: rt.runtimeId }, messageId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] PATCH /e2ee/messages/:messageId:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/e2ee/threads/:threadId/members', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const threadId = String(req.params.threadId);
            const body = runtimeAddMembersSchema.safeParse(rt.body);
            if (!ID_PATTERN.test(threadId) || !body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await addRuntimeThreadMembers({ ctx: a.ctx, conv: a.conv, runtimeId: rt.runtimeId }, threadId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/threads/:threadId/members:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/e2ee/messages/:messageId', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const messageId = String(req.params.messageId);
            const query = messageQuerySchema.safeParse(req.query);
            if (!ID_PATTERN.test(messageId) || !query.success) return sendRuntimeError(res, 'invalid_body');
            const r = await readRuntimeMessage({ ctx: a.ctx, conv: a.conv, runtimeId: rt.runtimeId }, messageId, query.data.limit ?? 20);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/messages/:messageId:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/e2ee/search-index/workspace/:workspaceId', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const workspaceId = String(req.params.workspaceId);
            if (!ID_PATTERN.test(workspaceId)) return sendRuntimeError(res, 'invalid_body');
            const r = await readWorkspaceSearchIndex(a.ctx, a.conv, workspaceId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/search-index/workspace/:workspaceId:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.get('/e2ee/members/keys', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const query = membersKeysQuerySchema.safeParse(req.query);
            if (!query.success) return sendRuntimeError(res, 'invalid_body');
            if (query.data.spaceId === undefined) return res.json({ members: await listMemberKeys(a.ctx, a.conv.session.orgId) });
            const r = await listSpaceMemberKeysForRuntime(a.ctx, a.conv, query.data.spaceId);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json({ members: r.value });
        } catch (error) {
            console.error('[runtime] GET /e2ee/members/keys:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/e2ee/threads', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const body = runtimeCreateThreadSchema.safeParse(rt.body);
            if (!body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await createRuntimeThread(a.ctx, a.conv, rt.runtimeId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/threads:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // Enveloppe rt1 (03 §10) posée une seule fois après la création du salon (00 §6 Q11 = B).
    router.post('/e2ee/threads/:threadId/key-envelope', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const threadId = String(req.params.threadId);
            const body = runtimeThreadEnvelopeSchema.safeParse(rt.body);
            if (!ID_PATTERN.test(threadId) || !body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await postRuntimeThreadEnvelope(a.ctx, a.conv, rt.runtimeId, threadId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/threads/:threadId/key-envelope:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // Q21 (relecture I2) : S seule — ni autorisation de session, ni bail, ni D5 (reposeRuntimeThreadEnvelope).
    router.post('/e2ee/threads/:threadId/key-envelope/repose', async (req: Request, res: Response) => {
        try {
            const rt = getRuntimeContext(req);
            const threadId = String(req.params.threadId);
            const body = runtimeReposeEnvelopeSchema.safeParse(rt.body);
            if (!ID_PATTERN.test(threadId) || !body.success) return sendRuntimeError(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const r = await reposeRuntimeThreadEnvelope(ctx, rt, threadId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/threads/:threadId/key-envelope/repose:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // PC31 (L03f) : S seule, comme la repose. Déclarée avant toute route `/e2ee/threads/:threadId/…`.
    router.get('/e2ee/threads/envelope-resets', async (req: Request, res: Response) => {
        try {
            const rt = getRuntimeContext(req);
            const query = envelopeResetsQuerySchema.safeParse(req.query);
            if (!query.success) return sendRuntimeError(res, 'invalid_body');
            const ctx = await makeCtx(deps);
            const r = await listPendingEnvelopeResets(ctx, rt, query.data.limit, query.data.cursor);
            if (!r.ok) return sendL03Error(res, r.code);
            res.json(r.value);
        } catch (error) {
            console.error('[runtime] GET /e2ee/threads/envelope-resets:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    router.post('/e2ee/cdn/uploads', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const body = runtimeUploadSchema.safeParse(rt.body);
            if (!body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await openRuntimeUpload(a.ctx, a.conv, rt.runtimeId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(201).json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/cdn/uploads:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    // Relais CDN, étape 2 (10 §4.3) : ticket de téléchargement d'un fichier d'espace ; le contenu ne passe pas par l'API.
    router.post('/e2ee/files/:fileId/download', deps.sessionAuthorization, async (req: Request, res: Response) => {
        try {
            const a = await authorize(req, res);
            if (!a) return;
            const rt = getRuntimeContext(req);
            const fileId = String(req.params.fileId);
            const body = runtimeFileDownloadSchema.safeParse(rt.body);
            if (!ID_PATTERN.test(fileId) || !body.success) return sendRuntimeError(res, 'invalid_body');
            const r = await openRuntimeFileDownload(a.ctx, a.conv, rt.runtimeId, fileId, body.data);
            if (!r.ok) return sendL03Error(res, r.code);
            res.status(200).json(r.value);
        } catch (error) {
            console.error('[runtime] POST /e2ee/files/:fileId/download:', errorTag(error));
            res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createRuntimeE2eeRouter();

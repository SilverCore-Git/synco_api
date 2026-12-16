import { Router, type Request, type Response } from 'express';
import type { ZodType } from 'zod';
import { defaultTranscriptDeps } from '@/services/callTranscripts/callTranscriptDeps.js';
import {
    consentBodySchema,
    finalizeBodySchema,
    folderBodySchema,
    listQuerySchema,
    presenceBodySchema,
    segmentBodySchema,
    segmentsQuerySchema,
    TRANSCRIPT_ERROR_STATUS,
    type TranscriptErrorCode,
} from '@/services/callTranscripts/callTranscriptContract.js';
import {
    claimFinalizer,
    createTranscriptFolder,
    finalizeTranscript,
    getTranscriptState,
    listSegments,
    listTranscripts,
    postSegment,
    setConsent,
    setPaused,
    setPresence,
    startTranscription,
    stopTranscription,
    type TranscriptDeps,
    type TxResult,
} from '@/services/callTranscripts/callTranscriptService.js';

/**
 * Transcription des appels vocaux, montée sur `/api/orgs/:orgId/threads/:threadId/call-transcriptions`
 * (CALL_TRANSCRIPTION_FEATURE.md §4). Tout est réservé à qui a accès au salon ; `userId` vient du jeton, jamais du corps.
 *
 *   POST   /                       { keyVersion } → 201 état · 409 transcription_active | thread_not_encrypted | key_rotated…
 *   GET    /?before                → { transcriptions: […], next }  (celles dont on est participant)
 *   GET    /:id                    → état et participants
 *   POST   /:id/stop               → 200 état (auteur du démarrage ou gestionnaire du salon)
 *   POST   /:id/pause | /:id/resume → 200 état · 409 transcription_paused | transcription_not_paused (mêmes droits que l'arrêt)
 *   POST   /:id/consent            { accepted?, deviceUnable? } → { consent, deviceUnable }
 *   POST   /:id/presence           { present } → { stopped }
 *   POST   /:id/segments           { seq, keyVersion, ciphertext, speakerUserId? } → 201 · 403 consent_required | speaker_mismatch
 *   GET    /:id/segments?after&limit → { segments, next } (500 au plus)
 *   POST   /:id/finalizer          → { leaseUntil } · 409 lease_held
 *   POST   /:id/folder             { parentId, name, keyVersion } → 201 | 200 { folderId } (finaliseur, bail valide ; droits posés à la création)
 *   POST   /:id/finalize           { folderId, keyVersion } → { folderId } · 409 folder_invalid | key_rotated…
 */
export function createCallTranscriptionsRouter(deps: TranscriptDeps = defaultTranscriptDeps): Router {
    const router = Router({ mergeParams: true });

    const send = (res: Response, code: TranscriptErrorCode) => void res.status(TRANSCRIPT_ERROR_STATUS[code]).json({ error: code });
    const fail = (res: Response, route: string, error: unknown) => {
        console.error(`[call-transcriptions] ${route} :`, error instanceof Error ? error.name : 'erreur');
        if (!res.headersSent) res.status(500).json({ error: 'internal' });
    };
    const ids = (req: Request) => ({ userId: req.user?.sub ?? '', orgId: String(req.params.orgId), threadId: String(req.params.threadId) });
    const withId = (req: Request) => ({ ...ids(req), transcriptId: String(req.params.id) });
    const parse = <T>(schema: ZodType<T>, value: unknown): T | null => {
        const r = schema.safeParse(value);
        return r.success ? r.data : null;
    };
    const reply = <T>(res: Response, r: TxResult<T>, status = 200) => (r.ok ? void res.status(status).json(r.value) : send(res, r.code));

    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!req.user?.sub) return send(res, 'forbidden');
        next();
    });

    router.post('/', async (req, res) => {
        try {
            reply(res, await startTranscription(deps, { ...ids(req), body: req.body }), 201);
        } catch (e) {
            fail(res, 'POST /', e);
        }
    });

    router.get('/', async (req, res) => {
        try {
            const q = parse(listQuerySchema, req.query);
            if (!q) return send(res, 'invalid_body');
            const r = await listTranscripts(deps, { ...ids(req), before: q.before });
            reply(res, r.ok ? { ok: true, value: { transcriptions: r.value.transcripts, next: r.value.next } } : r);
        } catch (e) {
            fail(res, 'GET /', e);
        }
    });

    router.get('/:id', async (req, res) => {
        try {
            reply(res, await getTranscriptState(deps, withId(req)));
        } catch (e) {
            fail(res, 'GET /:id', e);
        }
    });

    router.post('/:id/stop', async (req, res) => {
        try {
            reply(res, await stopTranscription(deps, withId(req)));
        } catch (e) {
            fail(res, 'POST /:id/stop', e);
        }
    });

    for (const [path, paused] of [['pause', true], ['resume', false]] as const) {
        router.post(`/:id/${path}`, async (req, res) => {
            try {
                reply(res, await setPaused(deps, { ...withId(req), paused }));
            } catch (e) {
                fail(res, `POST /:id/${path}`, e);
            }
        });
    }

    router.post('/:id/consent', async (req, res) => {
        try {
            const body = parse(consentBodySchema, req.body);
            if (!body) return send(res, 'invalid_body');
            reply(res, await setConsent(deps, { ...withId(req), accepted: body.accepted, deviceUnable: body.deviceUnable }));
        } catch (e) {
            fail(res, 'POST /:id/consent', e);
        }
    });

    router.post('/:id/presence', async (req, res) => {
        try {
            const body = parse(presenceBodySchema, req.body);
            if (!body) return send(res, 'invalid_body');
            reply(res, await setPresence(deps, { ...withId(req), present: body.present }));
        } catch (e) {
            fail(res, 'POST /:id/presence', e);
        }
    });

    router.post('/:id/segments', async (req, res) => {
        try {
            const body = parse(segmentBodySchema, req.body);
            if (!body) return send(res, 'invalid_body');
            const r = await postSegment(deps, { ...withId(req), ...body });
            reply(res, r, r.ok && r.value.duplicate ? 200 : 201);
        } catch (e) {
            fail(res, 'POST /:id/segments', e);
        }
    });

    router.get('/:id/segments', async (req, res) => {
        try {
            const q = parse(segmentsQuerySchema, req.query);
            if (!q) return send(res, 'invalid_body');
            reply(res, await listSegments(deps, { ...withId(req), after: q.after, limit: q.limit }));
        } catch (e) {
            fail(res, 'GET /:id/segments', e);
        }
    });

    router.post('/:id/finalizer', async (req, res) => {
        try {
            reply(res, await claimFinalizer(deps, withId(req)));
        } catch (e) {
            fail(res, 'POST /:id/finalizer', e);
        }
    });

    router.post('/:id/folder', async (req, res) => {
        try {
            const body = parse(folderBodySchema, req.body);
            if (!body) return send(res, 'invalid_body');
            const r = await createTranscriptFolder(deps, { ...withId(req), parentId: body.parentId, name: body.name, keyVersion: body.keyVersion });
            if (!r.ok) return send(res, r.code);
            res.status(r.value.created ? 201 : 200).json({ folderId: r.value.folderId });
        } catch (e) {
            fail(res, 'POST /:id/folder', e);
        }
    });

    router.post('/:id/finalize', async (req, res) => {
        try {
            const body = parse(finalizeBodySchema, req.body);
            if (!body) return send(res, 'invalid_body');
            reply(res, await finalizeTranscript(deps, { ...withId(req), folderId: body.folderId, keyVersion: body.keyVersion }));
        } catch (e) {
            fail(res, 'POST /:id/finalize', e);
        }
    });

    return router;
}

export default createCallTranscriptionsRouter();

import { Router, Request, Response } from 'express';
import express from 'express';
import * as path from 'path';
import { z } from 'zod';
import { io } from '@/websocket/ws.js';
import { fileManager } from './FileManager.js';
import { resolveUploadTarget, detectSafeMimeType } from './uploadTarget.js';
import { reserveStorage } from './storageQuota.js';
import { UploadSessionStore, UploadSessionError, MAX_SESSIONS_PER_USER, UploadSession } from './uploadSessions.js';

/**
 * API d'upload par morceaux (montée sous /cdn/uploads) :
 *
 *   POST   /                       ouvre une session (contrôles d'accès + quota réservé)
 *   PUT    /:uploadId/parts/:index corps brut = une part, écrite à son offset
 *   GET    /:uploadId              parts déjà reçues (reprise)
 *   POST   /:uploadId/complete     finalise : déplacement dans le stockage + métadonnées
 *   DELETE /:uploadId              abandon
 */

// Le quota est réservé dès l'ouverture de session, avant tout octet reçu :
// la limite par fichier peut donc être bien plus haute que celle de
// POST /upload (dont le fichier est écrit en entier avant contrôle du quota).
const MAX_CHUNKED_UPLOAD_BYTES = process.env.CDN_MAX_CHUNKED_UPLOAD_BYTES
    ? Number(process.env.CDN_MAX_CHUNKED_UPLOAD_BYTES)
    : 10 * 1024 * 1024 * 1024;

export const uploadSessions = new UploadSessionStore(path.join(fileManager.getStorageDir(), '.uploads'));
uploadSessions.startSweeper();

const optionalId = z.string().min(1).max(64).optional();

const initSchema = z.object({
    orgId: z.string().min(1).max(64),
    workspaceId: optionalId,
    messageId: optionalId,
    dmMessageId: optionalId,
    folderId: optionalId,
    taskId: optionalId,
    fileName: z.string().min(1).max(255),
    mimeType: z.string().max(255).optional(),
    size: z.number().int().nonnegative(),
    partSize: z.number().int().positive(),
    isE2EE: z.boolean(),
    encryptedFileKey: z.string().max(4096).optional(),
    keyVersion: z.number().int().positive().optional(),
    iv: z.string().max(512).optional(),
}).strict().refine(
    (b) => !b.isE2EE || (!!b.encryptedFileKey && !!b.iv),
    { message: 'encryptedFileKey et iv sont requis pour un fichier E2EE' }
);

const sendError = (res: Response, error: unknown, context: string) => {
    if (error instanceof UploadSessionError) {
        res.status(error.status).json({ error: error.message });
        return;
    }
    console.error(`[UploadSessions] ${context}:`, error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal error.' });
};

const serializeSession = (session: UploadSession) => ({
    uploadId: session.id,
    size: session.size,
    partSize: session.partSize,
    partCount: session.partCount,
    receivedParts: uploadSessions.receivedParts(session),
});

const router = Router();

router.post('/', express.json({ limit: '64kb' }), async (req: Request, res: Response): Promise<void> => {
    try {
        const ownerId = req.user!.sub;

        const parsed = initSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid upload payload' });
            return;
        }
        const body = parsed.data;

        UploadSessionStore.validateGeometry(body.size, body.partSize, MAX_CHUNKED_UPLOAD_BYTES);

        if (uploadSessions.countForUser(ownerId) >= MAX_SESSIONS_PER_USER) {
            res.status(429).json({ error: 'Trop d\'envois simultanés, patientez.' });
            return;
        }

        const target = await resolveUploadTarget(ownerId, body);
        if (!target.ok) {
            res.status(target.status).json({ error: target.error });
            return;
        }

        const release = await reserveStorage(body.orgId, target.maxStorage, BigInt(body.size));
        if (!release) {
            res.status(403).json({ error: 'Limite de stockage atteinte pour cette organisation.' });
            return;
        }

        let session: UploadSession;
        try {
            session = await uploadSessions.create({ ...body, ownerId }, release);
        } catch (error) {
            release();
            throw error;
        }

        res.status(201).json(serializeSession(session));
    } catch (error) {
        sendError(res, error, 'init');
    }
});

router.get('/:uploadId', (req: Request, res: Response): void => {
    try {
        const session = uploadSessions.get(String(req.params.uploadId), req.user!.sub);
        res.json(serializeSession(session));
    } catch (error) {
        sendError(res, error, 'status');
    }
});

router.put('/:uploadId/parts/:index', async (req: Request, res: Response): Promise<void> => {
    try {
        const session = uploadSessions.get(String(req.params.uploadId), req.user!.sub);
        const index = Number(req.params.index);
        const declared = req.headers['content-length'];
        await uploadSessions.writePart(session, index, req, declared !== undefined ? Number(declared) : undefined);
        res.status(204).end();
    } catch (error) {
        sendError(res, error, 'part');
    }
});

router.post('/:uploadId/complete', async (req: Request, res: Response): Promise<void> => {
    let session: UploadSession | null = null;
    try {
        const ownerId = req.user!.sub;
        session = uploadSessions.get(String(req.params.uploadId), ownerId);
        uploadSessions.beginComplete(session);

        // Les droits ont pu changer depuis l'ouverture (parfois des heures
        // pour un gros fichier) : ils sont revérifiés avant publication.
        const target = await resolveUploadTarget(ownerId, session);
        if (!target.ok) {
            await uploadSessions.abort(session);
            res.status(target.status).json({ error: target.error });
            return;
        }

        const { mimeType, forceDownload } = await detectSafeMimeType(session.dataPath, session.mimeType, session.isE2EE);

        // storeFile déplace dataPath dans le stockage (rename) ; finish()
        // ne fait ensuite que libérer la réservation et la session.
        const metadata = await fileManager.storeFile(session.dataPath, session.fileName, mimeType, {
            ownerId,
            orgId: session.orgId,
            workspaceId: session.workspaceId,
            messageId: session.messageId,
            dmMessageId: session.dmMessageId,
            folderId: session.taskId ? target.taskAttachmentFolderId : session.folderId,
            taskId: session.taskId,
            isE2EE: session.isE2EE,
            encryptedFileKey: session.encryptedFileKey,
            keyVersion: session.keyVersion,
            iv: session.iv,
            forceDownload,
        });

        await uploadSessions.finish(session);

        const responseMeta = { ...metadata, size: Number(metadata.size) };
        res.status(201).json(responseMeta);

        io.to(`org:${session.orgId}`).emit('file-added', { file: responseMeta });
    } catch (error) {
        // Une finalisation interrompue (erreur disque, base...) ne peut pas
        // être reprise proprement : la session est abandonnée, le client
        // recommence l'envoi.
        if (session && session.state === 'completing') {
            await uploadSessions.abort(session).catch(() => {});
        }
        sendError(res, error, 'complete');
    }
});

router.delete('/:uploadId', async (req: Request, res: Response): Promise<void> => {
    try {
        const session = uploadSessions.get(String(req.params.uploadId), req.user!.sub);
        await uploadSessions.abort(session);
        res.status(204).end();
    } catch (error) {
        sendError(res, error, 'abort');
    }
});

export default router;

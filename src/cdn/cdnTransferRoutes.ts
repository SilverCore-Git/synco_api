import { Router, type Request, type Response } from 'express';
import express from 'express';
import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { reservePlanUploadFromRequest } from '@/services/aiRuntime/actionPlanHeader.js';
import { cancelTransfer, openCreateTransfer, openReplaceTransfer, renewTransfer, TransferError } from './cdnTransfers.js';

/**
 * Transferts vers synco_cdn (montés sous /api/cdn/transfers) :
 *
 *   POST   /uploads                  nouveau fichier : droits, quota, ticket
 *   POST   /uploads/replace/:fileId  nouveau contenu d'un fichier existant
 *   POST   /uploads/:tid/renew       nouveau ticket (droits revérifiés)
 *   DELETE /uploads/:tid             abandon
 *
 * Réponse d'ouverture : { tid, fileId, cdnUrl, ticket, expiresAt, size,
 * partSize, partCount }. Le client envoie ensuite les parts au CDN avec le
 * ticket ; la finalisation (CDN → API) renvoie les métadonnées du fichier.
 */

const optionalId = z.string().min(1).max(64).optional();

const contentSchema = {
    size: z.number().int().nonnegative(),
    partSize: z.number().int().positive(),
    mimeType: z.string().max(255).optional(),
    encryptedFileKey: z.string().min(1).max(4096),
    keyVersion: z.number().int().positive(),
    iv: z.string().min(1).max(128),
};

const optionalChannel = z.enum(['PUBLIC', 'INTERNAL']).optional();

// orgId est requis pour toute destination "classique", mais absent pour une
// pièce jointe de ticket de support (SUPPORT_FEATURE.md §2.3/§6) : ce
// conteneur n'appartient à aucune organisation. La cohérence (orgId XOR
// supportTicketId) est revérifiée dans openCreateTransfer.
const createSchema = z.object({
    orgId: z.string().min(1).max(64).optional(),
    workspaceId: optionalId,
    messageId: optionalId,
    dmMessageId: optionalId,
    folderId: optionalId,
    taskId: optionalId,
    // Fichier de transcription d'appel rangé dans un dossier d'espace (L19a) : DEK emballée par la clé du salon.
    threadId: optionalId,
    supportTicketId: z.string().uuid().optional(),
    supportChannel: optionalChannel,
    supportMessageId: optionalId,
    fileName: z.string().min(1).max(255),
    ...contentSchema,
}).strict();

/** `expectedBlobId` : contenu lu par le client (`baseVersion` de `file.update_text`) ; écart à la finalisation = 409. */
const replaceSchema = z.object({ ...contentSchema, expectedBlobId: z.string().min(1).max(100).optional() }).strict();

const uuid = z.string().uuid();

function sendError(res: Response, error: unknown, context: string): void {
    if (error instanceof TransferError) {
        res.status(error.status).json({ error: error.message });
        return;
    }
    console.error(`[CdnTransfers] ${context} :`, error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal error.' });
}

const router = Router();
const json = express.json({ limit: '64kb' });

router.post('/uploads', json, async (req: Request, res: Response): Promise<void> => {
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Invalid upload payload' });
        return;
    }
    try {
        const ticket = await openCreateTransfer(req.user!.sub, parsed.data);
        // Plan d'action (12 §8.5) : `fileId` réservé sur l'action si X-Synco-Plan est présent ; la sortie n'est enregistrée qu'à la finalisation de l'envoi.
        await reservePlanUploadFromRequest(req, { id: ticket.fileId, spaceId: parsed.data.workspaceId }, parsed.data.orgId);
        res.status(201).json(ticket);
    } catch (error) {
        sendError(res, error, 'ouverture');
    }
});

router.post('/uploads/replace/:fileId', json, async (req: Request, res: Response): Promise<void> => {
    const parsed = replaceSchema.safeParse(req.body);
    const fileId = String(req.params.fileId);
    if (!parsed.success || fileId.length > 64) {
        res.status(400).json({ error: 'Invalid upload payload' });
        return;
    }
    try {
        const ticket = await openReplaceTransfer(req.user!.sub, fileId, parsed.data);
        // Plan d'action (12 §8.5) : `fileId` réservé sur l'action ; la sortie n'est enregistrée qu'à la finalisation.
        const file = await prisma.storedFile.findUnique({ where: { id: fileId }, select: { orgId: true, workspaceId: true } });
        if (file?.orgId) await reservePlanUploadFromRequest(req, { id: fileId, spaceId: file.workspaceId ?? undefined }, file.orgId);
        res.status(201).json(ticket);
    } catch (error) {
        sendError(res, error, 'remplacement');
    }
});

router.post('/uploads/:tid/renew', async (req: Request, res: Response): Promise<void> => {
    const tid = uuid.safeParse(req.params.tid);
    if (!tid.success) {
        res.status(404).json({ error: 'Envoi introuvable' });
        return;
    }
    try {
        res.json(await renewTransfer(req.user!.sub, tid.data));
    } catch (error) {
        sendError(res, error, 'renouvellement');
    }
});

router.delete('/uploads/:tid', async (req: Request, res: Response): Promise<void> => {
    const tid = uuid.safeParse(req.params.tid);
    if (!tid.success) {
        res.status(404).json({ error: 'Envoi introuvable' });
        return;
    }
    try {
        await cancelTransfer(req.user!.sub, tid.data);
        res.status(204).end();
    } catch (error) {
        sendError(res, error, 'abandon');
    }
});

export default router;

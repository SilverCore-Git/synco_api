import { Router, Request, Response } from 'express';
import express from 'express';
import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { cdnConfig } from './cdnConfig.js';
import { signDownloadTicket } from './cdnTickets.js';
import cdnTransferRoutes from './cdnTransferRoutes.js';
import { canAccessStoredFile } from './fileAccess.js';
import { emitFileEvent, emitFileDeleted } from './fileEvents.js';
import { fileManager, FileNotFoundError, toFileResponse } from './FileManager.js';
import { checkRenameKey } from './renameManifest.js';
import { closeBoard } from '@/websocket/board/boardEvents.js';

/**
 * Fichiers (montés sous /api/cdn). Le contenu ne transite jamais par
 * l'API : envois et téléchargements passent par synco_cdn avec un ticket.
 *
 *   /transfers/…   ouverture et renouvellement des envois (cdnTransferRoutes.ts)
 *   GET    /meta/:id   métadonnées + ticket de téléchargement
 *   PATCH  /meta/:id   renommage, déplacement
 *   DELETE /:id        suppression
 */

const router = Router();

router.use('/transfers', cdnTransferRoutes);

router.get('/meta/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const file = await fileManager.getMetadata(String(req.params.id));

        // Permission check: must have READ access on the file AND, when it lives
        // in a space, be a member of that space (audit P7).
        if (!(await canAccessStoredFile(userId, file, 'READ'))) {
            res.status(403).json({ error: 'Forbidden: You do not have access to this file' });
            return;
        }

        // Une pièce jointe DM n'a pas de workspaceId pour retrouver sa clé :
        // on résout ici le pair (l'autre participant de la conversation) pour
        // que le client puisse récupérer la DMConversationKey.
        let dmPeerId: string | undefined;
        if (file.dmMessageId) {
            const dmMessage = await prisma.dMMessage.findUnique({
                where: { id: file.dmMessageId },
                select: { senderId: true, recipientId: true }
            });
            if (dmMessage) {
                dmPeerId = dmMessage.senderId === userId ? dmMessage.recipientId : dmMessage.senderId;
            }
        }

        // Pièce jointe d'un salon hors espace (salon d'organisation) : sa DEK
        // est emballée par la clé du salon, que le client doit pouvoir
        // retrouver.
        // Fichier de transcription d'appel (L19a) : rangé dans un espace, mais sa clé est celle du salon.
        let threadId: string | undefined = file.threadId ?? undefined;
        if (!threadId && !file.workspaceId && file.messageId) {
            const message = await prisma.message.findUnique({ where: { id: file.messageId }, select: { threadId: true } });
            threadId = message?.threadId ?? undefined;
        }

        // Ticket de téléchargement (15 min) lié à la taille et à la date de
        // modification du blob : si le contenu est remplacé entre-temps, le
        // CDN répond 409 et le client redemande ces métadonnées.
        const blob = await fileManager.statBlob(file.blobId);
        const download = blob && {
            url: `${cdnConfig().publicUrl}/v1/files/${file.blobId}`,
            ...signDownloadTicket({ fid: file.blobId, sub: userId, size: blob.size, mtimeNs: blob.mtimeNs }),
        };
        if (!blob) {
            console.error(`[CDNRoutes] blob absent du disque pour le fichier ${file.id}`);
        }

        res.status(200).json({ ...toFileResponse(file), dmPeerId, threadId, download });
    } catch (error) {
        if (!(error instanceof FileNotFoundError)) console.error('[CDNRoutes] meta :', error);
        res.status(404).json({ error: 'Métadonnées introuvables.' });
    }
});

// Strict allowlist: orgId, ownerId, hash, size, etc. must never be
// mutable by the client through this route (mass assignment, see M9).
const updateFileMetaSchema = z.object({
    originalName: z.string().min(1).max(255).optional(),
    folderId: z.string().nullable().optional(),
    // Manifeste v3 rescellé avec le nouveau nom (FC11) : seul ce segment peut changer, cf. renameManifest.ts.
    encryptedFileKey: z.string().min(1).max(4096).optional(),
}).strict();

router.patch('/meta/:id', express.json(), async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.sub;
    const id = String(req.params.id);

    try {
        const parsed = updateFileMetaSchema.safeParse(req.body.update);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid update payload' });
            return;
        }

        const file = await fileManager.getMetadata(id);
        if (file.ownerId !== userId) {
            res.status(403).json({ error: "Unauthorized" });
            return;
        }

        // Le dossier de destination doit appartenir à la même organisation :
        // sinon le fichier apparaîtrait dans le listing d'une autre.
        if (parsed.data.folderId) {
            // Un fichier de support n'a pas d'orgId (SUPPORT_FEATURE.md §2.3)
            // et n'est JAMAIS exposé au gestionnaire de fichiers : remplacer
            // `orgId: null` par `undefined` dans le where ci-dessous aurait
            // fait disparaître le filtre d'organisation (Prisma ignore un
            // champ `undefined`), et `findFirst` aurait pu retrouver le
            // dossier de N'IMPORTE QUELLE organisation — refus explicite
            // plutôt qu'un filtre affaibli.
            if (!file.orgId || file.supportMessageId || file.supportTicketId) {
                res.status(403).json({ error: 'Invalid folder' });
                return;
            }
            // Et au même espace que le fichier (P18 / audit QI7) : sinon il
            // apparaissait dans l'arborescence d'un espace confidentiel.
            const folder = await prisma.folder.findFirst({
                where: { id: parsed.data.folderId, orgId: file.orgId, workspaceId: file.workspaceId ?? null },
                select: { id: true },
            });
            if (!folder) {
                res.status(403).json({ error: 'Invalid folder' });
                return;
            }
        }

        const keyCheck = checkRenameKey(file, parsed.data);
        if (!keyCheck.ok) {
            res.status(keyCheck.status).json({ error: keyCheck.error });
            return;
        }

        // Conditionnel à la clé lue : une réécriture du contenu entre-temps change la DEK, le manifeste
        // rescellé par le client ne vaudrait plus rien.
        const updated = await fileManager.updateMetadata(id, parsed.data, parsed.data.encryptedFileKey ? file.encryptedFileKey : undefined);
        if (!updated) {
            res.status(409).json({ error: 'Le fichier a été modifié entre-temps, réessayez.' });
            return;
        }
        res.status(200).json(toFileResponse(updated));
        emitFileEvent('file-updated', updated);
    } catch (error) {
        if (!(error instanceof FileNotFoundError)) console.error('[CDNRoutes] patch meta :', error);
        res.status(404).json({ error: "Métadonnées introuvables." });
    }
});

router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const file = await fileManager.getMetadata(fileId);

        if (!(await canAccessStoredFile(req.user!.sub, file, 'DELETE'))) {
            res.status(403).json({ error: "Forbidden: You do not have permission to delete this file" });
            return;
        }

        await fileManager.deleteFile(fileId);
        res.status(200).json({ message: `Fichier ${fileId} supprimé avec succès.` });
        emitFileDeleted(fileId, file.workspaceId);
        closeBoard(fileId);
    } catch (error) {
        if (error instanceof FileNotFoundError) {
            res.status(404).json({ error: "File not found" });
            return;
        }
        res.status(500).json({ error: "Erreur lors de la suppression." });
        console.error('[CDNRoutes] delete :', error);
    }
});

export default router;

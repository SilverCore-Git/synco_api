import { Router, Request, Response } from 'express';
import express from 'express';
import multer from 'multer';
import * as fs from 'fs/promises';
import { fileManager } from './FileManager.js';
import getPermission from '@/utils/getPermission.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import path from 'path';
import { prisma } from '@/lib/prisma.js';

const tempDir = process.env?.FM_TEMP_DIR || './temp';
const __dirname = dirname(fileURLToPath(import.meta.url));

const upload = multer({
    dest: path.join(__dirname, '../../temp'),
    limits: {
        fileSize: 500 * 1024 * 1024, // 500MB max
        files: 1
    }
});

const router = Router();


router.post('/upload', upload.single('file'), async (req: Request, res: Response): Promise<void> => {

    const ownerId = req.user.sub;

    const { orgId, workspaceId, messageId, dmMessageId, folderId } = req.body;

    const perm = await getPermission(ownerId, { orgId, spaceId: workspaceId });
    if (!perm) {
        res.status(403).json({ error: "Unauthorized" });
        return;
    }

    try {

        if (!req.file) {
            res.status(400).json({ error: "Aucun fichier n'a été fourni." });
            return;
        }

        const orgInfo = await prisma.organization.findUnique({
            where: { id: orgId },
            select: { features: true, maxStorage: true }
        });

        if (!orgInfo) {
            res.status(404).json({ error: "Organisation introuvable." });
            return;
        }

        const features = (orgInfo.features as string[]) || [];
        if (!features.includes('files')) {
            res.status(403).json({ error: "Le module Fichiers n'est pas inclus dans l'abonnement de cette organisation." });
            return;
        }

        if (orgInfo.maxStorage > 0n) {
            const storageAgg = await prisma.storedFile.aggregate({
                where: { orgId },
                _sum: { size: true }
            });
            const currentStorage = storageAgg._sum.size || 0n;
            const newSize = BigInt(req.file.size);

            if ((currentStorage + newSize) > orgInfo.maxStorage) {
                res.status(403).json({ error: "Limite de stockage atteinte pour cette organisation." });
                return;
            }
        }

        // Validate MIME type
        const { fileTypeFromFile } = await import('file-type');
        const typeInfo = await fileTypeFromFile(req.file.path);
        
        const safeMimeType = typeInfo ? typeInfo.mime : req.file.mimetype;

        const metadata = await fileManager.storeFile(
            req.file.path,
            req.file.originalname,
            safeMimeType,
            {
                ownerId,
                orgId,
                workspaceId,
                messageId,
                folderId,
                dmMessageId,
            }
        );

        await fs.unlink(req.file.path).catch(console.error);

        res.status(201).json({ ...metadata, size: Number(metadata.size) });

    }
    catch (error: any) {
        console.error(`[CDNRoutes] Error during upload:`, error);
        res.status(500).json({ error: "Internal error." });
    }
    finally {

        if (req.file && req.file.path) {
            try {
                await fs.access(req.file.path);
                await fs.unlink(req.file.path);
            } catch { }
        }
    }

});

router.get('/download/:id', async (req: Request, res: Response) => {

    try {

        const fileId = String(req.params.id);
        const userId = req.user.sub;

        if (!userId) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        if (!metadata) {
            res.status(404).json({ error: "File not found" });
            return;
        }

        const perm = await getPermission(userId, { spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (!perm && metadata.ownerId !== userId) {
            res.status(403).json({ error: "Forbidden: You do not have access to this file" });
            return;
        }

        const {
            decryptedStream,
            originalName,
            mimeType,
            size
        } = await fileManager.getDownloadStream(fileId);

        const safeName = originalName.replace(/[^\w\s\-_.]/g, '_');

        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
        res.setHeader('Content-Length', size);

        decryptedStream.pipe(res);

        decryptedStream.on('error', (err) => {
            console.error("Erreur de streaming:", err);
            if (!res.headersSent) {
                res.status(500).send("Erreur pendant le téléchargement.");
            }
        });

        res.on('finish', () => {
            console.log(`Transfert terminé pour le fichier : ${fileId}`);
        });

    } catch (error: any) {
        console.error(error);
        res.status(404).json({ error: "Fichier introuvable ou erreur de clé." });
    }

});


router.get('/meta/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user.sub;
        const metadata = await fileManager.getMetadata(String(req.params.id));

        if (!metadata) {
            res.status(404).json({ error: 'Métadonnées introuvables.' });
            return;
        }

        // Permission check: must have access to the workspace/org or be the file owner
        const perm = await getPermission(userId, { spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (!perm && metadata.ownerId !== userId) {
            res.status(403).json({ error: 'Forbidden: You do not have access to this file' });
            return;
        }

        res.status(200).json(metadata);
    } catch (error: any) {
        res.status(404).json({ error: error.message || 'Métadonnées introuvables.' });
        console.error('[CDNRoutes] ' + error);
    }
});

router.patch('/meta/:id', express.json(), async (req: Request, res: Response): Promise<void> => {

    const userId = req.user.sub;
    const id = String(req.params.id);
    const update = req.body.update;

    try {

        const metadata = await fileManager.getMetadata(id);

        if (metadata.ownerId !== userId) {
            res.status(403).json({ error: "Unauthorized" });
            return;
        }

        const updatedMetadata = await fileManager.updateMetadata(id, metadata, update);
        res.status(200).json({ ...updatedMetadata, size: Number(updatedMetadata.size) });

    } catch (error: any) {
        res.status(404).json({ error: error.message || "Métadonnées introuvables." });
        console.error('[CDNRoutes] ' + error);
    }

});

router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user.sub;

        if (!userId) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        
        if (!metadata) {
            res.status(404).json({ error: "File not found" });
            return;
        }

        const perm = await getPermission(userId, { spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });

        if (!perm || (!perm.canDelete && metadata.ownerId !== userId)) {
            res.status(403).json({ error: "Forbidden: You do not have permission to delete this file" });
            return;
        }

        await fileManager.deleteFile(fileId);
        res.status(200).json({ message: `Fichier ${req.params.id} supprimé avec succès.` });
    } catch (error: any) {
        res.status(500).json({ error: error.message || "Erreur lors de la suppression." });
        console.error('[CDNRoutes] ' + error);
    }
});

export default router;
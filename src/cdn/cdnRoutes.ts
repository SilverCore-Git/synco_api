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
import crypto from 'crypto';
import { watermarkImage, watermarkPDF } from './watermark.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tempDir = path.join(__dirname, '../../temp');

const upload = multer({
    dest: path.join(__dirname, '../../temp'),
    limits: {
        fileSize: 2 * 1024 * 1024 * 1024, // 2GB max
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
            select: { features: true, maxStorage: true, name: true }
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

        const disposition = req.query.inline === 'true' ? 'inline' : 'attachment';

        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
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

router.put('/content/:id', express.text({ type: '*/*', limit: '5mb' }), async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user.sub;
        
        const content = req.body;
        
        if (typeof content !== 'string') {
            res.status(400).json({ error: "Format de contenu invalide. Texte attendu." });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        
        if (!metadata) {
            res.status(404).json({ error: "Fichier introuvable" });
            return;
        }

        const perm = await getPermission(userId, { spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (!perm && metadata.ownerId !== userId) {
            res.status(403).json({ error: "Interdit : Vous n'avez pas la permission d'éditer ce fichier" });
            return;
        }

        const tempPath = path.join(tempDir, `edit_${crypto.randomUUID()}`);
        await fs.writeFile(tempPath, content);
        
        const updatedMetadata = await fileManager.updateFileContent(fileId, tempPath);
        
        res.status(200).json({ ...updatedMetadata, size: Number(updatedMetadata.size) });
        
    } catch (error: any) {
        res.status(500).json({ error: error.message || "Erreur lors de la mise à jour du contenu." });
        console.error('[CDNRoutes] ' + error);
    }
});

router.post('/watermark/verify', upload.single('file'), async (req: Request, res: Response): Promise<void> => {
    try {
        if (!req.file) {
            res.status(400).json({ error: "Aucun fichier n'a été fourni." });
            return;
        }

        const fs = await import('fs/promises');
        // We can safely read the whole file into buffer for small sizes, but normally we'd want just the tail.
        // For simplicity and since uploaded files for verification might be small (or we have enough RAM), we read all.
        // Reading only the end is safer for large files.
        const stats = await fs.stat(req.file.path);
        const chunkSize = Math.min(stats.size, 1024 * 1024); // read last 1MB max
        
        const fileHandle = await fs.open(req.file.path, 'r');
        const buffer = Buffer.alloc(chunkSize);
        await fileHandle.read(buffer, 0, chunkSize, stats.size - chunkSize);
        await fileHandle.close();

        const fileStr = buffer.toString('utf8');

        const startIndex = fileStr.lastIndexOf('[SYNCO_WM]');
        const endIndex = fileStr.lastIndexOf('[/SYNCO_WM]');

        if (startIndex !== -1 && endIndex !== -1 && startIndex < endIndex) {
            const watermarkText = fileStr.substring(startIndex + 10, endIndex);
            res.status(200).json({ found: true, text: watermarkText });
        } else {
            res.status(200).json({ found: false });
        }

    } catch (error: any) {
        res.status(500).json({ error: error.message || "Erreur lors de la vérification." });
        console.error('[CDNRoutes] ' + error);
    } finally {
        if (req.file && req.file.path) {
            const fs = await import('fs/promises');
            await fs.unlink(req.file.path).catch(() => {});
        }
    }
});

router.post('/watermark/:id', express.json(), async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user.sub;
        const { text } = req.body;
        
        if (!text || typeof text !== 'string') {
            res.status(400).json({ error: "Texte de filigrane invalide." });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        
        if (!metadata) {
            res.status(404).json({ error: "Fichier introuvable" });
            return;
        }

        const perm = await getPermission(userId, { spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (!perm && metadata.ownerId !== userId) {
            res.status(403).json({ error: "Interdit : Vous n'avez pas la permission de modifier ce fichier" });
            return;
        }

        // Decode into a temp file
        const tempPath = path.join(tempDir, `wtmk_${crypto.randomUUID()}`);
        const { decryptedStream } = await fileManager.getDownloadStream(fileId);
        
        const fs = await import('fs/promises');
        const { createWriteStream } = await import('fs');
        
        await new Promise((resolve, reject) => {
            const writeStream = createWriteStream(tempPath);
            decryptedStream.pipe(writeStream);
            decryptedStream.on('error', reject);
            writeStream.on('error', reject);
            writeStream.on('finish', resolve);
        });

        // Apply watermark
        if (metadata.mimeType.startsWith('image/')) {
            await watermarkImage(tempPath, text);
        } else if (metadata.mimeType === 'application/pdf') {
            await watermarkPDF(tempPath, text);
        } else {
            res.status(400).json({ error: "Type de fichier non supporté pour le filigrane." });
            await fs.unlink(tempPath).catch(() => {});
            return;
        }

        // Append ' - filigrané' to filename
        const originalName = metadata.originalName;
        const extIndex = originalName.lastIndexOf('.');
        let newName = '';
        if (extIndex !== -1) {
            newName = `${originalName.substring(0, extIndex)} - filigrané${originalName.substring(extIndex)}`;
        } else {
            newName = `${originalName} - filigrané`;
        }

        // Store as a new file
        const newMetadata = await fileManager.storeFile(
            tempPath,
            newName,
            metadata.mimeType,
            {
                ownerId: userId, // The person creating the watermark is the owner of the copy
                orgId: metadata.orgId,
                workspaceId: metadata.workspaceId,
                messageId: metadata.messageId,
                folderId: metadata.folderId,
                dmMessageId: metadata.dmMessageId,
            }
        );

        await fs.unlink(tempPath).catch(() => {});

        res.status(201).json({ ...newMetadata, size: Number(newMetadata.size) });
        
    } catch (error: any) {
        res.status(500).json({ error: error.message || "Erreur lors de l'application du filigrane." });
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
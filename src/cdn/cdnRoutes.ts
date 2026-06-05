import { Router, Request, Response } from 'express';
import express from 'express';
import multer from 'multer';
import * as fs from 'fs/promises';
import { fileManager } from './FileManager.js';
import getPermission from '@/utils/getPermission.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import path from 'path';

const tempDir = process.env?.FM_TEMP_DIR || './temp';
const __dirname = dirname(fileURLToPath(import.meta.url));

const ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp',
  'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain', 'text/csv',
  'video/mp4', 'audio/mpeg'
];

const upload = multer({
  dest: path.join(__dirname, '../../temp'),
  limits: {
    fileSize: 100 * 1024 * 1024, // 100MB max
    files: 10
  },
  fileFilter: (req, file, callback) => {
    if (ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  }
});

const router = Router();


router.post('/upload', upload.single('file'), async (req: Request, res: Response): Promise<void> => {

    const ownerId = req.user.sub;

    const { orgId, workspaceId, messageId, dmMessageId, folderId } = req.body;

    const perm = getPermission(ownerId, { orgId, spaceId: workspaceId });
    if (!perm)
    {
        res.status(403).json({ error: "Unauthorized" });
        return;
    }

    try {

        if (!req.file) 
        {
            res.status(400).json({ error: "Aucun fichier n'a été fourni." });
            return;
        }

        const metadata = await fileManager.storeFile(
            req.file.path,
            req.file.originalname,
            req.file.mimetype,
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
    catch (error: any) 
    {
        console.error(`[CDNRoutes] Error during upload:`, error);
        res.status(500).json({ error: "Internal error." });
    } 
    finally {
        
        if (req.file && req.file.path) 
        {
            try {
                await fs.access(req.file.path);
                await fs.unlink(req.file.path);
            } catch {}
        }
    }

});

router.get('/download/:id', async (req: Request, res: Response) => {

    try {

        const fileId = String(req.params.id);
        
        const { 
            decryptedStream, 
            originalName, 
            mimeType, 
            size 
        } = await fileManager.getDownloadStream(fileId);

        
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${originalName}"`);
        res.setHeader('Content-Length', size);

        decryptedStream.pipe(res);

        decryptedStream.on('error', (err) => {
            console.error("Erreur de streaming:", err);
            if (!res.headersSent)
            {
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
        const metadata = await fileManager.getMetadata(String(req.params.id));
        res.status(200).json(metadata);
    } catch (error: any) {
        res.status(404).json({ error: error.message || "Métadonnées introuvables." });
        console.error('[CDNRoutes] ' + error);
    }
});

router.patch('/meta/:id', express.json(), async (req: Request, res: Response): Promise<void> => {

    const userId = req.user.sub;
    const id = String(req.params.id);
    const update = req.body.update;

    try {

        const metadata = await fileManager.getMetadata(id);

        if (metadata.ownerId !== userId)
        {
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
        await fileManager.deleteFile(String(req.params.id));
        res.status(200).json({ message: `Fichier ${req.params.id} supprimé avec succès.` });
    } catch (error: any) {
        res.status(500).json({ error: error.message || "Erreur lors de la suppression." });
        console.error('[CDNRoutes] ' + error);
    }
});

export default router;
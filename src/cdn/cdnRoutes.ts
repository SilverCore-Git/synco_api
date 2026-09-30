import { Router, Request, Response } from 'express';
import express from 'express';
import multer from 'multer';
import * as fs from 'fs/promises';
import { fileManager } from './FileManager.js';
import { ensureTaskAttachmentsFolder } from './taskAttachmentFolder.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
import path from 'path';
import { prisma } from '@/lib/prisma.js';
import crypto from 'crypto';
import { io } from '@/websocket/ws.js';
import jwt from 'jsonwebtoken';
import { z } from 'zod';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Un fichier rangé dans un espace n'est accessible qu'aux membres de cet
 * espace. `READ` étant accordé au niveau organisation par défaut au rôle
 * MEMBER, le seul test `perm.permissions['READ']` servait le blob quel que
 * soit l'espace auquel le fichier appartenait (audit P7).
 *
 * Les fichiers sans `workspaceId` (pièces jointes de DM, de salon d'org, de
 * tâche) ne relèvent pas de cette frontière et gardent le contrôle org-level.
 */
async function canAccessStoredFile(
    userId: string,
    metadata: { ownerId?: string | null; workspaceId?: string | null; orgId?: string | null },
    permission: 'READ' | 'CONTENT_DELETE'
): Promise<boolean> {
    if (metadata.ownerId === userId) return true;

    const perm = await getPermission(userId, {
        spaceId: metadata.workspaceId || undefined,
        orgId: metadata.orgId || undefined,
    });
    if (!perm || !perm.permissions[permission]) return false;

    if (metadata.workspaceId) {
        return await isSpaceMember(userId, metadata.workspaceId, perm);
    }
    return true;
}
const tempDir = path.join(__dirname, '../../temp');

// Pas de valeur par défaut : un secret codé en dur ('synco_secret_key_123')
// permettrait à quiconque de forger un JWT OnlyOffice valide (cf. audit CRIT-D).
// Le serveur refuse de démarrer si cette variable n'est pas définie.
const ONLYOFFICE_JWT_SECRET = process.env.ONLYOFFICE_JWT_SECRET;
if (!ONLYOFFICE_JWT_SECRET) {
    throw new Error('ONLYOFFICE_JWT_SECRET must be set (no default) — see .env.example');
}

// Hôtes autorisés pour le fetch() du callback OnlyOffice (cf. audit CRIT-D — SSRF).
// `body.url` vient d'un JWT signé avec notre propre secret, mais reste piloté par
// le Document Server : on le restreint explicitement à son hôte connu plutôt que
// d'appliquer le garde SSRF générique conçu pour les providers IA (ssrfGuard.ts),
// qui bloquerait à tort l'hôte interne légitime du Document Server auto-hébergé.
const ONLYOFFICE_ALLOWED_HOSTS = new Set(
    (process.env.ONLYOFFICE_HOST || 'localhost:8080,onlyoffice:80')
        .split(',')
        .map(h => h.trim())
        .filter(Boolean)
);

function isAllowedOnlyOfficeDownloadUrl(urlString: unknown): boolean {
    if (typeof urlString !== 'string') return false;
    try {
        const parsed = new URL(urlString);
        return ONLYOFFICE_ALLOWED_HOSTS.has(parsed.host);
    } catch {
        return false;
    }
}

// Limite réduite de 2 Go à 500 Mo par défaut (cf. audit MED-B) : 2 Go par requête,
// accessible à tout utilisateur authentifié d'une organisation, permettait de
// saturer temp/ avec des uploads concurrents avant même que le quota d'org ne
// soit vérifié plus bas (celui-ci n'intervient qu'après écriture complète du
// fichier temporaire, une limite streaming resterait un suivi utile).
const MAX_UPLOAD_BYTES = process.env.CDN_MAX_UPLOAD_BYTES
    ? Number(process.env.CDN_MAX_UPLOAD_BYTES)
    : 500 * 1024 * 1024;

const upload = multer({
    dest: path.join(__dirname, '../../temp'),
    limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1
    }
});

const router = Router();


router.post('/upload', upload.single('file'), async (req: Request, res: Response): Promise<void> => {

    const ownerId = req.user!.sub;

    const { orgId, workspaceId, messageId, dmMessageId, folderId, taskId, isE2EE, encryptedFileKey, keyVersion, iv } = req.body;

    const perm = await getPermission(ownerId, { orgId, spaceId: workspaceId });
    if (!perm) {
        res.status(403).json({ error: "Unauthorized" });
        return;
    }

    // La permission UPLOAD figurait au registre et dans l'UI de configuration
    // des rôles, mais n'était évaluée nulle part sur cette route : un GUEST
    // (UPLOAD: DENY) déposait des fichiers jusqu'au quota de l'organisation,
    // et tout DENY explicite posé par un administrateur restait sans effet
    // (audit P8).
    if (!perm.permissions['UPLOAD']) {
        res.status(403).json({ error: "Forbidden: permission UPLOAD requise" });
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

        // Each destination container must be checked separately: the permission
        // check above only bounds orgId/workspaceId, not the more specific
        // container the file will actually appear in (see audit H8).
        if (folderId) {
            const folder = await prisma.folder.findFirst({
                where: { id: folderId, orgId }, select: { id: true },
            });
            if (!folder) {
                res.status(403).json({ error: 'Invalid folder' });
                return;
            }
        }

        if (messageId) {
            // Restricted to the message's own author: an attachment is added
            // to a message one writes oneself, never to someone else's.
            const msg = await prisma.message.findFirst({
                where: { id: messageId, senderId: ownerId }, select: { id: true },
            });
            if (!msg) {
                res.status(403).json({ error: 'Invalid message' });
                return;
            }
        }

        if (dmMessageId) {
            const dm = await prisma.dMMessage.findFirst({
                where: { id: dmMessageId, senderId: ownerId }, select: { id: true },
            });
            if (!dm) {
                res.status(403).json({ error: 'Invalid DM message' });
                return;
            }
        }

        let taskAttachmentFolderId: string | undefined;
        if (taskId) {
            // Attaching an image to a task only requires membership of the
            // task's org/space (not authorship) — several collaborators can
            // add context images to a shared task, unlike a chat message.
            const task = await prisma.task.findFirst({
                where: { id: taskId, organizationId: orgId },
                select: { id: true, title: true, spaceId: true, organizationId: true, attachmentsFolderId: true },
            });
            if (!task) {
                res.status(403).json({ error: 'Invalid task' });
                return;
            }
            const taskPerm = await getPermission(ownerId, { orgId, spaceId: task.spaceId || undefined });
            if (!taskPerm) {
                res.status(403).json({ error: 'Invalid task' });
                return;
            }
            // Route the attachment into <espace>/Tâches/<titre de la tâche>
            // so it shows up in the file manager instead of being orphaned.
            taskAttachmentFolderId = await ensureTaskAttachmentsFolder(task, ownerId);
        }

        const isE2EEUpload = isE2EE === 'true' || isE2EE === true;

        let safeMimeType: string;
        let forceDownload = false;

        if (isE2EEUpload) {
            // The bytes on disk are the client's ciphertext, not the original
            // file — binary-signature sniffing (and the text-only allowlist
            // below, which exists to catch spoofed SVG/HTML) is meaningless
            // here and would misdetect virtually every E2EE upload as
            // unrecognized. The forceDownload/inline-render risk the sniffing
            // guards against doesn't apply either: served ciphertext is opaque
            // random bytes, not attacker-controlled markup a browser could
            // parse as SVG/HTML. Trust the client-declared type as-is.
            safeMimeType = req.file.mimetype || 'application/octet-stream';
        } else {
            // Validate MIME type
            const { fileTypeFromFile } = await import('file-type');
            const typeInfo = await fileTypeFromFile(req.file.path);

            // Structured text formats undetectable by binary signature: explicit
            // allowlist rather than trusting the client-supplied Content-Type.
            const TEXT_MIME_ALLOWLIST = new Set(['text/plain', 'text/csv', 'application/json', 'text/markdown', 'text/x-markdown']);
            if (typeInfo) {
                safeMimeType = typeInfo.mime;
            } else if (TEXT_MIME_ALLOWLIST.has(req.file.mimetype)) {
                safeMimeType = req.file.mimetype;
            } else {
                // Unrecognized by signature AND outside the allowlist (SVG, HTML
                // included): store as generic octet-stream, never inline-renderable.
                safeMimeType = 'application/octet-stream';
                forceDownload = true;
            }
        }

        const metadata = await fileManager.storeFile(
            req.file.path,
            req.file.originalname,
            safeMimeType,
            {
                ownerId,
                orgId,
                workspaceId,
                messageId,
                folderId: taskId ? taskAttachmentFolderId : folderId,
                dmMessageId,
                taskId,
                isE2EE: isE2EEUpload,
                encryptedFileKey,
                keyVersion: keyVersion ? parseInt(keyVersion, 10) : undefined,
                iv,
                forceDownload,
            }
        );

        const responseMeta = { ...metadata, size: Number(metadata.size) };
        res.status(201).json(responseMeta);

        if (orgId) {
            io.to(`org:${orgId}`).emit('file-added', { file: responseMeta });
        }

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
        const userId = req.user!.sub;

        if (!userId) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        if (!metadata) {
            res.status(404).json({ error: "File not found" });
            return;
        }

        if (!(await canAccessStoredFile(userId, metadata, 'READ'))) {
            res.status(403).json({ error: "Forbidden: You do not have access to this file" });
            return;
        }

        const safeName = metadata.originalName.replace(/[^\w\s\-_.]/g, '_');

        const disposition = (!metadata.forceDownload && req.query.inline === 'true') ? 'inline' : 'attachment';

        if (metadata.isE2EE) {
            // Les octets sur disque sont exactement ceux attendus par le
            // client (chiffré opaque) : sendFile gère Range (téléchargement
            // par morceaux en parallèle, reprise), ETag et sendfile(2) sans
            // passer les données par JavaScript.
            res.setHeader('Content-Type', metadata.mimeType);
            res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
            res.setHeader('Cache-Control', 'private, no-cache');
            res.sendFile(path.resolve(fileManager.getStoredFilePath(fileId)), {
                cacheControl: false,
                dotfiles: 'deny',
            }, (err) => {
                if (err && !res.headersSent) {
                    console.error("Erreur d'envoi du fichier:", err);
                    res.status(404).json({ error: "Fichier introuvable." });
                }
            });
            return;
        }

        const {
            decryptedStream,
            mimeType,
            size
        } = await fileManager.getDownloadStream(fileId);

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
        const userId = req.user!.sub;
        const fileId = String(req.params.id);
        const metadata = await fileManager.getMetadata(fileId);

        if (!metadata) {
            res.status(404).json({ error: 'Métadonnées introuvables.' });
            return;
        }

        // Permission check: must have READ access on the file AND, when it lives
        // in a space, be a member of that space (audit P7).
        if (!(await canAccessStoredFile(userId, metadata, 'READ'))) {
            res.status(403).json({ error: 'Forbidden: You do not have access to this file' });
            return;
        }

        // Une pièce jointe DM E2EE n'a pas de workspaceId pour retrouver sa
        // clé — on résout ici le pair (l'autre participant de la conversation)
        // pour que le client puisse récupérer la DMConversationKey sans avoir
        // à faire porter cette info par chaque appelant de downloadFile().
        let dmPeerId: string | undefined;
        if (metadata.dmMessageId) {
            const dmMessage = await prisma.dMMessage.findUnique({
                where: { id: metadata.dmMessageId },
                select: { senderId: true, recipientId: true }
            });
            if (dmMessage) {
                dmPeerId = dmMessage.senderId === userId ? dmMessage.recipientId : dmMessage.senderId;
            }
        }

        res.status(200).json({ ...metadata, dmPeerId });
    } catch (error: any) {
        res.status(404).json({ error: 'Métadonnées introuvables.' });
        console.error('[CDNRoutes] ' + error);
    }
});

// Strict allowlist: orgId, ownerId, isE2EE, hash, size, etc. must never be
// mutable by the client through this route (mass assignment, see M9).
const updateFileMetaSchema = z.object({
    originalName: z.string().min(1).max(255).optional(),
    folderId: z.string().nullable().optional(),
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

        const metadata = await fileManager.getMetadata(id);

        if (metadata.ownerId !== userId) {
            res.status(403).json({ error: "Unauthorized" });
            return;
        }

        const updatedMetadata = await fileManager.updateMetadata(id, metadata, parsed.data);
        const responseMeta = { ...updatedMetadata, size: Number(updatedMetadata.size) };
        res.status(200).json(responseMeta);
        
        if (metadata.orgId) {
            io.to(`org:${metadata.orgId}`).emit('file-updated', { file: responseMeta });
        }

    } catch (error: any) {
        res.status(404).json({ error: "Métadonnées introuvables." });
        console.error('[CDNRoutes] ' + error);
    }

});

router.put('/content/:id', express.text({ type: '*/*', limit: '5mb' }), async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user!.sub;
        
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

        // Aligné sur POST /disable-e2ee/:id, qui testait déjà les deux
        // permissions : écrire le contenu d'un fichier suppose UPLOAD autant
        // que WRITE (audit P8).
        const perm = await getPermission(userId, { fileId, spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (metadata.ownerId !== userId && (!perm || !perm.permissions['WRITE'] || !perm.permissions['UPLOAD'])) {
            res.status(403).json({ error: "Interdit : Vous n'avez pas la permission d'éditer ce fichier" });
            return;
        }

        const tempPath = path.join(tempDir, `edit_${crypto.randomUUID()}`);
        await fs.writeFile(tempPath, content);
        
        const updatedMetadata = await fileManager.updateFileContent(fileId, tempPath);
        
        const responseMeta = { ...updatedMetadata, size: Number(updatedMetadata.size) };
        res.status(200).json(responseMeta);
        
        if (metadata.orgId) {
            io.to(`org:${metadata.orgId}`).emit('file-updated', { file: responseMeta });
        }
        
    } catch (error: any) {
        res.status(500).json({ error: "Erreur lors de la mise à jour du contenu." });
        console.error('[CDNRoutes] ' + error);
    }
});

// PUT /cdn/content-e2ee/:id - Sauvegarde le contenu d'un fichier déjà E2EE
// sans jamais faire transiter le clair par le serveur. Corps binaire
// (multer), contrairement à /content/:id qui parse du texte brut — un blob
// AES-GCM n'est pas de l'UTF-8 valide et serait corrompu par express.text().
router.put('/content-e2ee/:id', upload.single('file'), async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user!.sub;

        if (!req.file) {
            res.status(400).json({ error: "Aucun contenu chiffré n'a été fourni." });
            return;
        }

        const { iv, encryptedFileKey, keyVersion } = req.body;
        if (typeof iv !== 'string' || typeof encryptedFileKey !== 'string') {
            res.status(400).json({ error: "iv et encryptedFileKey sont requis." });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);

        if (!metadata) {
            res.status(404).json({ error: "Fichier introuvable" });
            return;
        }

        // Cette route ne sert qu'à réenregistrer un fichier déjà E2EE — pour
        // en rendre un E2EE, il faut re-uploader (ou disable-e2ee pour l'inverse).
        if (!metadata.isE2EE) {
            res.status(400).json({ error: "Ce fichier n'est pas chiffré de bout en bout." });
            return;
        }

        // Aligné sur POST /disable-e2ee/:id, qui testait déjà les deux
        // permissions : écrire le contenu d'un fichier suppose UPLOAD autant
        // que WRITE (audit P8).
        const perm = await getPermission(userId, { fileId, spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (metadata.ownerId !== userId && (!perm || !perm.permissions['WRITE'] || !perm.permissions['UPLOAD'])) {
            res.status(403).json({ error: "Interdit : Vous n'avez pas la permission d'éditer ce fichier" });
            return;
        }

        const updatedMetadata = await fileManager.updateFileContent(fileId, req.file.path, undefined, {
            isE2EE: true,
            encryptedFileKey,
            iv,
            keyVersion: keyVersion ? parseInt(keyVersion, 10) : undefined
        });

        const responseMeta = { ...updatedMetadata, size: Number(updatedMetadata.size) };
        res.status(200).json(responseMeta);

        if (metadata.orgId) {
            io.to(`org:${metadata.orgId}`).emit('file-updated', { file: responseMeta });
        }

    } catch (error: any) {
        res.status(500).json({ error: "Erreur lors de la mise à jour du contenu." });
        console.error('[CDNRoutes] ' + error);
    } finally {
        if (req.file && req.file.path) {
            try {
                await fs.unlink(req.file.path);
            } catch { }
        }
    }
});

router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user!.sub;

        if (!userId) {
            res.status(401).json({ error: "Unauthorized" });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        
        if (!metadata) {
            res.status(404).json({ error: "File not found" });
            return;
        }

        if (!(await canAccessStoredFile(userId, metadata, 'CONTENT_DELETE'))) {
            res.status(403).json({ error: "Forbidden: You do not have permission to delete this file" });
            return;
        }

        await fileManager.deleteFile(fileId);
        res.status(200).json({ message: `Fichier ${req.params.id} supprimé avec succès.` });
        
        if (metadata.orgId) {
            io.to(`org:${metadata.orgId}`).emit('file-deleted', { fileId: fileId, workspaceId: metadata.workspaceId });
        }
        
    } catch (error: any) {
        res.status(500).json({ error: "Erreur lors de la suppression." });
        console.error('[CDNRoutes] ' + error);
    }
});

router.post('/disable-e2ee/:id', upload.single('file'), async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);
        const userId = req.user!.sub;

        if (!req.file) {
            res.status(400).json({ error: "Aucun fichier n'a été fourni." });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        
        if (!metadata) {
            res.status(404).json({ error: "Fichier introuvable" });
            return;
        }

        const perm = await getPermission(userId, { fileId, spaceId: metadata.workspaceId || undefined, orgId: metadata.orgId || undefined });
        if (metadata.ownerId !== userId && (!perm || !perm.permissions['WRITE'] || !perm.permissions['UPLOAD'])) {
            res.status(403).json({ error: "Interdit : Vous n'avez pas la permission d'éditer ce fichier" });
            return;
        }

        const updatedMetadata = await fileManager.updateFileContent(fileId, req.file.path);
        
        const finalMetadata = await fileManager.updateMetadata(fileId, updatedMetadata, {
            isE2EE: false,
            encryptedFileKey: null,
            iv: null
        });

        const responseMeta = { ...finalMetadata, size: Number(finalMetadata.size) };
        res.status(200).json(responseMeta);
        
        if (metadata.orgId) {
            io.to(`org:${metadata.orgId}`).emit('file-updated', { file: responseMeta });
        }
        
    } catch (error: any) {
        res.status(500).json({ error: "Erreur lors de la désactivation de l'E2EE." });
        console.error('[CDNRoutes] ' + error);
    } finally {
        if (req.file && req.file.path) {
            try {
                await fs.unlink(req.file.path);
            } catch { }
        }
    }
});

// Seuls les formats bureautiques Word / Excel / PowerPoint passent par
// OnlyOffice : tout le reste (.txt, .csv, code...) s'édite dans l'éditeur
// texte du client, sans session d'édition externe ni écriture par callback.
const ONLYOFFICE_ALLOWED_EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx']);

const isOnlyOfficeEditable = (fileName: string): boolean => {
    const ext = fileName.split('.').pop()?.toLowerCase() || '';
    return ONLYOFFICE_ALLOWED_EXTENSIONS.has(ext);
};

// .strict() is the point: it rejects any extra field (like a forged
// `status`/`url` save command) smuggled alongside a legitimate editor config.
const onlyOfficeConfigSchema = z.object({
    fileId: z.string(),
    document: z.object({
        key: z.string().max(128),
        fileType: z.string().max(16),
        title: z.string().max(256),
        url: z.string().url(),
    }),
    editorConfig: z.record(z.string(), z.unknown()).optional(),
    documentType: z.enum(['word', 'cell', 'slide']),
}).strict();

router.post('/onlyoffice-config', express.json(), async (req: Request, res: Response) => {
    try {
        const parsed = onlyOfficeConfigSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: "Invalid editor config" });
            return;
        }

        const { fileId } = parsed.data;
        const metadata = await fileManager.getMetadata(fileId).catch(() => null);
        if (!metadata) {
            res.status(404).json({ error: "Fichier introuvable" });
            return;
        }

        // The requester must be allowed to edit the file it is opening a session for.
        const perm = await getPermission(req.user!.sub, {
            fileId,
            orgId: metadata.orgId,
            spaceId: metadata.workspaceId || undefined,
        });
        if (!perm || !perm.permissions['WRITE']) {
            res.status(403).json({ error: "Forbidden" });
            return;
        }

        if (!isOnlyOfficeEditable(metadata.originalName)) {
            res.status(400).json({ error: "Ce format de fichier n'est pas éditable avec OnlyOffice" });
            return;
        }

        // Bind this editing session's document key to the file, so the
        // callback below can reject a token replayed against another fileId.
        await prisma.storedFile.update({
            where: { id: fileId },
            data: { onlyOfficeKey: parsed.data.document.key },
        });

        // OnlyOffice expects the payload to be the config object itself
        const token = jwt.sign(parsed.data, ONLYOFFICE_JWT_SECRET, { expiresIn: '5m' });

        res.json({ token });
    } catch (err) {
        res.status(500).json({ error: "Failed to generate token" });
    }
});

router.post('/onlyoffice-callback/:id', express.json(), async (req: Request, res: Response): Promise<void> => {
    try {
        const fileId = String(req.params.id);

        const tokenHeader = req.headers.authorization || req.headers[process.env.JWT_HEADER?.toLowerCase() || 'authorization'] as string;
        let token = typeof tokenHeader === 'string' && tokenHeader.startsWith('Bearer ') ? tokenHeader.split(' ')[1] : tokenHeader;

        // If there's no token in header, OnlyOffice sometimes sends it in the body.token
        if (!token && req.body.token) {
            token = req.body.token;
        }

        let body = req.body;

        if (token) {
            try {
                const decoded = jwt.verify(token, ONLYOFFICE_JWT_SECRET) as any;
                if (decoded.payload) {
                    body = decoded.payload;
                } else {
                    body = decoded;
                }
            } catch (err) {
                console.error('[CDNRoutes] OnlyOffice JWT Error:', err);
                res.status(403).json({ error: 1, message: "Invalid JWT" });
                return;
            }
        } else {
            res.status(403).json({ error: 1, message: "Missing JWT token from OnlyOffice" });
            return;
        }

        const metadata = await fileManager.getMetadata(fileId);
        if (!metadata) {
            res.status(404).json({ error: "Fichier introuvable" });
            return;
        }

        if (body.status === 2 || body.status === 3) {
            // The token must designate THIS file, otherwise it is replayable
            // against any other fileId.
            if (!body.key || body.key !== metadata.onlyOfficeKey) {
                res.status(403).json({ error: 1, message: "Token/file mismatch" });
                return;
            }

            const downloadUrl = body.url;
            if (!isAllowedOnlyOfficeDownloadUrl(downloadUrl)) {
                res.status(400).json({ error: 1, message: "URL de téléchargement refusée" });
                return;
            }

            const response = await fetch(downloadUrl);
            if (!response.ok) {
                throw new Error(`Erreur lors du téléchargement depuis OnlyOffice: ${response.statusText}`);
            }

            const tempPath = path.join(tempDir, `oo_save_${crypto.randomUUID()}`);
            const arrayBuffer = await response.arrayBuffer();
            await fs.writeFile(tempPath, Buffer.from(arrayBuffer));
            
            const updatedMetadata = await fileManager.updateFileContent(fileId, tempPath);
            
            if (metadata.orgId) {
                const responseMeta = { ...updatedMetadata, size: Number(updatedMetadata.size) };
                io.to(`org:${metadata.orgId}`).emit('file-updated', { file: responseMeta });
            }
        }

        res.status(200).json({ error: 0 });
    } catch (error: any) {
        console.error('[CDNRoutes] OnlyOffice Callback Error: ' + error);
        res.status(500).json({ error: 1 });
    }
});

export default router;
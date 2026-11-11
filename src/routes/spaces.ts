import express, { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import { WorkSpace } from '@/types/types.js';
import parsePrismaWorkSpace from '@/utils/parsePrismaWorkSpace.js';
import getPermission from '@/utils/getPermission.js';
import { filterVisibleFileTree } from '@/utils/resolvePermission.js';
import { isSpaceMember, requireSpaceAccess } from '@/utils/access.js';
import { revokeSpaceMembership } from '@/services/membershipRevocation.js';
import { emitFileDeleted, emitFolderEvent, emitFolderDeleted } from '@/cdn/fileEvents.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { checkFilesEnabled } from '../middleware/filesModule.js';
import { z } from 'zod';
import { fileManager } from '@/cdn/FileManager.js';
import { io } from '@/websocket/ws.js';
import { createSpaceMeta, updateSpaceMeta } from '../services/spacesService.js';
import { createAndSendNotification } from '../services/notificationService.js';
import { getSpaceFileStats } from '../services/spaceStats/index.js';
import { statsQuerySchema } from '../services/spaceStats/period.js';

const router = Router();

// ============================================
// Workspace Keys (E2EE)
// ============================================

// GET /api/spaces/:spaceId/key - Get the user's encrypted WorkspaceKey
router.get('/:spaceId/key', async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    // Membre de l'org ET de l'espace : un membre retiré de l'espace mais
    // resté dans l'org relisait sa copie de la clé (audit QW3).
    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    // Get the latest version of the key for this user
    const key = await prisma.workspaceKey.findFirst({
      where: { workspaceId: spaceId, userId },
      orderBy: { version: 'desc' }
    });

    if (!key) {
      // keyExists : la clé de l'espace existe mais n'a pas encore été
      // partagée avec ce membre (ajouté après sa création). Le client ne
      // doit surtout pas en générer une nouvelle : il attend qu'un membre
      // qui la détient la lui partage (cf. /key/share).
      const existing = await prisma.workspaceKey.findFirst({ where: { workspaceId: spaceId }, select: { id: true } });
      res.status(404).json({ error: 'Key not found', keyExists: !!existing });
      return;
    }

    res.json(key);
  } catch (error) {
    console.error("GET Workspace Key Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

/**
 * Clé d'espace la plus récente détenue par l'appelant, et membres de
 * l'espace qui ne l'ont pas. Partage réservé à qui détient déjà la clé :
 * l'API ne peut pas la produire, elle ne fait que relayer des copies
 * scellées par la clé publique de chaque destinataire.
 */
async function sharingContext(spaceId: string, userId: string) {
  const [mine, workspace] = await Promise.all([
    prisma.workspaceKey.findFirst({ where: { workspaceId: spaceId, userId }, orderBy: { version: 'desc' }, select: { version: true } }),
    prisma.workSpace.findUnique({ where: { id: spaceId }, select: { membersId: true } }),
  ]);
  if (!mine || !workspace || !workspace.membersId.includes(userId)) return null;
  return { version: mine.version, membersId: workspace.membersId };
}

// GET /api/spaces/:spaceId/key/missing - Membres sans la clé courante (pour un détenteur)
router.get('/:spaceId/key/missing', async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const context = await sharingContext(spaceId, req.user!.sub);
    if (!context) {
      res.status(403).json({ error: 'Seul un membre qui détient la clé peut la partager.' });
      return;
    }

    const holders = await prisma.workspaceKey.findMany({
      where: { workspaceId: spaceId, version: context.version },
      select: { userId: true },
    });
    const held = new Set(holders.map((h) => h.userId));
    const members = await prisma.user.findMany({
      where: { id: { in: context.membersId.filter((id) => !held.has(id)) }, publicKey: { not: null } },
      select: { id: true, publicKey: true },
    });

    res.json({ version: context.version, members });
  } catch (error) {
    console.error("GET Workspace Key missing Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

const shareKeySchema = z.object({
  version: z.number().int().positive(),
  keys: z.array(z.object({
    userId: z.string().min(1).max(64),
    encryptedKey: z.string().min(1).max(4096),
  })).min(1).max(500),
  // FC4 §2 : une seule clé, une seule signature pour tout le lot partagé.
  commitment: z.string().max(200).optional(),
  signature: z.string().max(200).optional(),
}).strict();

// POST /api/spaces/:spaceId/key/share - Copies de la clé pour des membres qui ne l'ont pas
router.post('/:spaceId/key/share', express.json(), async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const parsed = shareKeySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }

    const context = await sharingContext(spaceId, req.user!.sub);
    if (!context || context.version !== parsed.data.version) {
      res.status(403).json({ error: 'Seul un membre qui détient cette version de la clé peut la partager.' });
      return;
    }
    if (parsed.data.keys.some((k) => !context.membersId.includes(k.userId))) {
      res.status(400).json({ error: 'Destinataire hors de l\'espace.' });
      return;
    }

    // skipDuplicates : une copie existante n'est jamais remplacée (deux
    // détenteurs peuvent partager en même temps, le premier l'emporte).
    const { count } = await prisma.workspaceKey.createMany({
      data: parsed.data.keys.map((k) => ({
        workspaceId: spaceId,
        userId: k.userId,
        version: parsed.data.version,
        encryptedKey: k.encryptedKey,
        creatorId: req.user!.sub,
        commitment: parsed.data.commitment ?? null,
        signature: parsed.data.signature ?? null,
      })),
      skipDuplicates: true,
    });

    res.status(201).json({ shared: count });
  } catch (error) {
    console.error("POST Workspace Key share Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/spaces/:spaceId/members-keys - Get all members' public keys
router.get('/:spaceId/members-keys', async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const workspace = await prisma.workSpace.findFirst({
      where: { id: spaceId },
      select: { membersId: true }
    });

    if (!workspace) {
      res.status(404).json({ error: 'Workspace not found' });
      return;
    }

    const users = await prisma.user.findMany({
      where: { id: { in: workspace.membersId } },
      select: { id: true, publicKey: true }
    });

    res.json(users);
  } catch (error) {
    console.error("GET Members Keys Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/spaces/:spaceId/key - Distribute a new WorkspaceKey version
class KeyAlreadyExistsError extends Error {}

const MAX_KEY_WRITE_ATTEMPTS = 5;

// cf. isSerializationFailure dans src/cdn/storageQuota.ts : P2034 signifie
// que PostgreSQL a détecté un conflit de sérialisation entre deux
// transactions concurrentes, pas que l'autre a forcément persisté sa clé —
// il faut rejouer la transaction, pas la traiter comme KeyAlreadyExistsError.
const isSerializationFailure = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';

router.post('/:spaceId/key', express.json(), async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;
    const { keys, version, commitment, signature } = req.body; // keys is an array of { userId, encryptedKey }

    const perm = await getPermission(userId, { spaceId });
    // Première clé d'un espace (version 1) : tout membre peut l'amorcer, au
    // premier fichier envoyé — sans quoi un simple membre ne pourrait rien
    // déposer dans un espace neuf (tout fichier est chiffré de bout en
    // bout). Les versions suivantes (rotation) restent réservées aux
    // administrateurs. Une clé déjà existante n'est jamais remplacée (409).
    const bootstrap = version === 1 && !!perm && await isSpaceMember(userId, spaceId, perm);
    if (!perm || (!bootstrap && !perm.permissions['SPACE_MANAGE'])) {
      res.status(403).json({ error: 'Unauthorized. Only admins can distribute keys.' });
      return;
    }

    if (!keys || !Array.isArray(keys) || typeof version !== 'number') {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }
    // FC4 §2 : enveloppe optionnelle (absente pour un compte pas encore
    // migré), mais bornée si présente.
    if ((commitment !== undefined && (typeof commitment !== 'string' || commitment.length > 200))
      || (signature !== undefined && (typeof signature !== 'string' || signature.length > 200))) {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }

    const createData = keys.map((k: any) => ({
      workspaceId: spaceId,
      userId: k.userId,
      version: version,
      encryptedKey: k.encryptedKey,
      creatorId: userId,
      commitment: commitment ?? null,
      signature: signature ?? null,
    }));

    // Deux clients peuvent générer la clé d'une même version en parallèle
    // (plusieurs uploads, onglets ou admins). Avec skipDuplicates, chacun
    // recevait 201 et chiffrait avec SA clé alors qu'une autre avait été
    // persistée — voire des membres différents recevaient des clés
    // différentes pour la même version. Le premier arrivé l'emporte, les
    // autres reçoivent 409 et relisent la clé persistée.
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await prisma.$transaction(async (tx) => {
            const existing = await tx.workspaceKey.findFirst({
              where: { workspaceId: spaceId, version },
              select: { id: true },
            });
            if (existing) throw new KeyAlreadyExistsError();
            await tx.workspaceKey.createMany({ data: createData });
          }, { isolationLevel: 'Serializable' });
          break;
        } catch (e: any) {
          if (isSerializationFailure(e) && attempt < MAX_KEY_WRITE_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40 * attempt));
            continue;
          }
          throw e;
        }
      }
    } catch (e: any) {
      if (e instanceof KeyAlreadyExistsError || e?.code === 'P2002') {
        res.status(409).json({ error: 'Key already exists for this version' });
        return;
      }
      throw e;
    }

    res.status(201).json({ success: true, version });
  } catch (error) {
    console.error("POST Workspace Key Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/spaces/:spaceId - Get workspace with categories and threads
router.get('/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    // membersId seul ne suffit pas : l'appartenance à l'org est revérifiée
    // (audit QA2 — un ex-membre resté dans membersId relisait l'espace).
    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) {
      res.status(404).json({ error: 'WorkSpace not found' });
      return;
    }

    const workspace = await prisma.workSpace.findFirst({
      where: { id: spaceId, membersId: { has: userId } },
      include: {
        categories: {
          orderBy: { index: 'asc' },
        },
        threads: {
          where: { OR: [ { isPrivate: false }, { membersId: { has: userId } } ] },
          orderBy: { index: 'asc' },
        },
      },
    });

    if (!workspace) {
      res.status(404).json({ error: 'WorkSpace not found' });
      return;
    }

    const response: WorkSpace = parsePrismaWorkSpace(workspace);

    res.json(response);

  } 
  catch (error) 
  {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/spaces/:spaceId/files - Get workspace folders and files
router.get('/:spaceId/files', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });

    if (!perm)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // WorkSpace.membersId est une frontière applicative distincte, appliquée
    // par GET /:spaceId mais oubliée par ses routes sœurs : `!perm` ne prouve
    // que l'appartenance à l'ORGANISATION (audit P7).
    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    if (!perm.permissions['VIEW']) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const [allFolders, allFiles, space] = await Promise.all([
      prisma.folder.findMany({
        where: { workspaceId: spaceId },
        include: { _count: { select: { folderPermissions: true } } }
      }).then(f => f.sort((a, b) => a.name.localeCompare(b.name))),
      prisma.storedFile.findMany({
        where: { workspaceId: spaceId },
        include: { _count: { select: { filePermissions: true } } },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } }),
    ]);

    // « Aucun accès » posé dans Gérer les accès : l'élément (et, pour un
    // dossier, son contenu) disparaît de la liste.
    const { folders, files } = space
      ? await filterVisibleFileTree(userId, space.orgId, perm, allFolders, allFiles)
      : { folders: [], files: [] };

    const formatFiles = (files: any[]) => {
      return files.map((file) => ({
        ...file,
        size: typeof file.size === 'bigint' ? Number(file.size) : file.size,
      }));
    };

    res.json({
      folders,
      files: formatFiles(files)
    });

  } 
  catch (error) 
  {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/spaces/:spaceId/stats/files - Statistiques des fichiers de l'espace
router.get('/:spaceId/stats/files', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = statsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Paramètres invalides.' });
      return;
    }
    const result = await getSpaceFileStats(req.user!.sub, String(req.params.spaceId), parsed.data);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json(result.data);
  } catch (error) {
    console.error('[spaces/stats/files]', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/spaces/:spaceId/files/:fileId - Delete a file
router.delete('/:spaceId/files/:fileId', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const fileId = String(req.params.fileId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });

    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // WorkSpace.membersId est une frontière applicative distincte, appliquée
    // par GET /:spaceId mais oubliée par ses routes sœurs : `!perm` ne prouve
    // que l'appartenance à l'ORGANISATION (audit P7).
    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    // Check if file exists and belongs to this workspace
    const file = await prisma.storedFile.findUnique({
      where: { 
        id: fileId,
        workspaceId: spaceId
      }
    });

    if (!file) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    // Chacun supprime ses propres fichiers ; FILE_DELETE porte sur ceux des autres.
    if (file.ownerId !== userId && !perm.permissions['FILE_DELETE']) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Ligne et blob sur disque
    await fileManager.deleteFile(fileId);

    res.status(204).send();

    if (file) {
      emitFileDeleted(fileId, spaceId);
    }

  } 
  catch (error) {
    console.error("Delete File Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/spaces/:spaceId/files/:fileId/messages - Get messages that contain this file
router.get('/:spaceId/files/:fileId/messages', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const fileId = String(req.params.fileId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });

    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // WorkSpace.membersId est une frontière applicative distincte, appliquée
    // par GET /:spaceId mais oubliée par ses routes sœurs : `!perm` ne prouve
    // que l'appartenance à l'ORGANISATION (audit P7).
    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    // Check if file exists and belongs to this workspace
    const file = await prisma.storedFile.findUnique({
      where: { 
        id: fileId,
        workspaceId: spaceId
      }
    });

    if (!file) {
      res.status(404).json({ error: 'File not found' });
      return;
    }

    // Find thread messages that contain this file
    const threadMessages = await prisma.message.findMany({
      where: {
        files: { some: { id: fileId } },
        thread: {
          workspaceId: spaceId,
          // Règle P6 : un salon privé n'est lisible que par ses membres —
          // l'appartenance à l'espace seule ne le prouve pas (audit QA1).
          ...(perm.isOwner ? {} : { OR: [{ isPrivate: false }, { membersId: { has: userId } }] }),
        },
      },
      include: {
        // Liste blanche obligatoire : `sender: true` renvoyait
        // encryptedPrivateKey, keyIv et pinSalt déchiffrés (audit QA1).
        sender: { select: PUBLIC_USER_SELECT },
        thread: { select: { id: true, name: true, isPrivate: true, workspaceId: true } },
        reactions: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                avatarUrl: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Find DM messages that contain this file
    const dmMessages = await prisma.dMMessage.findMany({
      where: {
        files: { some: { id: fileId } },
        OR: [
          { senderId: userId },
          { recipientId: userId }
        ]
      },
      include: {
        sender: { select: PUBLIC_USER_SELECT },
        recipient: { select: PUBLIC_USER_SELECT },
        reactions: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                avatarUrl: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json({
      threadMessages,
      dmMessages,
      file
    });

  } 
  catch (error) {
    console.error("Get File Messages Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/files/move - move file on a folder
router.patch('/:spaceId/files/move', checkFilesEnabled, validateRequest(validators.moveFileSchema), async (req: Request, res: Response): Promise<void> => {

  try {
  
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;
    
    const { fileId, folderId } = req.body;

    if (!fileId) 
    {
      res.status(400).json({ error: 'fileId is required' });
      return;
    }

    const perm = await getPermission(userId, { spaceId });

    if (!perm)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // WorkSpace.membersId est une frontière applicative distincte, appliquée
    // par GET /:spaceId mais oubliée par ses routes sœurs : `!perm` ne prouve
    // que l'appartenance à l'ORGANISATION (audit P7).
    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    // Déplacer un fichier n'exigeait AUCUNE permission (audit P7).
    if (!perm.permissions['FILE_ORGANIZE']) {
      res.status(403).json({ error: 'Unauthorized: permission FILE_ORGANIZE requise' });
      return;
    }

    if (folderId && folderId !== 'root') {
      const targetFolder = await prisma.folder.findFirst({
        where: { id: folderId, workspaceId: spaceId },
        select: { id: true },
      });
      if (!targetFolder) {
        res.status(400).json({ error: 'Dossier de destination invalide pour cet espace' });
        return;
      }
    }

    const updatedFile = await prisma.storedFile.update({
      where: {
        id: fileId,
        workspaceId: spaceId
      },
      data: {
        folderId: folderId === 'root' ? null : folderId
      }
    });

    const updatedFileFormatted = { ...updatedFile, size: typeof updatedFile.size === 'bigint' ? Number(updatedFile.size) : updatedFile.size };
    res.json(updatedFileFormatted);
    // Room de l'espace, pas de l'org (audit QI10).
    io.to(`space:${spaceId}`).emit('file-moved', { file: updatedFileFormatted });

  } 
  catch (error) 
  {
    console.error("Move File Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/folders/move - déplacer un dossier dans un dossier
router.patch('/:spaceId/folders/move', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;
    const { folderId, parentId } = req.body;

    if (folderId === parentId) 
    {
      res.status(400).json({ error: "Cannot move folder into itself" });
      return;
    }

    const perm = await getPermission(userId, { spaceId });
    if (!perm)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // WorkSpace.membersId est une frontière applicative distincte, appliquée
    // par GET /:spaceId mais oubliée par ses routes sœurs : `!perm` ne prouve
    // que l'appartenance à l'ORGANISATION (audit P7).
    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    // Déplacer un dossier n'exigeait AUCUNE permission (audit P7).
    if (!perm.permissions['FILE_ORGANIZE']) {
      res.status(403).json({ error: 'Unauthorized: permission FILE_ORGANIZE requise' });
      return;
    }

    if (parentId && parentId !== 'root') {
      const targetParent = await prisma.folder.findFirst({
        where: { id: parentId, workspaceId: spaceId },
        select: { id: true },
      });
      if (!targetParent) {
        res.status(400).json({ error: 'Dossier parent invalide pour cet espace' });
        return;
      }
    }

    const updatedFolder = await prisma.folder.update({
      where: {
        id: folderId,
        workspaceId: spaceId
      },
      data: {
        parentId: parentId === 'root' ? null : parentId
      }
    });

    res.json(updatedFolder);
    io.to(`space:${spaceId}`).emit('folder-moved', { folder: updatedFolder });

  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/spaces/:spaceId/folders - Create new folder
router.post('/:spaceId/folders', checkFilesEnabled, validateRequest(validators.createFolderSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;
    
    const { name, parentId, orgId } = req.body;

    if (!name) 
    {
      res.status(400).json({ error: 'Folder name required' });
      return;
    }

    const perm = await getPermission(userId, { spaceId, orgId });

    // Créer un dossier, c'est déposer du contenu : UPLOAD.
    if (!perm || !perm.permissions['UPLOAD'])
    {
      res.status(403).json({ error: 'Unauthorized: You do not have permission to create folders' });
      return;
    }

    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    // Même validation que PATCH /files/move et /folders/move : un parent d'un
    // autre espace ferait hériter le dossier d'overrides étrangers via
    // resolveFolderOverrides, qui remonte la chaîne des parents (audit P18).
    if (parentId) {
      const parent = await prisma.folder.findFirst({
        where: { id: parentId, workspaceId: spaceId },
        select: { id: true },
      });
      if (!parent) {
        res.status(400).json({ error: 'Dossier parent invalide pour cet espace' });
        return;
      }
    }

    const newFolder = await prisma.folder.create({
      data: {
        name: name,
        workspaceId: spaceId,
        parentId: parentId || null,
        ownerId: userId,
        orgId
      }
    });

    res.status(201).json(newFolder);
    emitFolderEvent('folder-added', newFolder);

  } catch (error) {
    console.error("Erreur création dossier:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/folders/:folderId - Update folder
router.patch('/:spaceId/folders/:folderId', checkFilesEnabled, validateRequest(validators.updateFolderSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const folderId = String(req.params.folderId);
    const userId = req.user!.sub;
    
    const { name, color } = req.body;

    // Résolu sur le dossier : son créateur garde la main, et les surcharges
    // de dossier comptent.
    const perm = await getPermission(userId, { spaceId, folderId });

    // FILE_ORGANIZE et appartenance à l'espace : être membre de l'org
    // suffisait (audit QA12).
    if (!perm || !perm.permissions['FILE_ORGANIZE'] || !(await isSpaceMember(userId, spaceId, perm)))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Vérifie que folderId appartient bien à spaceId (le permission check ci-dessus
    // ne porte que sur spaceId/orgId, pas sur folderId) — sinon un membre légitime
    // de son propre space pourrait modifier le dossier d'un autre space par ID.
    const existingFolder = await prisma.folder.findFirst({
      where: { id: folderId, workspaceId: spaceId }
    });
    if (!existingFolder) {
      res.status(404).json({ error: 'Folder not found in this space' });
      return;
    }

    const newFolder = await prisma.folder.update({
      where: { id: folderId },
      data: {
        name: name,
        color: color,
      }
    });

    res.status(201).json(newFolder);
    emitFolderEvent('folder-updated', newFolder);

  } catch (error) {
    console.error("Erreur création dossier:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// DELETE /api/spaces/:spaceId/folders/:folderId - Delete folder
router.delete('/:spaceId/folders/:folderId', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const folderId = String(req.params.folderId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });
    // Membre de l'espace, pas seulement de l'org (audit QA12).
    if (!perm || !perm.permissions['FILE_DELETE'] || !(await isSpaceMember(userId, spaceId, perm)))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const allFolders = await prisma.folder.findMany({
      where: { workspaceId: spaceId }
    });

    const getChildFolderIds = (parentId: string): string[] => {
      const children = allFolders.filter(f => f.parentId === parentId);
      let ids = [parentId];
      children.forEach(child => {
        ids = [...ids, ...getChildFolderIds(child.id)];
      });
      return ids;
    };

    const targetFolderIds = getChildFolderIds(folderId);

    const filesToDelete = await prisma.storedFile.findMany({
      where: {
        workspaceId: spaceId,
        folderId: { in: targetFolderIds }
      }
    });

    for (const file of filesToDelete) {
      await fileManager.deleteFile(file.id).catch(console.error);
    }

    await prisma.folder.deleteMany({
      where: { id: folderId, workspaceId: spaceId }
    });

    res.status(204).send();

    // Room de l'espace, pas de l'org (audit QI10).
    emitFolderDeleted(folderId, spaceId);

  } catch (error) {
    console.error("Delete Folder Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/spaces/:spaceId/folders - Get root folders
router.get('/:spaceId/folders', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const spaceId = String(req.params.spaceId);

    const perm = await getPermission(userId, { spaceId });
    if (!perm) 
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // WorkSpace.membersId est une frontière applicative distincte, appliquée
    // par GET /:spaceId mais oubliée par ses routes sœurs : `!perm` ne prouve
    // que l'appartenance à l'ORGANISATION (audit P7).
    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
      return;
    }

    if (!perm.permissions['VIEW']) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const [rootFolders, space] = await Promise.all([
      prisma.folder.findMany({ where: { workspaceId: spaceId, parentId: null } }),
      prisma.workSpace.findUnique({ where: { id: spaceId }, select: { orgId: true } }),
    ]);
    const { folders } = space
      ? await filterVisibleFileTree(userId, space.orgId, perm, rootFolders, [])
      : { folders: [] as typeof rootFolders };
    
    folders.sort((a, b) => a.name.localeCompare(b.name));

    res.json(folders);

  } catch (error) {
    console.error("Get Root Folders Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/orgs/:orgId/spaces - Get all workspaces for organization
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    // Appartenance à l'org revérifiée, pas seulement membersId (audit QA2).
    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const workspaces = await prisma.workSpace.findMany({
      where: { orgId, membersId: { has: userId } },
      include: {
        categories: {
          orderBy: { index: 'asc' },
        },
        threads: {
          where: { OR: [ { isPrivate: false }, { membersId: { has: userId } } ] },
          orderBy: { index: 'asc' },
        },
      },
    });

    const response: WorkSpace[] = workspaces.map((workspace: any) => parsePrismaWorkSpace(workspace));

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// POST /api/spaces/org/:orgId/ - Create workspace
router.post('/org/:orgId', validateRequest(validators.createWorkSpaceSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const orgId = String(req.params.orgId);
    const { name, logo, membersId } = req.body;
    const userId = req.user!.sub;

    const result = await createSpaceMeta(userId, orgId, { name, logo, membersId });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.status(201).json(result.data);

  }
  catch (error) {
    console.error("Erreur création Workspace:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// PATCH /api/spaces/:spaceId - Update workspace
router.patch('/:spaceId', validateRequest(validators.updateWorkSpaceSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const spaceId = String(req.params.spaceId);
      const { name, logo } = req.body;
      const userId = req.user!.sub;

      const result = await updateSpaceMeta(userId, spaceId, { name, logo });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.json(result.data);

    }
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// GET /api/spaces/:spaceId/keys - Get current user's keys for all threads in workspace
router.get('/:spaceId/keys', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const spaceId = String(req.params.spaceId);

    // Aucun contrôle auparavant : un ex-membre relisait ses clés (audit QA2).
    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const keys = await prisma.threadKey.findMany({
      where: {
        userId,
        thread: { workspaceId: spaceId }
      }
    });

    res.json(keys);
  } catch (error) {
    console.error("Erreur récupération clés:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/spaces/:spaceId/leave - Current user leaves the workspace
// PATCH /:spaceId/members est réservé au propriétaire : un simple membre qui
// voulait partir s'y faisait refuser (403) et restait membre en base.
router.post('/:spaceId/leave', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const spaceId = String(req.params.spaceId);

    const workspace = await prisma.workSpace.findFirst({ where: { id: spaceId } });
    if (!workspace || !workspace.membersId.includes(userId))
    {
      res.status(404).json({ error: 'WorkSpace not found' });
      return;
    }

    // Le propriétaire garde un accès total via ownerId (cf. resolvePermission) :
    // le laisser "partir" ne lui retirerait rien et orphelinerait l'espace.
    if (workspace.ownerId === userId)
    {
      res.status(403).json({ error: "Le propriétaire ne peut pas quitter son espace, il doit le supprimer." });
      return;
    }

    const membersId = workspace.membersId.filter(id => id !== userId);

    // Pas d'opérateur "retirer d'un tableau" côté Prisma : on relit les lignes
    // qui contiennent l'utilisateur et on réécrit leur membersId filtré.
    const [categories, threads] = await Promise.all([
      prisma.category.findMany({
        where: { workspaceId: spaceId, membersId: { has: userId } },
        select: { id: true, membersId: true }
      }),
      prisma.thread.findMany({
        where: { workspaceId: spaceId, membersId: { has: userId } },
        select: { id: true, membersId: true }
      })
    ]);

    await prisma.$transaction([
      prisma.workSpace.update({
        where: { id: spaceId },
        data: { membersId }
      }),
      ...categories.map(c => prisma.category.update({
        where: { id: c.id },
        data: { membersId: c.membersId.filter(id => id !== userId) }
      })),
      ...threads.map(t => prisma.thread.update({
        where: { id: t.id },
        data: { membersId: t.membersId.filter(id => id !== userId) }
      })),
      prisma.threadKey.deleteMany({
        where: { userId, thread: { workspaceId: spaceId } }
      }),
      prisma.workspaceKey.deleteMany({
        where: { userId, workspaceId: spaceId }
      })
    ]);

    // Sortir toutes les sessions de l'utilisateur de la room du space, puis
    // prévenir toute l'org (même room que space:update, cf. websocket/routes/space.ts).
    io.in(`user:${userId}`).socketsLeave(`space:${spaceId}`);
    io.to(`org:${workspace.orgId}`).emit('space:updated', {
      orgId: workspace.orgId,
      spaceId,
      data: { name: workspace.name, logo: workspace.logo, members: membersId }
    });

    res.status(200).json({ success: true, membersId });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/members - Update workspace members
router.patch('/:spaceId/members', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const spaceId = String(req.params.spaceId);
    const { membersId, keys } = req.body;

    const membersSchema = z.object({
      membersId: z.array(z.string()),
      keys: z.array(z.object({
        threadId: z.string(),
        keys: z.array(z.object({
          userId: z.string(),
          encryptedKey: z.string()
        })),
        // FC4 §2 : une ThreadKey par entrée, donc une enveloppe par entrée.
        commitment: z.string().max(200).optional(),
        signature: z.string().max(200).optional(),
      })).optional()
    });

    const parsed = membersSchema.safeParse({ membersId, keys });

    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid payload format' });
      return;
    }

    const workspace = await prisma.workSpace.findFirst({ where: { id: spaceId } });
    if (!workspace) 
    {
      res.status(404).json({ error: 'WorkSpace not found' });
      return;
    }
    if (workspace.ownerId !== userId)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const submittedKeys = parsed.data.keys ?? [];

    // 1. Every targeted thread must belong to THIS space. The Zod schema
    //    only validates that threadId is a string, never its scope.
    const submittedThreadIds = [...new Set(submittedKeys.map(t => t.threadId))];
    if (submittedThreadIds.length > 0) {
      const validThreads = await prisma.thread.count({
        where: { id: { in: submittedThreadIds }, workspaceId: spaceId }
      });
      if (validThreads !== submittedThreadIds.length) {
        res.status(403).json({ error: "Un ou plusieurs salons n'appartiennent pas à cet espace" });
        return;
      }
    }

    // 2. Every key recipient must be a member of the organization.
    const recipientIds = [...new Set(submittedKeys.flatMap(t => t.keys.map(k => k.userId)))];
    if (recipientIds.length > 0) {
      const validMembers = await prisma.orgMember.count({
        where: { userId: { in: recipientIds }, organizationId: workspace.orgId }
      });
      if (validMembers !== recipientIds.length) {
        res.status(403).json({ error: "Un ou plusieurs destinataires ne sont pas membres de l'organisation" });
        return;
      }
    }

    // 3. Same for members assigned to the space itself.
    if (parsed.data.membersId.length > 0) {
      const validSpaceMembers = await prisma.orgMember.count({
        where: { userId: { in: parsed.data.membersId }, organizationId: workspace.orgId }
      });
      if (validSpaceMembers !== parsed.data.membersId.length) {
        res.status(400).json({ error: "Un ou plusieurs membres ne font pas partie de l'organisation" });
        return;
      }
    }

    const operations = [

      prisma.workSpace.update({
        where: { id: spaceId },
        data: { membersId }
      }),

      prisma.category.updateMany({
        where: { workspaceId: spaceId },
        data: { membersId }
      }),

      prisma.thread.updateMany({
        where: { workspaceId: spaceId, isPrivate: false },
        data: { membersId }
      }),

      // Création uniquement : une copie existante n'est jamais remplacée
      // (audit QW5, même règle que /key/share et distribute-thread-keys).
      prisma.threadKey.createMany({
        data: submittedKeys.flatMap((threadKeys) =>
          threadKeys.keys.map((k) => ({
            userId: k.userId,
            encryptedKey: k.encryptedKey,
            threadId: threadKeys.threadId,
            creatorId: userId,
            commitment: threadKeys.commitment ?? null,
            signature: threadKeys.signature ?? null,
          }))
        ),
        skipDuplicates: true
      })
    ];

    await prisma.$transaction(operations);

    // Les membres retirés perdent tout ce que /leave aurait nettoyé : salons
    // privés, clés de salon et d'espace, rooms WebSocket (audit QW3).
    const nextMemberIds = new Set(parsed.data.membersId);
    const removedUserIds = (workspace.membersId || []).filter(
      id => !nextMemberIds.has(id) && id !== workspace.ownerId
    );
    await revokeSpaceMembership(spaceId, removedUserIds);

    // Nouveaux membres uniquement (jamais présents dans membersId avant
    // cette requête) — sans ça, chaque simple réédition de la liste (même
    // sans changement, ou avec un retrait) aurait renvoyé une notification
    // "ajouté" à tout le monde. Exclut aussi le propriétaire lui-même s'il
    // s'était laissé dans la liste.
    const previousMemberIds = new Set(workspace.membersId || []);
    const newlyAddedUserIds = parsed.data.membersId.filter(
      id => !previousMemberIds.has(id) && id !== userId
    );

    if (newlyAddedUserIds.length > 0) {
      const adder = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, avatarUrl: true } });

      await Promise.all(newlyAddedUserIds.map(async (addedUserId) => {
        try {
          const notification = await createAndSendNotification({
            userId: addedUserId,
            senderId: userId,
            type: 'WORKSPACE_ADDED',
            title: 'Ajouté à un espace',
            body: `${adder?.name || 'Quelqu\'un'} vous a ajouté à ${workspace.name}`,
            data: {
              spaceId,
              orgId: workspace.orgId,
              route: `/${workspace.orgId}/${spaceId}`
            },
            metadata: {
              senderName: adder?.name,
              senderAvatar: adder?.avatarUrl,
              spaceName: workspace.name
            }
          });
          io.to(`user:${addedUserId}`).emit('notification:push', notification);
        } catch (e) {
          console.error('[Spaces] Échec de la notification d\'ajout au workspace:', e);
        }
      }));
    }

    res.status(200).json({ success: true, membersId });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});



// DELETE /api/spaces/:spaceId - Delete workspace
router.delete('/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;
    const deleteFiles = req.query.deleteFiles === 'true';

    // Vérifier les permissions de l'utilisateur
    const perm = await getPermission(userId, { spaceId });
    if (!perm || (!perm.isOwner && !perm.permissions['SPACE_DELETE'])) {
      res.status(403).json({ error: 'Forbidden: You do not have permission to delete this workspace' });
      return;
    }

    // Les pièces jointes des messages des salons de cet espace sont de toute
    // façon condamnées : Thread -> Message -> StoredFile sont tous en
    // onDelete: Cascade, leurs lignes disparaissent quoi qu'il arrive. Seul
    // fileManager.deleteFile() supprime le blob chiffré sur disque — sans ça
    // il resterait orphelin (même bug déjà corrigé pour les tâches et les
    // salons pris individuellement).
    const threadAttachments = await prisma.storedFile.findMany({
      where: { message: { thread: { workspaceId: spaceId } } },
      select: { id: true }
    });
    for (const file of threadAttachments) {
      await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /spaces] Failed to delete thread attachment file', file.id, err));
    }

    // Fichiers et dossiers du gestionnaire de fichiers de l'espace (hors
    // pièces jointes de messages) : WorkSpace -> StoredFile/Folder sont en
    // onDelete: SetNull, ils survivraient orphelins par défaut — on ne les
    // supprime que si l'utilisateur l'a explicitement demandé.
    if (deleteFiles) {
      const spaceFiles = await prisma.storedFile.findMany({
        where: { workspaceId: spaceId },
        select: { id: true }
      });
      for (const file of spaceFiles) {
        await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /spaces] Failed to delete workspace file', file.id, err));
      }

      await prisma.folder.deleteMany({ where: { workspaceId: spaceId } });
    }

    await prisma.workSpace.delete({
      where: { id: spaceId },
    });

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
  
});

export default router;

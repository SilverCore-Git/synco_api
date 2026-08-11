import express, { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import { WorkSpace } from '@/types/types.js';
import parsePrismaWorkSpace from '@/utils/parsePrismaWorkSpace.js';
import getPermission from '@/utils/getPermission.js';
import { checkFilesEnabled } from '../middleware/filesModule.js';
import { z } from 'zod';
import { fileManager } from '@/cdn/FileManager.js';
import { io } from '@/websocket/ws.js';

const router = Router();

// ============================================
// Workspace Keys (E2EE)
// ============================================

// GET /api/spaces/:spaceId/key - Get the user's encrypted WorkspaceKey
router.get('/:spaceId/key', async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Get the latest version of the key for this user
    const key = await prisma.workspaceKey.findFirst({
      where: { workspaceId: spaceId, userId },
      orderBy: { version: 'desc' }
    });

    if (!key) {
      res.status(404).json({ error: 'Key not found' });
      return;
    }

    res.json(key);
  } catch (error) {
    console.error("GET Workspace Key Error:", error);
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

    const workspace = await prisma.workSpace.findUnique({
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
router.post('/:spaceId/key', express.json(), async (req: Request, res: Response): Promise<void> => {
  try {
    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;
    const { keys, version } = req.body; // keys is an array of { userId, encryptedKey }

    const perm = await getPermission(userId, { spaceId });
    if (!perm || perm.permissions['SPACE_MANAGE'] !== 'ALLOW') {
      res.status(403).json({ error: 'Unauthorized. Only admins can distribute keys.' });
      return;
    }

    if (!keys || !Array.isArray(keys) || typeof version !== 'number') {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }

    const createData = keys.map((k: any) => ({
      workspaceId: spaceId,
      userId: k.userId,
      version: version,
      encryptedKey: k.encryptedKey
    }));

    await prisma.workspaceKey.createMany({
      data: createData,
      skipDuplicates: true
    });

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

    const workspace = await prisma.workSpace.findUnique({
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

    const [folders, files] = await Promise.all([
      prisma.folder.findMany({
        where: { workspaceId: spaceId },
        include: { _count: { select: { folderPermissions: true } } }
      }).then(f => f.sort((a, b) => a.name.localeCompare(b.name))),
      prisma.storedFile.findMany({
        where: { workspaceId: spaceId },
        include: { _count: { select: { filePermissions: true } } },
        orderBy: { createdAt: 'desc' }
      })
    ]);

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

// DELETE /api/spaces/:spaceId/files/:fileId - Delete a file
router.delete('/:spaceId/files/:fileId', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const fileId = String(req.params.fileId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { spaceId });

    if (!perm || perm.permissions['CONTENT_DELETE'] !== 'ALLOW') {
      res.status(403).json({ error: 'Unauthorized' });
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

    // Delete the file
    await prisma.storedFile.delete({
      where: { id: fileId }
    });

    res.status(204).send();

    if (file) {
      io.to(`org:${file.orgId}`).emit('file-deleted', { fileId, workspaceId: spaceId });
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
        thread: { workspaceId: spaceId }
      },
      include: {
        sender: true,
        thread: true,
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
        sender: true,
        recipient: true,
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
    io.to(`org:${updatedFile.orgId}`).emit('file-moved', { file: updatedFileFormatted });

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
    io.to(`org:${updatedFolder.orgId}`).emit('folder-moved', { folder: updatedFolder });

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

    if (!perm || perm.permissions['FOLDER_CREATE'] !== 'ALLOW') 
    {
      res.status(403).json({ error: 'Unauthorized: You do not have permission to create folders' });
      return;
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
    io.to(`org:${newFolder.orgId}`).emit('folder-added', { folder: newFolder });

  } catch (error) {
    console.error("Erreur création dossier:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/folders/:folderId - Update folder
router.patch('/:spaceId/folders/:folderId', checkFilesEnabled, async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const folderId = String(req.params.folderId);
    const userId = req.user!.sub;
    
    const { name, color, orgId } = req.body;

    if (!name || !color) 
    {
      res.status(400).json({ error: 'Folder name and color required' });
      return;
    }

    const perm = await getPermission(userId, { spaceId, orgId });

    if (!perm) 
    {
      res.status(403).json({ error: 'Unauthorized' });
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
    io.to(`org:${newFolder.orgId}`).emit('folder-updated', { folder: newFolder });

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
    if (!perm || perm.permissions['FOLDER_DELETE'] !== 'ALLOW') 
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

    await prisma.folder.delete({
      where: { id: folderId, workspaceId: spaceId }
    });

    res.status(204).send();

    const folder = await prisma.folder.findUnique({ where: { id: folderId } });
    if (folder) {
      io.to(`org:${folder.orgId}`).emit('folder-deleted', { folderId, workspaceId: spaceId });
    } else {
      // Find orgId from space since folder is deleted
      const space = await prisma.workSpace.findUnique({ where: { id: spaceId } });
      if (space) io.to(`org:${space.orgId}`).emit('folder-deleted', { folderId, workspaceId: spaceId });
    }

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

    const folders = await prisma.folder.findMany({
      where: { workspaceId: spaceId, parentId: null }
    });
    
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

    // Permission check: check if the user has CREATE_SPACE permission
    const perm = await getPermission(userId, { orgId });
    if (!perm || perm.permissions['SPACE_CREATE'] !== 'ALLOW') {
      res.status(403).json({ error: 'Forbidden: you do not have permission to create workspaces' });
      return;
    }

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const workspace = await prisma.workSpace.create({
        data: {
          orgId,
          name,
          ownerId: userId,
          membersId: membersId,
          logo: logo || '',
          categories: {
            create: [
              { 
                name: 'Salons textuels',
                index: 0,
                ownerId: userId,
                membersId: membersId, 
              },
              { 
                name: 'Salons vocaux',
                index: 1,
                ownerId: userId,
                membersId: membersId, 
              }
            ]
          }
        },
        include: { categories: true }
      });

    if (!workspace) throw new Error("Workspace creation failed");

    const response: WorkSpace = parsePrismaWorkSpace(workspace);
    res.status(201).json(response);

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

      // Permission check: must be space owner or org ADMIN/OWNER
      const perm = await getPermission(userId, { spaceId });
      if (!perm || (perm.role !== 'OWNER' && perm.permissions['SPACE_MANAGE'] !== 'ALLOW')) {
        res.status(403).json({ error: 'Forbidden: you do not have permission to update this workspace' });
        return;
      }

      const workspace = await prisma.workSpace.update({
        where: { id: spaceId },
        data: {
          ...(name && { name }),
          ...(logo && { logo }),
        },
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

      const response: WorkSpace = parsePrismaWorkSpace(workspace);

      res.json(response);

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
        }))
      })).optional()
    });

    const parsed = membersSchema.safeParse({ membersId, keys });

    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid payload format' });
      return;
    }

    const workspace = await prisma.workSpace.findUnique({ where: { id: spaceId } });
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

    const threads = await prisma.thread.findMany({
      where: { workspaceId: spaceId }
    });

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

      ...(keys || []).flatMap((threadKeys: any) =>
        threadKeys.keys.map((k: { userId: string; encryptedKey: string }) =>
          prisma.threadKey.upsert({
            where: {
              threadId_userId: {
                threadId: threadKeys.threadId,
                userId: k.userId
              }
            },
            update: {
              encryptedKey: k.encryptedKey
            },
            create: {
              userId: k.userId,
              encryptedKey: k.encryptedKey,
              threadId: threadKeys.threadId
            }
          })
        )
      )
    ];

    await prisma.$transaction(operations);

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

    // Vérifier les permissions de l'utilisateur
    const perm = await getPermission(userId, { spaceId });
    if (!perm || (perm.role !== 'OWNER' && perm.permissions['SPACE_DELETE'] !== 'ALLOW')) {
      res.status(403).json({ error: 'Forbidden: You do not have permission to delete this workspace' });
      return;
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

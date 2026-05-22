import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import { WorkSpace } from '@/types/types';
import parsePrismaWorkSpace from '@/utils/parsePrismaWorkSpace';
import getPermission from '@/utils/getPermission';

const router = Router();

// GET /api/spaces/:spaceId - Get workspace with categories and threads
router.get('/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { spaceId } = req.params;
    const userId = req.user.sub;

    const workspace = await prisma.workSpace.findUnique({
      where: { id: spaceId, membersId: { has: userId } },
      include: {
        categories: {
          orderBy: { index: 'asc' },
        },
        threads: {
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
router.get('/:spaceId/files', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user.sub;

    const perm = await getPermission(userId, { spaceId });

    if (!perm)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const [folders, files] = await Promise.all([
      prisma.folder.findMany({
        where: { workspaceId: spaceId },
        orderBy: { name: 'asc' }
      }),
      prisma.storedFile.findMany({
        where: { workspaceId: spaceId },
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

// PATCH /api/spaces/:spaceId/files/move - move file on a folder
router.patch('/:spaceId/files/move', async (req: Request, res: Response): Promise<void> => {

  try {
  
    const spaceId = String(req.params.spaceId);
    const userId = req.user.sub;
    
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

    res.json({ ...updatedFile, size: typeof updatedFile.size === 'bigint' ? Number(updatedFile.size) : updatedFile.size, });

  } 
  catch (error) 
  {
    console.error("Move File Error:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/folders/move - déplacer un dossier dans un dossier
router.patch('/:spaceId/folders/move', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user.sub;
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

  } catch (error) {
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/spaces/:spaceId/folders - Create new folder
router.post('/:spaceId/folders', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user.sub;
    
    const { name, parentId, orgId } = req.body;

    if (!name) 
    {
      res.status(400).json({ error: 'Folder name required' });
      return;
    }

    const perm = await getPermission(userId, { spaceId, orgId });

    if (!perm) 
    {
      res.status(403).json({ error: 'Unauthorized' });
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

  } catch (error) {
    console.error("Erreur création dossier:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/spaces/:spaceId/folders/:folderId - Update folder
router.patch('/:spaceId/folders/:folderId', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const folderId = String(req.params.folderId);
    const userId = req.user.sub;
    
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

  } catch (error) {
    console.error("Erreur création dossier:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/orgs/:orgId/spaces - Get all workspaces for organization
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { orgId } = req.params;
    const userId = req.user.sub;

    const workspaces = await prisma.workSpace.findMany({
      where: { orgId, membersId: { has: userId } },
      include: {
        categories: {
          orderBy: { index: 'asc' },
        },
        threads: {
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
router.post('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {
    
    const { orgId } = req.params;
    const { name, logo, membersId } = req.body;
    const userId = req.user.sub;

    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const workspace = await prisma.$transaction(async (tx: any) => {

      // create workspace and base catégories
      const newWorkspace = await tx.workSpace.create({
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

      const textCat = newWorkspace.categories.find((c: any) => c.name === 'Salons textuels');
      const vocalCat = newWorkspace.categories.find((c: any) => c.name === 'Salons vocaux');

      // create default threads
      await tx.thread.createMany({
        data: [
          {
            name: 'général',
            index: 0,
            type: 'text',
            organizationId: orgId,
            workspaceId: newWorkspace.id,
            categoryId: textCat!.id,
            ownerId: userId,
            membersId: membersId,
          },
          {
            name: 'Général',
            index: 0,
            type: 'vocal',
            organizationId: orgId,
            workspaceId: newWorkspace.id,
            categoryId: vocalCat!.id,
            ownerId: userId,
            membersId: membersId,
          }
        ]
      });

      // get object with good relations
      return await tx.workSpace.findUnique({
        where: { id: newWorkspace.id },
        include: {
          categories: {
            include: { threads: true },
            orderBy: { index: 'asc' }
          },
          threads: {
            orderBy: { index: 'asc' }
          }
        }
      });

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

      const { spaceId } = req.params;
      const { name, logo } = req.body;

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

// PATCH /api/spaces/:spaceId/members - Update workspace members
router.patch('/:spaceId/members', async (req: Request, res: Response): Promise<void> => {

    try {

      const userId = req.user.sub;
      const { spaceId } = req.params;
      const { membersId } = req.body;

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

      const [updatedWorkspace, _updatedCategories, _updatedThreads] = await prisma.$transaction([
        
        prisma.workSpace.update({
          where: { id: spaceId },
          data: { membersId }
        }),

        prisma.category.updateMany({
          where: { workspaceId: spaceId },
          data: { membersId }
        }),

        prisma.thread.updateMany({
          where: { workspaceId: spaceId },
          data: { membersId }
        })

      ]);

      res.status(200).json({ success: true, membersId: updatedWorkspace.membersId });

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);


// DELETE /api/spaces/:spaceId - Delete workspace
router.delete('/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { spaceId } = req.params;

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

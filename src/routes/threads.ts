import { Router, Request, Response } from 'express';
import * as validators from '../validators/index.js';
import { prisma } from '@/lib/prisma.js';
import { validateRequest } from '../middleware/validation.js';
import { Thread } from '@/types/types.js';
import parsePrismaThread from '@/utils/parsePrismaThread.js';
import getPermission from '@/utils/getPermission.js';

const router = Router();

// GET /api/threads/org/:orgId - Get threads in organization home
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const orgId = String(req.params.orgId);
    const userId = req.user.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const threads = await prisma.thread.findMany({
      where: { organizationId: orgId, membersId: { has: userId } },
      orderBy: { index: 'asc' },
    });

    const response: Thread[] = threads.map((thread: any) => parsePrismaThread(thread));

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/threads/space/:spaceId - Get threads in workspace
router.get('/space/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user.sub;

    const threads = await prisma.thread.findMany({
      where: { workspaceId: spaceId, membersId: { has: userId } },
      orderBy: { index: 'asc' },
    });

    const response: Thread[] = threads.map((thread: any) => parsePrismaThread(thread));

    res.json(response);
    
  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/threads/:threadId - Get thread details
router.get('/:threadId', async (req: Request, res: Response): Promise<void> => {

  try {

    const threadId = String(req.params.threadId);
    const userId = req.user.sub;

    const thread = await prisma.thread.findUnique({
      where: { id: threadId, membersId: { has: userId } },
    });

    if (!thread) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }

    const response: Thread = {
      id: thread.id,
      categoryId: thread.categoryId,
      index: thread.index,
      membersId: thread.membersId,
      ownerId: thread.ownerId,
      name: thread.name,
      type: thread.type as 'text' | 'vocal',
    };

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/threads/org/:orgId - Create thread in organization home
router.post('/org/:orgId', validateRequest(validators.createThreadSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const orgId = String(req.params.orgId);
      const { name, type, index, categoryId, keys } = req.body;
      const userId = req.user.sub;

      const org = await prisma.organization.findUnique({ where: { id: orgId } });
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const category = await prisma.category.findFirst({
        where: { id: categoryId, organizationId: orgId },
      });
      if (!category) 
      {
        res.status(404).json({ error: 'Category not found in this organization' });
        return;
      }

      const calculatedMembers: string[] = keys && keys.length > 0 
        ? keys.map((k: any) => k.userId) 
        : [userId];

      if (!calculatedMembers.includes(userId)) 
      {
        calculatedMembers.push(userId);
      }

      const thread = await prisma.thread.create({
        data: {
          name,
          type,
          index,
          categoryId,
          ownerId: userId,
          membersId: calculatedMembers,
          organizationId: orgId,
          e2eeKeys: type === 'text' && keys && keys.length > 0 ? {
            create: keys.map((k: { userId: string; encryptedKey: string }) => ({
              userId: k.userId,
              encryptedKey: k.encryptedKey
            }))
          } : undefined
        },
      });

      const response: Thread = {
        id: thread.id,
        categoryId: thread.categoryId,
        index: thread.index,
        name: thread.name,
        membersId: thread.membersId,
        ownerId: thread.ownerId,
        type: thread.type as 'text' | 'vocal',
      };

      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

});

// POST /api/threads/space/:spaceId - Create thread in workspace
router.post('/space/:spaceId', validateRequest(validators.createThreadSchema), async (req: Request, res: Response): Promise<void> => {
    
  try {

      const spaceId = String(req.params.spaceId);
      const { name, type, index, categoryId, keys } = req.body;
      const userId = req.user.sub;

      const space = await prisma.workSpace.findUnique({ where: { id: spaceId } });
      if (!space) 
      {
        res.status(404).json({ error: 'WorkSpace not found' });
        return;
      }

      const category = await prisma.category.findFirst({
        where: { id: categoryId, workspaceId: spaceId },
      });
      if (!category) 
      {
        res.status(404).json({ error: 'Category not found in this space' });
        return;
      }

      const calculatedMembers: string[] = keys && keys.length > 0 
        ? keys.map((k: any) => k.userId) 
        : [userId];

      if (!calculatedMembers.includes(userId)) 
      {
        calculatedMembers.push(userId);
      }

      const thread = await prisma.thread.create({
        data: {
          name,
          type,
          index,
          categoryId,
          ownerId: userId,
          membersId: calculatedMembers,
          workspaceId: spaceId,
          e2eeKeys: type === 'text' ? {
            create: keys.map((k: { userId: string; encryptedKey: string }) => ({
              userId: k.userId,
              encryptedKey: k.encryptedKey
            }))
          } : undefined
        },
      });

      const response: Thread = {
        id: thread.id,
        categoryId: thread.categoryId,
        index: thread.index,
        name: thread.name,
        membersId: thread.membersId,
        ownerId: thread.ownerId,
        type: thread.type as 'text' | 'vocal',
      };

      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
    
});

// PATCH /api/threads/:threadId - Update thread
router.patch(
  '/:threadId',
  validateRequest(validators.updateThreadSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const threadId = String(req.params.threadId);
      const userId = req.user.sub;
      const { name, type, index, categoryId } = req.body;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const perm = await getPermission(userId, { threadId });
      if (!perm || perm.role !== 'OWNER' && perm.role !== 'ADMIN') {
        res.status(403).json({ error: 'Forbidden: You do not have permission to update this thread' });
        return;
      }

      const thread = await prisma.thread.update({
        where: { id: threadId },
        data: {
          ...(name && { name }),
          ...(type && { type }),
          ...(index !== undefined && { index }),
          ...(categoryId && { categoryId }),
        },
      });

      const response: Thread = {
        id: thread.id,
        categoryId: thread.categoryId,
        index: thread.index,
        name: thread.name,
        membersId: thread.membersId,
        ownerId: thread.ownerId,
        type: thread.type as 'text' | 'vocal',
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// DELETE /api/threads/:threadId - Delete thread
router.delete('/:threadId', async (req: Request, res: Response): Promise<void> => {
  try {

    const threadId = String(req.params.threadId);
    const userId = req.user.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const perm = await getPermission(userId, { threadId });
    if (!perm || !perm.canDelete) {
      res.status(403).json({ error: 'Forbidden: You do not have permission to delete this thread' });
      return;
    }

    await prisma.thread.delete({
      where: { id: threadId },
    });

    res.status(204).send();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

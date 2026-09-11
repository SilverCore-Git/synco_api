import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';

const router = Router();

// Récupérer les index d'un Workspace
router.get('/workspace/:workspaceId', async (req: Request, res: Response): Promise<void> => {
  try {
    const workspaceId = String(req.params.workspaceId);
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Vérifier que l'utilisateur a accès au workspace
    const workspace = await prisma.workSpace.findFirst({
      where: {
        id: workspaceId,
        membersId: {
          has: userId
        }
      }
    });

    if (!workspace) {
      res.status(403).json({ error: 'Forbidden or Workspace not found' });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { workspaceId }
    });

    const threadKeys = await prisma.threadKey.findMany({
      where: {
        userId,
        thread: {
          workspaceId
        }
      }
    });

    res.json({ indexes, threadKeys });
  } catch (error) {
    console.error('[SearchIndex] Error fetching workspace indexes:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Récupérer les index d'un Thread
router.get('/thread/:threadId', async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { threadId }
    });

    res.json(indexes);
  } catch (error) {
    console.error('[SearchIndex] Error fetching thread indexes:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Récupérer les index personnels (DMs)
router.get('/user', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { userId }
    });

    res.json(indexes);
  } catch (error) {
    console.error('[SearchIndex] Error fetching user indexes:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Créer ou Mettre à jour un index vectoriel
router.post('/', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const { workspaceId, threadId, type, resourceId, encryptedBlob, iv } = req.body;

    if (!type || !resourceId || !encryptedBlob || !iv) {
      res.status(400).json({ error: 'Missing required fields' });
      return;
    }

    if (workspaceId) {
      // Vérifier que l'utilisateur a accès au workspace
      const workspace = await prisma.workSpace.findFirst({
        where: {
          id: workspaceId,
          membersId: {
            has: userId
          }
        }
      });

      if (!workspace) {
        res.status(403).json({ error: 'Forbidden or Workspace not found' });
        return;
      }
    }

    // Upsert the index
    const index = await prisma.encryptedSearchIndex.create({
      data: {
        workspaceId: workspaceId || null,
        threadId: threadId || null,
        userId: workspaceId ? null : userId,
        type,
        resourceId,
        encryptedBlob,
        iv
      }
    });

    res.status(201).json(index);
  } catch (error) {
    console.error('[SearchIndex] Error saving index:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;

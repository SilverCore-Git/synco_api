import { Router, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { AuthenticatedRequest } from '../middleware/auth.js';

const router = Router();

// Récupérer les index d'un Workspace
router.get('/workspace/:workspaceId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { workspaceId } = req.params;
    const userId = req.user?.sub;

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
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
      return res.status(403).json({ error: 'Forbidden or Workspace not found' });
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
router.get('/thread/:threadId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { threadId } = req.params;
    const userId = req.user?.sub;

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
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
router.get('/user', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.sub;

    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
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
router.post('/', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { workspaceId, threadId, type, resourceId, encryptedBlob, iv } = req.body;

    if (!type || !resourceId || !encryptedBlob || !iv) {
      return res.status(400).json({ error: 'Missing required fields' });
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
        return res.status(403).json({ error: 'Forbidden or Workspace not found' });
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

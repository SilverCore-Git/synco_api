import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import { User } from '../types';

const router = Router();
const prisma = new PrismaClient();

// GET /api/users/me - Get current user profile
router.get('/me', async (req: Request, res: Response): Promise<void> => {
  try {
    const clerkId = req.userId;

    if (!clerkId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { clerkId },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const response: User = {
      id: user.id,
      clerkId: user.clerkId,
      email: user.email,
      name: user.name || undefined,
      publicKey: user.publicKey || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/users/:userId - Get user profile
router.get('/:userId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { userId } = req.params;

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const response: User = {
      id: user.id,
      clerkId: user.clerkId,
      email: user.email,
      name: user.name || undefined,
      publicKey: user.publicKey || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PATCH /api/users/me/publicKey - Update current user's public key
router.patch(
  '/me/publicKey',
  validateRequest(validators.updateUserPublicKeySchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const clerkId = req.userId;
      const { publicKey } = req.body;

      if (!clerkId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      // Find or create user
      let user = await prisma.user.findUnique({ where: { clerkId } });

      if (!user) {
        // Create new user if doesn't exist
        // Note: In production, this might be done via a webhook from Clerk
        res.status(404).json({ error: 'User not found' });
        return;
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: { publicKey },
      });

      const response: User = {
        id: user.id,
        clerkId: user.clerkId,
        email: user.email,
        name: user.name || undefined,
        publicKey: user.publicKey || undefined,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

export default router;

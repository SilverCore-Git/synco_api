import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { requireThreadAccess } from '@/utils/access.js';
import { validateRequest } from '@/middleware/validation.js';
import { reactionSchema } from '@/validators/index.js';

const router = Router();

async function canAccessMessageThread(userId: string, messageId: string): Promise<boolean> {
  const message = await prisma.message.findUnique({
    where: { id: messageId },
    select: { threadId: true },
  });
  if (!message) return false;
  // Se réduisait à `!!perm`, donc à l'appartenance à l'organisation : un
  // non-membre pouvait réagir à un message de salon privé, et révéler ainsi
  // sa présence dans le salon (audit P6).
  const access = await requireThreadAccess(userId, message.threadId);
  return access.ok;
}

async function canAccessDmMessage(userId: string, dmMessageId: string): Promise<boolean> {
  const dm = await prisma.dMMessage.findUnique({
    where: { id: dmMessageId },
    select: { senderId: true, recipientId: true },
  });
  if (!dm) return false;
  return dm.senderId === userId || dm.recipientId === userId;
}

// POST /api/messages/:messageId/reactions - Add reaction to a thread message
router.post('/messages/:messageId/reactions', validateRequest(reactionSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const messageId = String(req.params.messageId);
    const userId = req.user!.sub;
    const { emoji } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!emoji) {
      res.status(400).json({ error: 'Emoji is required' });
      return;
    }

    if (!(await canAccessMessageThread(userId, messageId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Check if user already has this reaction
    const existingReaction = await prisma.messageReaction.findUnique({
      where: {
        messageId_userId_emoji: {
          messageId,
          userId,
          emoji
        }
      }
    });

    if (existingReaction) {
      // Remove the reaction (toggle off)
      await prisma.messageReaction.delete({
        where: {
          id: existingReaction.id
        }
      });
      
      // Get updated reactions count for this message
      const reactions = await prisma.messageReaction.findMany({
        where: { messageId }
      });
      
      // Group by emoji and count
      const reactionsCount = reactions.reduce((acc: Record<string, number>, reaction) => {
        acc[reaction.emoji] = (acc[reaction.emoji] || 0) + 1;
        return acc;
      }, {});

      res.status(200).json({
        action: 'removed',
        emoji,
        reactions: reactionsCount
      });
      return;
    }

    // Add new reaction
    const newReaction = await prisma.messageReaction.create({
      data: {
        messageId,
        userId,
        emoji
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatarUrl: true
          }
        }
      }
    });

    // Get updated reactions count for this message
    const reactions = await prisma.messageReaction.findMany({
      where: { messageId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatarUrl: true
          }
        }
      }
    });
    
    // Group by emoji and count
    const reactionsCount = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
      if (!acc[reaction.emoji]) {
        acc[reaction.emoji] = { count: 0, users: [] };
      }
      acc[reaction.emoji].count++;
      acc[reaction.emoji].users.push(reaction.user);
      return acc;
    }, {});

    res.status(201).json({
      action: 'added',
      reaction: newReaction,
      reactions: reactionsCount
    });

  } catch (error) {
    console.error('Error adding message reaction:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/messages/:messageId/reactions/:emoji - Remove specific reaction from a thread message
router.delete('/messages/:messageId/reactions/:emoji', async (req: Request, res: Response): Promise<void> => {
  try {
    const messageId = String(req.params.messageId);
    const userId = req.user!.sub;
    const emojiParsed = reactionSchema.safeParse({ emoji: req.params.emoji });
    if (!emojiParsed.success) {
      res.status(400).json({ error: 'Emoji invalide' });
      return;
    }
    const emoji = emojiParsed.data.emoji;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!(await canAccessMessageThread(userId, messageId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Find and delete the specific reaction
    const reaction = await prisma.messageReaction.findUnique({
      where: {
        messageId_userId_emoji: {
          messageId,
          userId,
          emoji
        }
      }
    });

    if (!reaction) {
      res.status(404).json({ error: 'Reaction not found' });
      return;
    }

    await prisma.messageReaction.delete({
      where: { id: reaction.id }
    });

    // Get updated reactions count
    const reactions = await prisma.messageReaction.findMany({
      where: { messageId }
    });
    
    const reactionsCount = reactions.reduce((acc: Record<string, number>, reaction) => {
      acc[reaction.emoji] = (acc[reaction.emoji] || 0) + 1;
      return acc;
    }, {});

    res.status(200).json({
      action: 'removed',
      emoji,
      reactions: reactionsCount
    });

  } catch (error) {
    console.error('Error removing message reaction:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/messages/:messageId/reactions - Get all reactions for a message
router.get('/messages/:messageId/reactions', async (req: Request, res: Response): Promise<void> => {
  try {
    const messageId = String(req.params.messageId);
    const userId = req.user!.sub;

    if (!(await canAccessMessageThread(userId, messageId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const reactions = await prisma.messageReaction.findMany({
      where: { messageId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatarUrl: true
          }
        }
      }
    });

    // Group by emoji with count and users
    const groupedReactions = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
      if (!acc[reaction.emoji]) {
        acc[reaction.emoji] = { count: 0, users: [] };
      }
      acc[reaction.emoji].count++;
      acc[reaction.emoji].users.push(reaction.user);
      return acc;
    }, {});

    res.status(200).json(groupedReactions);

  } catch (error) {
    console.error('Error getting message reactions:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/dm/:dmMessageId/reactions - Add reaction to a DM message
router.post('/dm/:dmMessageId/reactions', validateRequest(reactionSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const dmMessageId = String(req.params.dmMessageId);
    const userId = req.user!.sub;
    const { emoji } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!emoji) {
      res.status(400).json({ error: 'Emoji is required' });
      return;
    }

    if (!(await canAccessDmMessage(userId, dmMessageId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Check if user already has this reaction
    const existingReaction = await prisma.dMMessageReaction.findUnique({
      where: {
        dmMessageId_userId_emoji: {
          dmMessageId,
          userId,
          emoji
        }
      }
    });

    if (existingReaction) {
      // Remove the reaction (toggle off)
      await prisma.dMMessageReaction.delete({
        where: {
          id: existingReaction.id
        }
      });
      
      // Get updated reactions count for this DM message
      const reactions = await prisma.dMMessageReaction.findMany({
        where: { dmMessageId }
      });
      
      const reactionsCount = reactions.reduce((acc: Record<string, number>, reaction) => {
        acc[reaction.emoji] = (acc[reaction.emoji] || 0) + 1;
        return acc;
      }, {});

      res.status(200).json({
        action: 'removed',
        emoji,
        reactions: reactionsCount
      });
      return;
    }

    // Add new reaction
    const newReaction = await prisma.dMMessageReaction.create({
      data: {
        dmMessageId,
        userId,
        emoji
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatarUrl: true
          }
        }
      }
    });

    // Get updated reactions count for this DM message
    const reactions = await prisma.dMMessageReaction.findMany({
      where: { dmMessageId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatarUrl: true
          }
        }
      }
    });
    
    const reactionsCount = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
      if (!acc[reaction.emoji]) {
        acc[reaction.emoji] = { count: 0, users: [] };
      }
      acc[reaction.emoji].count++;
      acc[reaction.emoji].users.push(reaction.user);
      return acc;
    }, {});

    res.status(201).json({
      action: 'added',
      reaction: newReaction,
      reactions: reactionsCount
    });

  } catch (error) {
    console.error('Error adding DM reaction:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/dm/:dmMessageId/reactions/:emoji - Remove specific reaction from a DM message
router.delete('/dm/:dmMessageId/reactions/:emoji', async (req: Request, res: Response): Promise<void> => {
  try {
    const dmMessageId = String(req.params.dmMessageId);
    const userId = req.user!.sub;
    const emojiParsed = reactionSchema.safeParse({ emoji: req.params.emoji });
    if (!emojiParsed.success) {
      res.status(400).json({ error: 'Emoji invalide' });
      return;
    }
    const emoji = emojiParsed.data.emoji;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!(await canAccessDmMessage(userId, dmMessageId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Find and delete the specific reaction
    const reaction = await prisma.dMMessageReaction.findUnique({
      where: {
        dmMessageId_userId_emoji: {
          dmMessageId,
          userId,
          emoji
        }
      }
    });

    if (!reaction) {
      res.status(404).json({ error: 'Reaction not found' });
      return;
    }

    await prisma.dMMessageReaction.delete({
      where: { id: reaction.id }
    });

    // Get updated reactions count
    const reactions = await prisma.dMMessageReaction.findMany({
      where: { dmMessageId }
    });
    
    const reactionsCount = reactions.reduce((acc: Record<string, number>, reaction) => {
      acc[reaction.emoji] = (acc[reaction.emoji] || 0) + 1;
      return acc;
    }, {});

    res.status(200).json({
      action: 'removed',
      emoji,
      reactions: reactionsCount
    });

  } catch (error) {
    console.error('Error removing DM reaction:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/dm/:dmMessageId/reactions - Get all reactions for a DM message
router.get('/dm/:dmMessageId/reactions', async (req: Request, res: Response): Promise<void> => {
  try {
    const dmMessageId = String(req.params.dmMessageId);
    const userId = req.user!.sub;

    if (!(await canAccessDmMessage(userId, dmMessageId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const reactions = await prisma.dMMessageReaction.findMany({
      where: { dmMessageId },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatarUrl: true
          }
        }
      }
    });

    // Group by emoji with count and users
    const groupedReactions = reactions.reduce((acc: Record<string, { count: number, users: any[] }>, reaction) => {
      if (!acc[reaction.emoji]) {
        acc[reaction.emoji] = { count: 0, users: [] };
      }
      acc[reaction.emoji].count++;
      acc[reaction.emoji].users.push(reaction.user);
      return acc;
    }, {});

    res.status(200).json(groupedReactions);

  } catch (error) {
    console.error('Error getting DM reactions:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma';
import * as validators from '@/validators/index';
import { validateRequest } from '@/middleware/validation';
import type { Message } from '@/types/types';
import parsePrismaMessage from '@/utils/parsePrismaMessage';


const router = Router();


// GET /api/messages/threads/:threadId - Get messages from thread
router.get('/threads/:threadId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { threadId } = req.params;
    const { limit = '50', offset = '0' } = req.query;

    const limitNum = Math.min(parseInt(limit as string) || 50, 100);
    const offsetNum = parseInt(offset as string) || 0;

    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where: { threadId },
        orderBy: { createdAt: 'desc' },
        take: limitNum,
        skip: offsetNum,
      }),
      prisma.message.count({ where: { threadId } }),
    ]);

    const response = {
      messages: messages.reverse().map((msg: any) => parsePrismaMessage(msg)),
      pagination: {
        total,
        limit: limitNum,
        offset: offsetNum,
      },
    };

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/messages - Send message
router.post('/', validateRequest(validators.createMessageSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const { threadId, content, nonce } = req.body;
      const senderId = req.user.sub;

      if (!senderId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      // Check if thread exists
      const thread = await prisma.thread.findUnique({ where: { id: threadId } });
      if (!thread) {
        res.status(404).json({ error: 'Thread not found' });
        return;
      }

      // Check if user exists
      const user = await prisma.user.findUnique({
        where: { clerkId: senderId },
      });
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      const message = await prisma.message.create({
        data: {
          threadId,
          senderId: user.id,
          content,
          nonce,
        },
      });

      const response: Message = parsePrismaMessage(message);

      res.status(201).json(response);

    }
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// GET /api/messages/:messageId - Get single message
router.get('/message/:messageId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { messageId } = req.params;

    const message = await prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    const response: Message = parsePrismaMessage(message);

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/messages/:messageId - Update message
router.patch('/message/:messageId', validateRequest(validators.updateMessageSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const { messageId } = req.params;
      const { content, nonce } = req.body;
      const userId = req.user.sub;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const message = await prisma.message.findUnique({
        where: { id: messageId },
        include: { sender: { where: { clerkId: userId } } },
      });

      if (!message) {
        res.status(404).json({ error: 'Message not found' });
        return;
      }

      if (message.sender.length === 0) {
        res.status(403).json({ error: 'Forbidden: Cannot edit others messages' });
        return;
      }

      const updated = await prisma.message.update({
        where: { id: messageId },
        data: {
          ...(content && { content }),
          ...(nonce && { nonce }),
        },
      });

      const response: Message = parsePrismaMessage(updated);

      res.json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// DELETE /api/messages/:messageId - Delete message
router.delete('/message/:messageId', async (req: Request, res: Response): Promise<void> => {
  
  try {

    const { messageId } = req.params;
    const userId = req.user.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const message = await prisma.message.findUnique({
      where: { id: messageId },
      include: { sender: { where: { clerkId: userId } } },
    });

    if (!message) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    if (message.sender.length === 0) {
      res.status(403).json({ error: 'Forbidden: Cannot delete others messages' });
      return;
    }

    await prisma.message.delete({
      where: { id: messageId },
    });

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
  
});

export default router;

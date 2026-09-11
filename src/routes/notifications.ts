import express from 'express';
import type { NotificationType } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import authMiddleware from '../middleware/authMiddleware.js';
import {
  validateNotificationOwnership,
  validateTokenOwnership
} from '../middleware/notification.js';
import {
  RegisterTokenSchema,
  ListTokensSchema,
  ListNotificationsSchema,
  CreateNotificationSchema
} from '../schemas/notifications.js';

const router = express.Router();

// ============================================
// Token Routes
// ============================================

// POST /api/notifications/tokens
router.post('/tokens', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const validated = RegisterTokenSchema.parse(req.body);
    const userId = req.user!.sub;

    if (validated.deviceId) {
      await prisma.notificationToken.updateMany({
        where: {
          userId,
          deviceId: validated.deviceId
        },
        data: { isActive: false }
      });
    }

    const token = await prisma.notificationToken.create({
      data: {
        userId,
        token: validated.token,
        platform: validated.platform,
        deviceId: validated.deviceId,
        deviceInfo: validated.deviceInfo,
        isActive: true
      }
    });

    return res.status(201).json({
      id: token.id,
      userId: token.userId,
      platform: token.platform,
      isActive: token.isActive,
      createdAt: token.createdAt
    });
  } catch (error: any) {
    if (error.name === 'ZodError') {
      return res.status(400).json({ error: (error as any).errors });
    }
    console.error('Error registering token:', error);
    return res.status(500).json({ error: 'Failed to register notification token' });
  }
});

// GET /api/notifications/tokens
router.get('/tokens', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const validated = ListTokensSchema.parse(req.query);

    const tokens = await prisma.notificationToken.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: validated.limit,
      skip: validated.offset
    });

    return res.json({
      tokens: tokens.map(t => ({
        id: t.id,
        userId: t.userId,
        platform: t.platform,
        deviceId: t.deviceId,
        deviceInfo: t.deviceInfo,
        isActive: t.isActive,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt
      }))
    });
  } catch (error: any) {
    if (error.name === 'ZodError') {
      return res.status(400).json({ error: (error as any).errors });
    }
    console.error('Error fetching tokens:', error);
    return res.status(500).json({ error: 'Failed to fetch notification tokens' });
  }
});

// DELETE /api/notifications/tokens/:id
router.delete('/tokens/:id', authMiddleware, validateTokenOwnership, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    await prisma.notificationToken.delete({ where: { id } });

    res.json({ success: true, message: 'Token deleted successfully' });
  } catch (error) {
    console.error('Error deleting token:', error);
    res.status(500).json({ error: 'Failed to delete notification token' });
  }
});

// ============================================
// Notification Routes
// ============================================

// GET /api/notifications
router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const validated = ListNotificationsSchema.parse(req.query);
    const userId = req.user!.sub;

    const where: { userId: string; isRead?: boolean; type?: NotificationType } = { userId };
    if (validated.read !== undefined) where.isRead = validated.read;
    if (validated.type) where.type = validated.type;

    const [notifications, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: validated.limit,
        skip: validated.offset,
        include: {
          sender: {
            select: { id: true, email: true }
          }
        }
      }),
      prisma.notification.count({ where }),
      prisma.notification.count({
        where: { userId, isRead: false }
      })
    ]);

    return res.json({
      notifications: notifications.map(n => ({
        id: n.id,
        userId: n.userId,
        sender: n.sender ? {
          id: n.sender.id,
          email: n.sender.email
        } : null,
        type: n.type,
        title: n.title,
        body: n.body,
        data: n.data,
        isRead: n.isRead,
        isSent: n.isSent,
        metadata: n.metadata,
        createdAt: n.createdAt
      })),
      total,
      unreadCount
    });
  } catch (error: any) {
    if (error.name === 'ZodError') {
      return res.status(400).json({ error: (error as any).errors });
    }
    console.error('Error fetching notifications:', error);
    return res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});

// POST /api/notifications
router.post('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const validated = CreateNotificationSchema.parse(req.body);
    const senderId = req.user!.sub;

    if (validated.userId !== senderId) {
      res.status(403).json({
        error: 'Cannot send notification to other users'
      });
      return;
    }

    const notification = await prisma.notification.create({
      data: {
        userId: validated.userId,
        senderId,
        type: validated.type,
        title: validated.title,
        body: validated.body,
        data: validated.data,
        metadata: validated.metadata || {}
      }
    });

    return res.status(201).json({
      id: notification.id,
      userId: notification.userId,
      senderId: notification.senderId,
      type: notification.type,
      title: notification.title,
      body: notification.body,
      data: notification.data,
      isRead: notification.isRead,
      isSent: notification.isSent,
      createdAt: notification.createdAt
    });
  } catch (error: any) {
    if (error.name === 'ZodError') {
      return res.status(400).json({ error: (error as any).errors });
    }
    console.error('Error creating notification:', error);
    return res.status(500).json({ error: 'Failed to create notification' });
  }
});

// PATCH /api/notifications/:id/read
router.patch('/:id/read', authMiddleware, validateNotificationOwnership, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    const notification = await prisma.notification.update({
      where: { id },
      data: { isRead: true }
    });

    res.json({
      id: notification.id,
      isRead: notification.isRead
    });
  } catch (error) {
    console.error('Error marking notification as read:', error);
    res.status(500).json({ error: 'Failed to mark notification as read' });
  }
});

// PATCH /api/notifications/read-all
router.patch('/read-all', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;

    const result = await prisma.notification.updateMany({
      where: {
        userId,
        isRead: false
      },
      data: { isRead: true }
    });

    res.json({ count: result.count });
  } catch (error) {
    console.error('Error marking all notifications as read:', error);
    res.status(500).json({ error: 'Failed to mark all notifications as read' });
  }
});

// DELETE /api/notifications/:id
router.delete('/:id', authMiddleware, validateNotificationOwnership, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    await prisma.notification.delete({ where: { id } });

    res.json({
      success: true,
      message: 'Notification deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting notification:', error);
    res.status(500).json({ error: 'Failed to delete notification' });
  }
});

export default router;

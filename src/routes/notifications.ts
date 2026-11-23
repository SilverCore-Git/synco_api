import express, { Request, Response } from 'express';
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
  CreateNotificationSchema,
  SetMuteSchema
} from '../schemas/notifications.js';
import { parseNotificationPrefs } from '../services/notificationService.js';
import { markNotificationRead } from '../privacy/markRead.js';
import { markReadData } from '../privacy/earlyDeletion.js';

// Garde-fou contre un JSON de préférences qui gonflerait sans fin.
const MAX_MUTED_PER_KIND = 500;

const MUTE_DURATIONS_MS: Record<string, number> = {
  '8h': 8 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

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

    res.status(201).json({
      id: token.id,
      userId: token.userId,
      platform: token.platform,
      isActive: token.isActive,
      createdAt: token.createdAt
    });
  } catch (error: any) {
    if (error.name === 'ZodError') {
      res.status(400).json({ error: (error as any).errors });
      return;
    }
    console.error('Error registering token:', error);
    res.status(500).json({ error: 'Failed to register notification token' });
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

    res.json({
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
      res.status(400).json({ error: (error as any).errors });
      return;
    }
    console.error('Error fetching tokens:', error);
    res.status(500).json({ error: 'Failed to fetch notification tokens' });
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

// PUT /api/notifications/mutes
// Rend muet (ou réactive) un salon ou un espace pour l'utilisateur courant,
// pendant 8 h, 7 j, 30 j ou jusqu'à réactivation.
// Route dédiée plutôt que PATCH /users/me : on ajoute/retire un seul id à
// partir de l'état en base, sans que le client ait à renvoyer toute la liste
// (qu'un autre appareil a pu modifier entre-temps).
router.put('/mutes', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  try {
    const { kind, id, muted, duration } = SetMuteSchema.parse(req.body);
    const userId = req.user!.sub;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { notificationPreferences: true }
    });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const raw = typeof user.notificationPreferences === 'object' && user.notificationPreferences
      ? user.notificationPreferences as Record<string, unknown>
      : {};
    const now = Date.now();
    const prefs = parseNotificationPrefs(raw, now);
    const key = kind === 'thread' ? 'mutedThreads' : 'mutedSpaces';
    // parseNotificationPrefs a déjà écarté les mutes échus : les réécrire
    // tels quels les purge au passage.
    const current = { ...prefs[key] };
    delete current[id];

    if (muted) {
      if (Object.keys(current).length >= MAX_MUTED_PER_KIND) {
        res.status(400).json({ error: 'Too many muted items' });
        return;
      }
      const ms = duration ? MUTE_DURATIONS_MS[duration] : undefined;
      current[id] = ms ? new Date(now + ms).toISOString() : null;
    }

    const next = { ...raw, [key]: current };

    const updated = await prisma.user.update({
      where: { id: userId },
      data: { notificationPreferences: next },
      select: { notificationPreferences: true }
    });

    res.json({ notificationPreferences: updated.notificationPreferences });
  } catch (error: any) {
    if (error.name === 'ZodError') {
      res.status(400).json({ error: (error as any).errors });
      return;
    }
    console.error('Error updating mutes:', error);
    res.status(500).json({ error: 'Failed to update mutes' });
  }
});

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

    res.json({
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
      res.status(400).json({ error: (error as any).errors });
      return;
    }
    console.error('Error fetching notifications:', error);
    res.status(500).json({ error: 'Failed to fetch notifications' });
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

    res.status(201).json({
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
      res.status(400).json({ error: (error as any).errors });
      return;
    }
    console.error('Error creating notification:', error);
    res.status(500).json({ error: 'Failed to create notification' });
  }
});

// PATCH /api/notifications/:id/read
router.patch('/:id/read', authMiddleware, validateNotificationOwnership, async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    if (!(await markNotificationRead(prisma, { id }))) {
      res.status(404).json({ error: 'Notification not found' });
      return;
    }

    res.json({
      id,
      isRead: true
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
      data: markReadData()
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

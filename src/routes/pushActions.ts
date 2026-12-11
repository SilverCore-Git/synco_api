import { Router, Request, Response } from 'express';
import { prisma } from '../lib/prisma.js';
import { verifyPushTicket } from '../utils/pushTicket.js';
import { markNotificationRead } from '../privacy/markRead.js';
import { markReadData } from '../privacy/earlyDeletion.js';

const router = Router();

/** Types dont la notification Android porte « Marquer comme lu » : ils appartiennent à une conversation. */
const CONVERSATION_TYPES = ['MESSAGE', 'MENTION'] as const;

/**
 * Avatars stockés tels que ProfileUploader.vue les envoie : data URL d'une image compressée. Seuls ces
 * trois formats sont servis, et le type annoncé doit correspondre aux octets (pas de SVG, pas de HTML).
 */
const DATA_URL = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  jpeg: b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: b => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  webp: b => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
};
const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

// GET /api/push/avatar/:userId?t=… — photo de profil affichée dans une notification Android.
// PUBLIQUE (montée avant authMiddleware) : l'app la télécharge hors WebView, sans session. Ticket
// `avatar` lié à cet utilisateur, signé par notificationService.sendPushNotification.
router.get('/avatar/:userId', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = String(req.params.userId);
    if (!verifyPushTicket(req.query.t, 'avatar', userId)) {
      res.status(403).end();
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { avatarUrl: true } });
    const match = user?.avatarUrl?.match(DATA_URL);
    if (!match) {
      // Pas de photo (ou une URL externe) : l'app dessine les initiales elle-même.
      res.status(404).end();
      return;
    }
    const [, format, base64] = match;
    const body = Buffer.from(base64, 'base64');
    if (body.length > MAX_AVATAR_BYTES || !MAGIC[format](body)) {
      res.status(404).end();
      return;
    }

    res.setHeader('Content-Type', `image/${format}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(body);
  } catch (error) {
    console.error('[push] avatar :', error);
    res.status(500).end();
  }
});

// POST /api/push/read/:notificationId?t=… — bouton « Marquer comme lu » d'une notification Android.
// PUBLIQUE pour la même raison ; ticket `read` lié au destinataire et à cette notification. Marque aussi
// les autres notifications non lues de la même conversation : la notification système les regroupe.
router.post('/read/:notificationId', async (req: Request, res: Response): Promise<void> => {
  try {
    const notificationId = String(req.params.notificationId);
    const userId = typeof req.query.u === 'string' ? req.query.u : '';
    if (!userId || !verifyPushTicket(req.query.t, 'read', `${userId}:${notificationId}`)) {
      res.status(403).end();
      return;
    }

    const notification = await prisma.notification.findFirst({
      where: { id: notificationId, userId },
      select: { id: true, data: true },
    });
    if (!notification) {
      res.status(404).end();
      return;
    }

    const data = (notification.data as Record<string, unknown> | null) ?? {};
    const conversation = typeof data.threadId === 'string' ? { key: 'threadId', value: data.threadId }
      : typeof data.dmUserId === 'string' ? { key: 'dmUserId', value: data.dmUserId }
      : null;

    await markNotificationRead(prisma, { id: notification.id, userId });
    if (conversation) {
      await prisma.notification.updateMany({
        where: {
          userId,
          isRead: false,
          type: { in: [...CONVERSATION_TYPES] },
          data: { path: [conversation.key], equals: conversation.value },
        },
        data: markReadData(),
      });
    }

    res.status(204).end();
  } catch (error) {
    console.error('[push] marquer comme lu :', error);
    res.status(500).end();
  }
});

export default router;

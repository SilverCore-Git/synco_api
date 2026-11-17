import { z } from 'zod';

export const FCMNotificationSchema = z.object({
  token: z.string().min(1, 'FCM token is required'),
  title: z.string().min(1, 'Title is required').max(100, 'Title must be 100 characters or less'),
  body: z.string().min(1, 'Body is required').max(500, 'Body must be 500 characters or less'),
  data: z.record(z.string(), z.unknown()).optional(),
  imageUrl: z.string().url().optional(),
  badge: z.number().int().nonnegative().optional(),
  sound: z.string().max(50).optional(),
  clickAction: z.string().max(100).optional(),
  icon: z.string().max(100).optional(),
  tag: z.string().max(50).optional(),
  color: z.string().max(20).optional(),
  // Rendu natif (app Android à jour, NATIVE_PUSH_FORMAT) : ce que l'app a besoin de plus pour dessiner
  // la notification elle-même — voir fcmService.nativeAndroidMessage.
  native: z.object({
    senderName: z.string().max(200).optional(),
    avatarUrl: z.string().url().max(2048).optional(),
    readUrl: z.string().url().max(2048).optional(),
    conversation: z.string().max(200).optional(),
  }).optional()
});

export const SendFCMNotificationSchema = FCMNotificationSchema.omit({ token: true });

export const FCMResultSchema = z.object({
  success: z.boolean(),
  messageId: z.string().optional(),
  error: z.string().optional()
});

export const FCMTokenRegisterSchema = z.object({
  token: z.string().min(1),
  platform: z.literal('fcm'),
  deviceId: z.string().optional(),
  deviceInfo: z.object({
    os: z.enum(['Android', 'Web', 'Chrome', 'Firefox', 'Edge']),
    version: z.string(),
    model: z.string().optional(),
    browser: z.string().optional()
  }).optional()
});

export const FCMTopicSchema = z.object({
  topic: z.string().min(1),
  title: z.string().min(1).max(100),
  body: z.string().min(1).max(500),
  data: z.record(z.string(), z.unknown()).optional()
});

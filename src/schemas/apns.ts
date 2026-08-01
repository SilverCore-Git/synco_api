import { z } from 'zod';

export const APNSNotificationSchema = z.object({
  token: z.string().min(1, 'APNS token is required'),
  title: z.string().min(1, 'Title is required').max(100, 'Title must be 100 characters or less'),
  body: z.string().min(1, 'Body is required').max(500, 'Body must be 500 characters or less'),
  data: z.record(z.string(), z.unknown()).optional(),
  badge: z.number().int().nonnegative().optional(),
  sound: z.string().max(50).optional(),
  category: z.string().max(50).optional(),
  threadId: z.string().max(100).optional(),
  subtitles: z.array(z.string().max(100)).max(5).optional(),
  launchImage: z.string().max(100).optional(),
  contentAvailable: z.boolean().optional()
});

export const SendAPNSNotificationSchema = APNSNotificationSchema.omit({ token: true });

export const APNSResultSchema = z.object({
  success: z.boolean(),
  notificationId: z.string().optional(),
  error: z.string().optional(),
  statusCode: z.number().int().optional()
});

export const APNSTokenRegisterSchema = z.object({
  token: z.string().min(1),
  platform: z.literal('apns'),
  deviceId: z.string().optional(),
  deviceInfo: z.object({
    os: z.enum(['iOS', 'macOS']),
    version: z.string(),
    model: z.string().optional(),
  }).optional()
});

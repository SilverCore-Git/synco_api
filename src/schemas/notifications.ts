import { z } from 'zod';

export const RegisterTokenSchema = z.object({
  token: z.string().min(1, 'Token is required'),
  platform: z.enum(['fcm', 'apns', 'tauri']),
  deviceId: z.string().optional(),
  deviceInfo: z.record(z.string(), z.unknown()).optional()
});

export const ListTokensSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(20),
  offset: z.coerce.number().min(0).default(0)
});

export const ListNotificationsSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(20),
  offset: z.coerce.number().min(0).default(0),
  read: z.boolean().optional(),
  type: z.enum(['MESSAGE', 'CALL', 'MENTION', 'INVITATION', 'CUSTOM', 'MISSED_CALL', 'MISSED_MEET', 'WORKSPACE_ADDED']).optional()
});

export const CreateNotificationSchema = z.object({
  userId: z.string(),
  type: z.enum(['MESSAGE', 'CALL', 'MENTION', 'INVITATION', 'CUSTOM']),
  title: z.string().min(1).max(100),
  body: z.string().min(1).max(500),
  data: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export const UpdateNotificationSchema = z.object({
  isRead: z.boolean().optional(),
  isSent: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export const SetMuteSchema = z.object({
  kind: z.enum(['thread', 'space']),
  id: z.string().min(1).max(64),
  muted: z.boolean(),
  // Ignoré quand muted = false ; absent = « jusqu'à réactivation ».
  duration: z.enum(['8h', '7d', '30d', 'forever']).optional()
});

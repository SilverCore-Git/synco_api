import { getFirebaseMessaging, isFCMConfigured } from '../config/fcm.js';
import { prisma } from '../lib/prisma.js';
import { FCMNotificationSchema, SendFCMNotificationSchema, FCMResultSchema, FCMTopicSchema } from '../schemas/fcm.js';
import type { z } from 'zod';

type SendFCMNotification = z.infer<typeof SendFCMNotificationSchema>;
type FCMResult = z.infer<typeof FCMResultSchema>;

/**
 * FCM n'accepte que des chaînes dans `data` : une seule valeur d'un autre type (nombre, booléen, objet)
 * et Google rejette tout le message. Les objets sont envoyés en JSON, null/undefined sont omis.
 */
function toFcmData(data: Record<string, unknown> | undefined): Record<string, string> | undefined {
  if (!data) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    out[key] = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return out;
}

/** Canal Android créé par l'app (nativePush.ts dans synco_app) : priorité haute, son et bandeau. */
const ANDROID_CHANNEL_ID = 'synco';

/**
 * Envoyer une notification FCM à un token spécifique
 */
export async function sendFCMToToken(
  token: string,
  notification: SendFCMNotification
): Promise<FCMResult> {
  const messaging = getFirebaseMessaging();

  if (!messaging) {
    return FCMResultSchema.parse({
      success: false,
      error: 'FCM is not configured'
    });
  }

  try {
    const validated = FCMNotificationSchema.parse({ ...notification, token });

    const message = {
      token: validated.token,
      notification: {
        title: validated.title,
        body: validated.body,
        imageUrl: validated.imageUrl
      },
      data: toFcmData(validated.data),
      // Priorité haute : remise immédiate même en Doze (messages, appels), comme Urgency pour le web.
      android: {
        priority: 'high' as const,
        notification: {
          channelId: ANDROID_CHANNEL_ID,
          sound: validated.sound,
          tag: validated.tag,
        },
      },
      webpush: {
        headers: {
          Urgency: 'high'
        },
        notification: {
          title: validated.title,
          body: validated.body,
          icon: validated.icon || '/icons/icon-192x192.png',
          badge: validated.badge ? String(validated.badge) : undefined,
          image: validated.imageUrl,
          sound: validated.sound || 'default',
          click_action: validated.clickAction,
          tag: validated.tag,
          color: validated.color,
          data: validated.data
        }
      }
    };

    const response = await messaging.send(message);

    return FCMResultSchema.parse({
      success: true,
      messageId: response
    });

  } catch (error) {
    console.error('[FCM] Error sending to token:', token, error);

    // Gérer les erreurs spécifiques FCM
    if (error instanceof Error) {
      const fcmError = error as { code?: string };

      // Token invalide ou expiré
      if (fcmError.code === 'UNREGISTERED' || fcmError.code === 'INVALID_ARGUMENT') {
        await prisma.notificationToken.updateMany({
          where: { token },
          data: { isActive: false }
        });
        return FCMResultSchema.parse({
          success: false,
          error: 'Invalid FCM token - marked as inactive'
        });
      }

      // Quota dépassé
      if (fcmError.code === 'QUOTA_EXCEEDED') {
        return FCMResultSchema.parse({
          success: false,
          error: 'FCM quota exceeded'
        });
      }

      // Problème d'authentification
      if (fcmError.code === 'PERMISSION_DENIED' || fcmError.code === 'UNAUTHENTICATED') {
        return FCMResultSchema.parse({
          success: false,
          error: 'FCM authentication error'
        });
      }

      // Service indisponible
      if (fcmError.code === 'UNAVAILABLE' || fcmError.code === 'INTERNAL') {
        return FCMResultSchema.parse({
          success: false,
          error: 'FCM service unavailable'
        });
      }
    }

    return FCMResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown FCM error'
    });
  }
}

/**
 * Envoyer une notification FCM à un utilisateur (utilise son dernier token FCM actif)
 */
export async function sendFCMNotification(
  userId: string,
  notification: SendFCMNotification
): Promise<FCMResult> {
  if (!isFCMConfigured()) {
    return FCMResultSchema.parse({
      success: false,
      error: 'FCM is not configured'
    });
  }

  try {
    const validated = SendFCMNotificationSchema.parse(notification);

    // Récupérer le dernier token FCM actif de l'utilisateur
    const token = await prisma.notificationToken.findFirst({
      where: {
        userId,
        platform: 'fcm',
        isActive: true
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!token) {
      return FCMResultSchema.parse({
        success: false,
        error: 'No FCM token found for user'
      });
    }

    // Marquer le token comme utilisé
    await prisma.notificationToken.update({
      where: { id: token.id },
      data: { lastUsedAt: new Date() }
    });

    return await sendFCMToToken(token.token, validated);

  } catch (error) {
    console.error('[FCM] Error sending notification to user:', userId, error);
    return FCMResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

/**
 * Envoyer une notification FCM à plusieurs utilisateurs
 */
export async function sendFCMToMultipleUsers(
  userIds: string[],
  notification: SendFCMNotification
): Promise<{
  total: number;
  success: number;
  failed: number;
  results: Record<string, FCMResult>;
}> {
  const validated = SendFCMNotificationSchema.parse(notification);
  const results: Record<string, FCMResult> = {};

  for (const userId of userIds) {
    const result = await sendFCMNotification(userId, validated);
    results[userId] = result;
  }

  const success = Object.values(results).filter(r => r.success).length;
  const failed = userIds.length - success;

  return {
    total: userIds.length,
    success,
    failed,
    results
  };
}

/**
 * Envoyer une notification à un topic FCM
 */
export async function sendFCMToTopic(
  topic: string,
  notification: z.infer<typeof FCMTopicSchema>
): Promise<FCMResult> {
  const messaging = getFirebaseMessaging();

  if (!messaging) {
    return FCMResultSchema.parse({
      success: false,
      error: 'FCM is not configured'
    });
  }

  try {
    const validated = FCMTopicSchema.parse(notification);

    const message = {
      notification: {
        title: validated.title,
        body: validated.body
      },
      data: toFcmData(validated.data),
      topic: topic
    };

    const response = await messaging.send(message);

    return FCMResultSchema.parse({
      success: true,
      messageId: response
    });

  } catch (error) {
    console.error('[FCM] Error sending to topic:', topic, error);
    return FCMResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

/**
 * Abonner un token à un topic
 */
export async function subscribeToTopic(
  token: string,
  topic: string
): Promise<FCMResult> {
  const messaging = getFirebaseMessaging();

  if (!messaging) {
    return FCMResultSchema.parse({
      success: false,
      error: 'FCM is not configured'
    });
  }

  try {
    await messaging.subscribeToTopic(token, topic);

    return FCMResultSchema.parse({
      success: true
    });

  } catch (error) {
    console.error('[FCM] Error subscribing to topic:', topic, error);
    return FCMResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

/**
 * Désabonner un token d'un topic
 */
export async function unsubscribeFromTopic(
  token: string,
  topic: string
): Promise<FCMResult> {
  const messaging = getFirebaseMessaging();

  if (!messaging) {
    return FCMResultSchema.parse({
      success: false,
      error: 'FCM is not configured'
    });
  }

  try {
    await messaging.unsubscribeFromTopic(token, topic);

    return FCMResultSchema.parse({
      success: true
    });

  } catch (error) {
    console.error('[FCM] Error unsubscribing from topic:', topic, error);
    return FCMResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

import * as apn from '@parse/node-apn';
import crypto from 'crypto';
import { getAPNProvider, getAPNSTopic, isAPNSConfigured } from '../config/apns.js';
import { prisma } from '../lib/prisma.js';
import { SendAPNSNotificationSchema, APNSResultSchema } from '../schemas/apns.js';
import { markTokensUsed } from './pushTokenUsage.js';
import type { z } from 'zod';

type SendAPNSNotification = z.infer<typeof SendAPNSNotificationSchema>;
type APNSResult = z.infer<typeof APNSResultSchema>;

/**
 * Envoyer une notification APNS à un utilisateur
 */
export async function sendAPNSNotification(
  userId: string,
  notification: SendAPNSNotification
): Promise<APNSResult> {
  if (!isAPNSConfigured()) {
    return APNSResultSchema.parse({
      success: false,
      error: 'APNS is not configured'
    });
  }

  try {
    const validated = SendAPNSNotificationSchema.parse(notification);

    const token = await prisma.notificationToken.findFirst({
      where: {
        userId,
        platform: 'apns',
        isActive: true
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!token) {
      return APNSResultSchema.parse({
        success: false,
        error: 'No APNS token found for user'
      });
    }

    return await sendAPNSToToken(token.token, validated);

  } catch (error) {
    console.error('[APNS] Error sending notification to user:', userId, error);
    return APNSResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}

/**
 * Envoyer une notification APNS à un token spécifique
 */
export async function sendAPNSToToken(
  token: string,
  notification: SendAPNSNotification
): Promise<APNSResult> {
  const provider = getAPNProvider();

  if (!provider) {
    return APNSResultSchema.parse({
      success: false,
      error: 'APNS provider not initialized'
    });
  }

  try {
    const validated = SendAPNSNotificationSchema.parse(notification);

    const apnsNotification = new apn.Notification({
      id: crypto.randomUUID(),
      alert: {
        title: validated.title,
        body: validated.body,
        ...(validated.subtitles && validated.subtitles.length > 0 && { subtitle: validated.subtitles.join(', ') }),
      },
      topic: getAPNSTopic(),
      payload: {
        ...validated.data,
        aps: {
          alert: {
            title: validated.title,
            body: validated.body,
            ...(validated.subtitles && validated.subtitles.length > 0 && { subtitle: validated.subtitles.join(', ') }),
          },
          sound: validated.sound || 'default',
          badge: validated.badge ?? 1,
          contentAvailable: validated.contentAvailable ? 1 : 0,
          category: validated.category,
          threadId: validated.threadId,
        },
      },
      priority: 'high',
      collapseId: validated.threadId || undefined,
    });

    const result = await provider.send(apnsNotification, token);

    if (result.sent.length > 0) {
      await markTokensUsed([token]);
      return APNSResultSchema.parse({
        success: true,
      });
    }

    if (result.failed.length > 0) {
      const failure = result.failed[0];

      // provider.send() résout normalement avec ce token dans `failed` pour un
      // envoi refusé — il ne rejette pas la promesse avec un statusCode comme
      // le fait le SDK Firebase (cf. le bloc catch plus bas, qui ne s'exécute
      // donc jamais dans ce cas précis). Le nettoyage des tokens invalides doit
      // se faire ici pour avoir un comportement réellement équivalent à FCM :
      // sans ça les tokens désinstallés/expirés (Unregistered/BadDeviceToken)
      // ne sont jamais désactivés et sont retentés indéfiniment.
      const invalidTokenReasons = ['Unregistered', 'BadDeviceToken'];
      if (failure.response?.reason && invalidTokenReasons.includes(failure.response.reason)) {
        await prisma.notificationToken.updateMany({
          where: { token },
          data: { isActive: false },
        });
      }

      return APNSResultSchema.parse({
        success: false,
        error: failure.response?.reason || failure.error?.message || 'Unknown APNS error',
        statusCode: failure.status,
      });
    }

    return APNSResultSchema.parse({
      success: false,
      error: 'No response from APNS',
    });

  } catch (error) {
    console.error('[APNS] Error sending message to token:', token, error);

    if (error instanceof Error) {
      const apnsError = error as { statusCode?: number };

      // 403 est une erreur d'auth/certificat côté serveur (cf. plus bas), pas
      // un token invalide — le confondre avec 400 désactiverait potentiellement
      // TOUS les tokens dès que le certificat APNS expire, au lieu de juste
      // signaler le vrai problème (la config, pas les tokens des utilisateurs).
      if (apnsError.statusCode === 400) {
        await prisma.notificationToken.updateMany({
          where: { token },
          data: { isActive: false },
        });
        return APNSResultSchema.parse({
          success: false,
          error: 'Invalid APNS token - marked as inactive',
          statusCode: apnsError.statusCode,
        });
      }

      if (apnsError.statusCode === 401 || apnsError.statusCode === 403) {
        return APNSResultSchema.parse({
          success: false,
          error: 'APNS authentication error',
          statusCode: apnsError.statusCode,
        });
      }

      if (apnsError.statusCode === 500 || apnsError.statusCode === 503) {
        return APNSResultSchema.parse({
          success: false,
          error: 'APNS service unavailable',
          statusCode: apnsError.statusCode,
        });
      }
    }

    return APNSResultSchema.parse({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown APNS error',
    });
  }
}

/**
 * Envoyer une notification APNS à plusieurs tokens
 */
export async function sendAPNSToMultipleTokens(
  tokens: string[],
  notification: SendAPNSNotification
): Promise<{
  successCount: number;
  failureCount: number;
  errors: APNSResult[];
}> {
  const validated = SendAPNSNotificationSchema.parse(notification);
  const results = await Promise.all(
    tokens.map(t => sendAPNSToToken(t, validated))
  );

  const successCount = results.filter((r: APNSResult) => r.success).length;
  const failureCount = results.length - successCount;
  const errors = results.filter((r: APNSResult) => !r.success);

  return { successCount, failureCount, errors };
}

/**
 * Envoyer une notification APNS à plusieurs utilisateurs
 */
export async function sendAPNSToMultipleUsers(
  userIds: string[],
  notification: SendAPNSNotification
): Promise<{
  total: number;
  success: number;
  failed: number;
  results: Record<string, APNSResult>;
}> {
  const validated = SendAPNSNotificationSchema.parse(notification);
  const results: Record<string, APNSResult> = {};

  for (const userId of userIds) {
    const result = await sendAPNSNotification(userId, validated);
    results[userId] = result;
  }

  const success = Object.values(results).filter(r => r.success).length;
  const failed = userIds.length - success;

  return {
    total: userIds.length,
    success,
    failed,
    results,
  };
}

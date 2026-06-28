import { prisma } from '../lib/prisma.js';
import { sendAPNSToToken } from './apnsService.js';
import { isAPNSConfigured } from '../config/apns.js';
import { APNSNotificationSchema } from '../schemas/apns.js';

/**
 * Nettoyer les tokens APNS invalides
 */
export async function cleanupInvalidAPNSTokens(): Promise<{
  totalChecked: number;
  invalidCount: number;
  deletedCount: number;
}> {
  if (!isAPNSConfigured()) {
    return {
      totalChecked: 0,
      invalidCount: 0,
      deletedCount: 0,
    };
  }

  try {
    const tokens = await prisma.notificationToken.findMany({
      where: {
        platform: 'apns',
        isActive: true,
      },
      select: { id: true, token: true },
    });

    let invalidCount = 0;
    const invalidTokenIds: string[] = [];

    const testNotification = APNSNotificationSchema.parse({
      title: 'Token Validation',
      body: 'This is a test notification to verify token validity',
      badge: 0,
      sound: 'default',
      token: '', // Will be overridden
    });

    for (const { id, token } of tokens) {
      const result = await sendAPNSToToken(token, { ...testNotification, token });

      if (!result.success) {
        invalidCount++;
        invalidTokenIds.push(id);
      }
    }

    if (invalidTokenIds.length > 0) {
      await prisma.notificationToken.updateMany({
        where: { id: { in: invalidTokenIds } },
        data: { isActive: false },
      });
    }

    return {
      totalChecked: tokens.length,
      invalidCount,
      deletedCount: invalidTokenIds.length,
    };

  } catch (error) {
    console.error('[APNS Cleanup] Error:', error);
    return {
      totalChecked: 0,
      invalidCount: 0,
      deletedCount: 0,
    };
  }
}

/**
 * Nettoyer les anciens tokens APNS
 */
export async function cleanupOldAPNSTokens(): Promise<number> {
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

  const result = await prisma.notificationToken.deleteMany({
    where: {
      platform: 'apns',
      OR: [
        { isActive: false },
        { updatedAt: { lt: sixMonthsAgo } },
      ],
    },
  });

  return result.count;
}

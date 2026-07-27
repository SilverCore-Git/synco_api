import { sendFCMNotification } from './fcmService.js';
import { sendAPNSNotification } from './apnsService.js';
import { prisma } from '../lib/prisma.js';
import type { Notification } from '@prisma/client';

/**
 * Envoyer une notification push (FCM + APNS) à un utilisateur
 */
export async function sendPushNotification(
  userId: string,
  notification: Notification
): Promise<{
  fcm: { success: boolean; error?: string };
  apns: { success: boolean; error?: string };
}> {
  // 1. Vérifier les préférences de l'utilisateur
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { notificationPreferences: true }
  });

  const prefs: any = user?.notificationPreferences || { push: true, email: true, sound: true, mentionsOnly: false };

  if (prefs.push === false) {
    return {
      fcm: { success: false, error: 'Push disabled by user preferences' },
      apns: { success: false, error: 'Push disabled by user preferences' }
    };
  }

  // 2. Sécuriser le contenu pour les messages (Ne pas envoyer le contenu en clair à Apple/Google)
  const isMessage = notification.type === 'MESSAGE';
  const metadata = (notification.metadata as any) || {};
  
  let pushTitle = notification.title;
  let pushBody = notification.body;
  
  if (isMessage) {
    pushTitle = metadata.senderName ? `Nouveau message de ${metadata.senderName}` : 'Nouveau message';
    pushBody = metadata.spaceName ? `Nouveau message dans ${metadata.spaceName}` : 'Vous avez reçu un nouveau message';
  }

  const fcmResult = await sendFCMNotification(userId, {
    title: pushTitle,
    body: pushBody,
    data: notification.data as Record<string, unknown>,
    badge: 1,
    sound: prefs.sound !== false ? 'default' : undefined,
  });

  const apnsResult = await sendAPNSNotification(userId, {
    title: pushTitle,
    body: pushBody,
    data: notification.data as Record<string, unknown>,
    badge: 1,
    sound: prefs.sound !== false ? 'default' : undefined,
  });

  // Marquer la notification comme envoyée si au moins un service a réussi
  if (fcmResult.success || apnsResult.success) {
    await prisma.notification.update({
      where: { id: notification.id },
      data: { isSent: true }
    });
  }

  return {
    fcm: { success: fcmResult.success, error: fcmResult.error },
    apns: { success: apnsResult.success, error: apnsResult.error }
  };
}

/**
 * Créer une notification et envoyer des notifications push
 */
export async function createAndSendNotification(
  data: {
    userId: string;
    senderId: string;
    type: string;
    title: string;
    body: string;
    data?: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }
): Promise<Notification> {
  const notification = await prisma.notification.create({
    data: {
      userId: data.userId,
      senderId: data.senderId,
      type: data.type as any,
      title: data.title,
      body: data.body,
      data: data.data,
      metadata: data.metadata
    }
  });

  // Envoyer les notifications push en arrière-plan (ne pas attendre)
  sendPushNotification(data.userId, notification).catch(error => {
    console.error('Failed to send push notification:', error);
  });

  return notification;
}

/**
 * Obtenir les notifications non lues d'un utilisateur
 */
export async function getUnreadNotificationsCount(userId: string): Promise<number> {
  return await prisma.notification.count({
    where: {
      userId,
      isRead: false
    }
  });
}

/**
 * Marquer une notification comme lue
 */
export async function markNotificationAsRead(
  notificationId: string,
  userId: string
): Promise<boolean> {
  try {
    await prisma.notification.update({
      where: {
        id: notificationId,
        userId
      },
      data: { isRead: true }
    });
    return true;
  } catch (error) {
    console.error('Error marking notification as read:', error);
    return false;
  }
}

/**
 * Marquer toutes les notifications comme lues
 */
export async function markAllNotificationsAsRead(userId: string): Promise<number> {
  const result = await prisma.notification.updateMany({
    where: {
      userId,
      isRead: false
    },
    data: { isRead: true }
  });
  return result.count;
}

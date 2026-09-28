import { sendFCMNotification } from './fcmService.js';
import { sendAPNSNotification } from './apnsService.js';
import { sendEmail } from './emailService.js';
import { buildNotificationEmail, type NotificationEmailDetail, type NotificationEmailKind } from './emailTemplates.js';
import { prisma } from '../lib/prisma.js';
import type { Notification } from '@prisma/client';

/**
 * Seuls ces trois types déclenchent un e-mail : on est explicitement sollicité
 * (mention, invitation à un événement, tâche assignée). Tout le reste —
 * MESSAGE, CALL/MISSED_CALL, INVITATION, RSVP, accès calendrier... — reste en
 * push/in-app uniquement : un appel manqué n'a plus d'intérêt une fois l'e-mail
 * arrivé, et le volume noyait les notifications qui comptent.
 */
const EMAILED_TYPES: Record<string, NotificationEmailKind> = {
  MENTION: 'MENTION',
  EVENT_INVITE: 'EVENT_INVITE',
  TASK_ASSIGNED: 'TASK_ASSIGNED',
};

function formatDateRange(startAt?: string, endAt?: string, allDay?: boolean, timezone?: string): string {
  if (!startAt) return '';
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime())) return '';

  const tz = timezone || 'Europe/Paris';
  const dayFmt = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: tz });
  if (allDay) return `${dayFmt.format(start)} (toute la journée)`;

  const timeFmt = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: tz });
  const base = `${dayFmt.format(start)} à ${timeFmt.format(start)}`;

  const end = endAt ? new Date(endAt) : null;
  if (!end || Number.isNaN(end.getTime())) return base;

  // Même jour : on n'affiche la date qu'une fois (« ... de 14:00 à 15:30 »).
  const sameDay = dayFmt.format(start) === dayFmt.format(end);
  return sameDay
    ? `${dayFmt.format(start)}, de ${timeFmt.format(start)} à ${timeFmt.format(end)}`
    : `${base} → ${dayFmt.format(end)} à ${timeFmt.format(end)}`;
}

function formatDueDate(dueDate?: string, timezone?: string): string {
  if (!dueDate) return '';
  const date = new Date(dueDate);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('fr-FR', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: timezone || 'Europe/Paris',
  }).format(date);
}

/**
 * Contexte (« où ») et lignes de détail affichés dans l'e-mail, extraits de
 * `notification.metadata` — les call sites (referencesService, agendaService,
 * tasksService) renseignent ces champs ; leur absence dégrade proprement vers
 * un e-mail sans ces lignes plutôt que d'échouer.
 */
function emailContent(kind: NotificationEmailKind, metadata: Record<string, any>): {
  context: string | null;
  details: NotificationEmailDetail[];
} {
  if (kind === 'EVENT_INVITE') {
    return {
      context: metadata.spaceName || null,
      details: [
        { label: 'Quand', value: formatDateRange(metadata.startAt, metadata.endAt, metadata.allDay, metadata.timezone) },
        { label: 'Lieu', value: metadata.location || '' },
      ],
    };
  }

  if (kind === 'TASK_ASSIGNED') {
    return {
      context: metadata.listName || metadata.spaceName || null,
      details: [
        { label: 'Échéance', value: formatDueDate(metadata.dueDate) },
      ],
    };
  }

  // MENTION : le salon/DM suffit comme contexte, pas de ligne de détail.
  return { context: metadata.spaceName || metadata.threadName || null, details: [] };
}

/**
 * Envoyer une notification par email (si activé)
 */
export async function sendEmailNotification(
  userId: string,
  notification: Notification
): Promise<boolean> {
  const kind = EMAILED_TYPES[notification.type];
  if (!kind) return false;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, notificationPreferences: true }
  });

  if (!user || !user.email) return false;

  const prefs: any = user.notificationPreferences || { push: true, email: true, sound: true, mentionsOnly: false };

  if (prefs.email === false) return false;
  if (prefs.mentionsOnly === true && kind !== 'MENTION') return false;

  const metadata = (notification.metadata as Record<string, any>) || {};

  // L'expéditeur vient de la base plutôt que de metadata : tous les call sites
  // ne renseignent pas senderName/senderAvatar, et le nom peut avoir changé
  // depuis la création de la notification.
  const sender = notification.senderId && notification.senderId !== userId
    ? await prisma.user.findUnique({
        where: { id: notification.senderId },
        select: { name: true, avatarUrl: true },
      })
    : null;

  // APP_URL n'est pas toujours défini ; FRONTEND_URL l'est côté déploiement.
  // Slash final retiré : les routes stockées commencent déjà par '/'.
  const appDomain = (process.env.APP_URL || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
  const route = notification.data ? (notification.data as any).route : '';
  const ctaLink = route ? `${appDomain}${route}` : appDomain;

  const { context, details } = emailContent(kind, metadata);

  const { subject, html, text } = buildNotificationEmail({
    kind,
    sender: sender ?? (metadata.senderName ? { name: metadata.senderName, avatarUrl: metadata.senderAvatar } : null),
    title: notification.title,
    body: notification.body,
    context,
    details,
    ctaLink,
  });

  return await sendEmail({ to: user.email, subject, html, text });
}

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

  if (prefs.mentionsOnly === true && notification.type !== 'MENTION') {
    return {
      fcm: { success: false, error: 'Push disabled (mentions only)' },
      apns: { success: false, error: 'Push disabled (mentions only)' }
    };
  }

  // 2. Sécuriser le contenu pour les messages (Ne pas envoyer le contenu en clair à Apple/Google)
  const isMessage = notification.type === 'MESSAGE';
  const metadata = (notification.metadata as any) || {};
  
  let pushTitle = notification.title;
  let pushBody = notification.body;
  
  if (isMessage) {
    pushTitle = metadata.senderName ? `Nouveau message de ${metadata.senderName}` : 'Nouveau message';
    pushBody = metadata.spaceName ? `Nouveau message dans ${metadata.spaceName}` : 'Message privé';
  }

  // Même repli que partout côté client (ChatUserBtn.vue, Notifications.vue,
  // ...) quand l'utilisateur n'a pas de photo de profil : des initiales
  // générées plutôt que rien — sauf que là, l'image part directement chez
  // Google/Apple, donc pas de <img @error> pour rattraper un avatarUrl vide.
  // Pas limité à isMessage : MISSED_CALL/MISSED_MEET/WORKSPACE_ADDED (et tout
  // futur type) portent eux aussi metadata.senderName/senderAvatar — sans
  // quoi ces push-là retombaient sur l'icône générique de l'app au lieu de
  // l'avatar de l'appelant/expéditeur.
  const senderImage = metadata.senderAvatar || (metadata.senderName
    ? `https://ui-avatars.com/api/?name=${encodeURIComponent(metadata.senderName)}&background=128a60&color=fff`
    : undefined);

  const fcmResult = await sendFCMNotification(userId, {
    title: pushTitle,
    body: pushBody,
    data: notification.data as Record<string, unknown>,
    badge: 1,
    sound: prefs.sound !== false ? 'default' : undefined,
    // Affiche l'avatar de l'expéditeur (ou ses initiales à défaut) sur la
    // notification desktop/web au lieu de l'icône générique de l'app — c'est
    // ce champ que le service worker (firebase-messaging-sw.js) lit pour le
    // champ `image`. Pas d'équivalent envoyé à APNS : une image riche y
    // exige une Notification Service Extension côté app iOS, absente de ce
    // projet.
    imageUrl: senderImage,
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

  // Envoyer la notification email en arrière-plan
  sendEmailNotification(data.userId, notification).catch(error => {
    console.error('Failed to send email notification:', error);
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

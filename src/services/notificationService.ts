import { sendFCMNotification } from './fcmService.js';
import { sendAPNSNotification } from './apnsService.js';
import { sendEmail } from './emailService.js';
import { appDomain } from './emailLayout.js';
import { buildNotificationEmail, type NotificationEmailDetail, type NotificationEmailKind } from './emailTemplates.js';
import { prisma } from '../lib/prisma.js';
import { signPushTicket } from '../utils/pushTicket.js';
import { isWatchingRoom } from './presence.js';
import type { Notification, NotificationType } from '@prisma/client';
import { markNotificationRead } from '../privacy/markRead.js';
import { markReadData } from '../privacy/earlyDeletion.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

/**
 * Types e-mailés en mode « mentions » (le défaut) : on est explicitement
 * sollicité (mention, invitation ou rappel d'événement, tâche assignée). En mode
 * « all », tout le reste part aussi, sous le gabarit GENERIC.
 */
const EMAILED_TYPES: Record<string, NotificationEmailKind> = {
  MENTION: 'MENTION',
  EVENT_INVITE: 'EVENT_INVITE',
  EVENT_REMINDER: 'EVENT_REMINDER',
  TASK_ASSIGNED: 'TASK_ASSIGNED',
};

/**
 * Jamais e-mailés, même en mode « all » : un appel entrant n'a plus de sens
 * une fois l'e-mail lu — l'appel manqué (MISSED_CALL), lui, part bien.
 */
const NEVER_EMAILED_TYPES = new Set(['CALL']);

export type EmailMode = 'all' | 'mentions';

/**
 * Id du salon/espace → fin du mode muet (ISO), ou null pour « jusqu'à ce que
 * je le réactive ». Les entrées échues sont ignorées à la lecture et purgées
 * à la prochaine écriture (PUT /api/notifications/mutes).
 */
export type MuteMap = Record<string, string | null>;

/**
 * Catégorie « Agent IA » (PC25) : un interrupteur par cas de notification de l'agent. Tout est actif par défaut ;
 * `enabled: false` coupe la catégorie entière. Pilote la notification (centre, push, bulle) de Synco AI.
 */
export interface AgentNotificationPrefs {
  enabled: boolean;
  /** AI_AWAITING_USER */
  question: boolean;
  /** AI_AWAITING_CONFIRMATION */
  plan: boolean;
  /** AI_AWAITING_KEY */
  missingKey: boolean;
  /** AI_TURN_DONE */
  done: boolean;
  /** AI_FAILED */
  failed: boolean;
}

export type AgentNotificationCase = Exclude<keyof AgentNotificationPrefs, 'enabled'>;

/** Type de notification de l'agent → cas. AI_AUTONOMY_WITHDRAWN (décision d'org) n'y figure pas : toujours envoyée. */
const AGENT_CASE_BY_TYPE: Record<string, AgentNotificationCase> = {
  AI_AWAITING_USER: 'question',
  AI_AWAITING_CONFIRMATION: 'plan',
  AI_AWAITING_KEY: 'missingKey',
  AI_TURN_DONE: 'done',
  AI_FAILED: 'failed',
};

export function parseAgentNotificationPrefs(raw: unknown): AgentNotificationPrefs {
  const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    enabled: p.enabled !== false,
    question: p.question !== false,
    plan: p.plan !== false,
    missingKey: p.missingKey !== false,
    done: p.done !== false,
    failed: p.failed !== false,
  };
}

/** Faut-il notifier ce type de l'agent à cet utilisateur ? Un type hors catégorie (retrait d'autonomie) passe toujours. */
export function isAgentNotificationEnabled(prefs: NotificationPrefs, type: string): boolean {
  const c = AGENT_CASE_BY_TYPE[type];
  if (!c) return true;
  return prefs.agent.enabled && prefs.agent[c];
}

export interface NotificationPrefs {
  agent: AgentNotificationPrefs;
  push: boolean;
  email: boolean;
  sound: boolean;
  mentionsOnly: boolean;
  emailMode: EmailMode;
  mutedThreads: MuteMap;
  mutedSpaces: MuteMap;
}

/** Ne garde que les mutes encore actifs à `now`. */
function parseMuteMap(raw: unknown, now: number): MuteMap {
  const out: MuteMap = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, until] of Object.entries(raw as Record<string, unknown>)) {
    if (until === null) out[id] = null;
    else if (typeof until === 'string' && Date.parse(until) > now) out[id] = until;
  }
  return out;
}

/** Lit `User.notificationPreferences` (JSON libre) avec les valeurs par défaut. */
export function parseNotificationPrefs(raw: unknown, now: number = Date.now()): NotificationPrefs {
  const p: any = raw && typeof raw === 'object' ? raw : {};
  return {
    agent: parseAgentNotificationPrefs(p.agent),
    push: p.push !== false,
    email: p.email !== false,
    sound: p.sound !== false,
    mentionsOnly: p.mentionsOnly === true,
    emailMode: p.emailMode === 'all' ? 'all' : 'mentions',
    mutedThreads: parseMuteMap(p.mutedThreads, now),
    mutedSpaces: parseMuteMap(p.mutedSpaces, now),
  };
}

export function isScopeMuted(prefs: NotificationPrefs, scope: { threadId?: string | null; spaceId?: string | null }): boolean {
  return (!!scope.threadId && scope.threadId in prefs.mutedThreads)
    || (!!scope.spaceId && scope.spaceId in prefs.mutedSpaces);
}

/**
 * Retire des destinataires d'une notification MESSAGE ceux qui ont rendu
 * muet le salon ou son espace. Ne s'applique qu'aux messages : une mention
 * passe toujours (notifyMentionedUsers ne l'appelle pas), comme dans Slack
 * ou Discord — rendre un salon muet, c'est ne plus suivre le bruit, pas
 * rater qu'on vous interpelle.
 */
export async function filterUnmutedRecipients(
  userIds: string[],
  scope: { threadId?: string | null; spaceId?: string | null }
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const users = await prisma.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, notificationPreferences: true },
  });
  const muted = new Set(
    users.filter(u => isScopeMuted(parseNotificationPrefs(u.notificationPreferences), scope)).map(u => u.id)
  );
  return userIds.filter(id => !muted.has(id));
}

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
  if (kind === 'EVENT_INVITE' || kind === 'EVENT_REMINDER') {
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
  if (NEVER_EMAILED_TYPES.has(notification.type)) return false;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, notificationPreferences: true }
  });

  if (!user || !user.email) return false;

  const prefs = parseNotificationPrefs(user.notificationPreferences);

  if (!prefs.email) return false;

  const kind: NotificationEmailKind | undefined = EMAILED_TYPES[notification.type]
    ?? (prefs.emailMode === 'all' ? 'GENERIC' : undefined);
  if (!kind) return false;
  if (prefs.mentionsOnly && kind !== 'MENTION') return false;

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

  const domain = appDomain();
  const route = notification.data ? (notification.data as any).route : '';
  const ctaLink = route ? `${domain}${route}` : domain;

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

/** Types rattachés à une conversation : leur notification Android porte « Marquer comme lu ». */
const READABLE_PUSH_TYPES = new Set(['MESSAGE', 'MENTION']);

/**
 * Ce que l'app Android à jour utilise pour dessiner la notification elle-même (fcmService,
 * NATIVE_PUSH_FORMAT) : nom de l'expéditeur, URL de son avatar, URL du bouton « Marquer comme lu »,
 * clé de conversation (une notification système par conversation). Les URLs de l'API sont signées
 * (utils/pushTicket.ts) : l'app les appelle hors WebView, sans session.
 */
function nativePushExtras(
  userId: string,
  notification: Notification,
  metadata: Record<string, any>,
  isTrustedAvatar: (url: string | undefined) => url is string,
) {
  const api = (process.env.API_PUBLIC_URL || '').replace(/\/+$/, '');
  const data = (notification.data as Record<string, unknown> | null) ?? {};
  const senderId = notification.senderId && notification.senderId !== userId ? notification.senderId : null;

  // Avatars en data URL (ProfileUploader.vue) : trop lourds pour un push (4 Ko max), servis par
  // /api/push/avatar. Une URL du CDN Synco part telle quelle. Rien d'autre : l'app dessine les initiales.
  let avatarUrl: string | undefined;
  if (isTrustedAvatar(metadata.senderAvatar)) avatarUrl = metadata.senderAvatar;
  else if (api && senderId && typeof metadata.senderAvatar === 'string' && metadata.senderAvatar.startsWith('data:image/')) {
    avatarUrl = `${api}/api/push/avatar/${encodeURIComponent(senderId)}?t=${signPushTicket('avatar', senderId)}`;
  }

  const readUrl = api && READABLE_PUSH_TYPES.has(notification.type)
    ? `${api}/api/push/read/${encodeURIComponent(notification.id)}?u=${encodeURIComponent(userId)}&t=${signPushTicket('read', `${userId}:${notification.id}`)}`
    : undefined;

  const conversation = typeof data.threadId === 'string' ? `thread:${data.threadId}`
    : typeof data.dmUserId === 'string' ? `dm:${data.dmUserId}`
    : undefined;

  return {
    senderName: typeof metadata.senderName === 'string' ? metadata.senderName : undefined,
    avatarUrl,
    readUrl,
    conversation,
  };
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

  const prefs = parseNotificationPrefs(user?.notificationPreferences);

  if (!prefs.push) {
    return {
      fcm: { success: false, error: 'Push disabled by user preferences' },
      apns: { success: false, error: 'Push disabled by user preferences' }
    };
  }

  if (prefs.mentionsOnly && notification.type !== 'MENTION') {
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

  // `User.avatarUrl` n'est pas validée comme URL (updateUserSchema :
  // z.string()) : un expéditeur peut y mettre l'adresse de son propre
  // serveur. Ce champ part directement dans la notification système (image
  // FCM) sans jamais passer par un <img> que la victime choisirait d'ouvrir
  // — le simple affichage de la notification suffit à révéler son IP à
  // l'expéditeur. Seules les URLs du CDN Synco sont acceptées ici (audit QW7) ;
  // sans photo de confiance, aucune image n'est envoyée (voir senderImage).
  const CDN_URL = process.env.CDN_URL;
  const isTrustedAvatar = (url: string | undefined): url is string => {
    if (!url || !CDN_URL) return false;
    try {
      return new URL(url).origin === new URL(CDN_URL).origin;
    } catch { return false; }
  };

  // Photo de l'expéditeur seulement si elle est servie par le CDN Synco. Sans photo, aucune image : le nom de
  // l'expéditeur ne part jamais vers un service tiers d'initiales (ui-avatars.com, retiré au lot R7) ; sur Android
  // l'app dessine elle-même les initiales (avatarUrl ci-dessus), sur iOS la notification garde l'icône de l'app.
  // Pas limité à isMessage : MISSED_CALL/MISSED_MEET/WORKSPACE_ADDED (et tout futur type) portent eux aussi
  // metadata.senderName/senderAvatar.
  const senderImage = isTrustedAvatar(metadata.senderAvatar) ? metadata.senderAvatar : undefined;

  // L'app mobile ouvre la notification au tap (nativePush.ts, synco_app) : elle a besoin de son id
  // (marquer comme lue) et de son type (route à suivre), en plus de data.route.
  const pushData = {
    ...((notification.data as Record<string, unknown> | null) ?? {}),
    notificationId: notification.id,
    type: notification.type,
  };

  const fcmResult = await sendFCMNotification(userId, {
    native: nativePushExtras(userId, notification, metadata, isTrustedAvatar),
    title: pushTitle,
    body: pushBody,
    data: pushData,
    badge: 1,
    sound: prefs.sound ? 'default' : undefined,
    // Affiche la photo de l'expéditeur (CDN Synco seulement) sur la notification desktop/web. Sans photo, aucune
    // image : la notification garde l'icône de l'app (plus d'initiales générées par un tiers, lot R7). C'est
    // ce champ que le service worker (firebase-messaging-sw.js) lit pour le
    // champ `image`. Pas d'équivalent envoyé à APNS : une image riche y
    // exige une Notification Service Extension côté app iOS, absente de ce
    // projet.
    imageUrl: senderImage,
  });

  const apnsResult = await sendAPNSNotification(userId, {
    title: pushTitle,
    body: pushBody,
    data: pushData,
    badge: 1,
    sound: prefs.sound ? 'default' : undefined,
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

/** Room socket.io d'un MP entre deux utilisateurs (même clé que join-dm, websocket/routes/dm.ts). */
export function dmRoomOf(a: string, b: string): string {
  return `dm:${[a, b].sort().join('_')}`;
}

/**
 * Créer une notification et envoyer des notifications push
 *
 * `watchRoom` : room de la conversation d'où vient la notification (`thread:<id>`, dmRoomOf). Si le
 * destinataire l'a ouverte sur un écran qu'il regarde (web, bureau ou mobile, presence.isWatchingRoom),
 * le message est déjà sous ses yeux : pas de push sur ses autres appareils ni d'e-mail. La notification
 * est enregistrée quand même (centre de notifications ; le client la marque lue s'il est sur ce salon).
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
    watchRoom?: string;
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

  if (data.watchRoom && isWatchingRoom(data.userId, data.watchRoom)) return notification;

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
    return await markNotificationRead(prisma, { id: notificationId, userId });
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
    data: markReadData()
  });
  return result.count;
}

// ============================================
// Gestes personnels sur ses propres notifications (routes, sockets et outils de l'agent)
// ============================================

/** Clés de `Notification.data` qui désignent le contexte d'une notification (marquer lu par salon, MP, ticket). */
export type NotificationContextKey = 'threadId' | 'dmUserId' | 'ticketId';

/** Plafond d'une page de notifications, côté route comme côté outil. */
export const NOTIFICATIONS_PAGE_MAX = 100;

export interface ListNotificationsInput {
  read?: boolean;
  type?: NotificationType;
  /** Plusieurs types à la fois (catégories de l'historique) ; s'ajoute à `type` si les deux sont donnés. */
  types?: NotificationType[];
  limit: number;
  offset: number;
}

/** Liste paginée de SES notifications (GET /api/notifications) : la page, le total filtré et le compteur de non lues. */
export async function listUserNotifications(userId: string, input: ListNotificationsInput) {
  const where: { userId: string; isRead?: boolean; AND?: { type: NotificationType | { in: NotificationType[] } }[] } = { userId };
  if (input.read !== undefined) where.isRead = input.read;
  const typeFilters: { type: NotificationType | { in: NotificationType[] } }[] = [];
  if (input.type) typeFilters.push({ type: input.type });
  if (input.types?.length) typeFilters.push({ type: { in: input.types } });
  if (typeFilters.length) where.AND = typeFilters;

  const [notifications, total, unreadCount] = await Promise.all([
    prisma.notification.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: input.limit,
      skip: input.offset,
      include: { sender: { select: { id: true, email: true } } }
    }),
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { userId, isRead: false } })
  ]);
  return { notifications, total, unreadCount };
}

/** Marque lues celles de ses notifications non lues dont `data[key]` vaut `value` ; renvoie le nombre. */
export async function markNotificationsReadByContext(userId: string, key: NotificationContextKey, value: string): Promise<number> {
  // Le payload d'un socket n'est pas typé à l'exécution : seul un id texte désigne un contexte.
  if (typeof value !== 'string' || !value) return 0;
  const { count } = await prisma.notification.updateMany({
    where: { userId, isRead: false, data: { path: [key], equals: value } },
    data: markReadData()
  });
  return count;
}

/**
 * Marque lues celles de ses notifications dont l'id figure dans `ids`. Les ids inconnus ou d'un autre
 * utilisateur sont ignorés ; renvoie le nombre de notifications à soi parmi les ids (déjà lues comprises).
 */
export async function markOwnNotificationsRead(userId: string, ids: string[]): Promise<number> {
  const unique = Array.from(new Set(ids));
  const owned = await prisma.notification.count({ where: { userId, id: { in: unique } } });
  if (owned === 0) return 0;
  // readAt est l'ancre de purge (PC68) : on ne touche qu'aux non lues.
  await prisma.notification.updateMany({ where: { userId, id: { in: unique }, isRead: false }, data: markReadData() });
  return owned;
}

/** Supprime UNE de ses notifications ; faux si elle n'existe pas ou n'est pas à soi. */
export async function deleteOwnNotification(userId: string, id: string): Promise<boolean> {
  const { count } = await prisma.notification.deleteMany({ where: { id, userId } });
  return count > 0;
}

// Garde-fou contre un JSON de préférences qui gonflerait sans fin.
export const MAX_MUTED_PER_KIND = 500;

export interface MuteChange {
  kind: 'thread' | 'space';
  id: string;
  muted: boolean;
  /** Fin de la sourdine ; null = jusqu'à réactivation. Ignoré quand `muted` est faux. */
  until: Date | null;
}

/**
 * Applique des changements de sourdine à ses préférences (PUT /api/notifications/mutes) : on part de l'état en
 * base, sans que le client ait à renvoyer toute la liste qu'un autre appareil a pu modifier entre-temps.
 * La vérification que les salons et espaces existent et sont accessibles revient à l'appelant.
 */
export async function applyMutes(userId: string, changes: MuteChange[]): Promise<ServiceResult<{ notificationPreferences: unknown }>> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { notificationPreferences: true } });
  if (!user) return fail(404, 'User not found');

  const raw = typeof user.notificationPreferences === 'object' && user.notificationPreferences
    ? user.notificationPreferences as Record<string, unknown>
    : {};
  const prefs = parseNotificationPrefs(raw, Date.now());
  // parseNotificationPrefs a déjà écarté les mutes échus : les réécrire tels quels les purge au passage.
  const maps = { thread: { ...prefs.mutedThreads }, space: { ...prefs.mutedSpaces } };

  for (const change of changes) {
    const current = maps[change.kind];
    delete current[change.id];
    if (change.muted) {
      if (Object.keys(current).length >= MAX_MUTED_PER_KIND) return fail(400, 'Too many muted items');
      current[change.id] = change.until ? change.until.toISOString() : null;
    }
  }

  const updated = await prisma.user.update({
    where: { id: userId },
    data: { notificationPreferences: { ...raw, mutedThreads: maps.thread, mutedSpaces: maps.space } },
    select: { notificationPreferences: true }
  });
  return ok({ notificationPreferences: updated.notificationPreferences });
}

/** Rappels à soi créés par l'agent, par heure et par utilisateur (chacun déclenche un push). */
export const SELF_REMINDERS_PER_HOUR = 20;
export const SELF_REMINDER_SOURCE = 'synco_ai';
/** Préfixe fixe du titre : un rappel de l'agent ne peut pas se faire passer pour une notification du système ou d'un tiers. */
export const SELF_REMINDER_PREFIX = 'Rappel Synco AI : ';
const SELF_REMINDER_WINDOW_MS = 60 * 60 * 1000;
const LINK_REMOVED = '[lien retiré]';

/** Texte destiné à l'affichage : sans caractères de contrôle ni de direction/largeur nulle, espaces ramenés à un. */
export function cleanDisplayText(text: string): string {
  return text
    .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Remplace URL, adresses « www. » et noms de domaine (« exemple.fr/x ») : un push n'est pas un moyen d'envoyer un lien. */
export function neutralizeLinks(text: string): string {
  return text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s,;)>"']*/gi, LINK_REMOVED)
    .replace(/\bwww\.[^\s,;)>"']*/gi, LINK_REMOVED)
    .replace(/(?<![\w@.-])(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d+)?(?:\/[^\s,;)>"']*)?/gu, LINK_REMOVED);
}

const cleanReminderText = (text: string): string => cleanDisplayText(neutralizeLinks(cleanDisplayText(text)));

/**
 * Crée une notification pour soi-même (rappel) et envoie le push à ses appareils. Jamais d'e-mail, jamais à un
 * autre utilisateur. Plafond par heure tenu par un compteur propre (dans les préférences), que la suppression de
 * la notification n'efface pas, et vérifié puis incrémenté dans une même transaction sérialisable : deux appels
 * simultanés ne passent pas tous les deux sous le plafond (le perdant reçoit 429).
 */
export async function createSelfReminder(
  userId: string,
  input: { title: string; body?: string },
  now: Date = new Date()
): Promise<ServiceResult<Notification>> {
  const title = cleanReminderText(input.title);
  if (!title || title === LINK_REMOVED) return fail(400, 'Titre invalide.');
  const fullTitle = (SELF_REMINDER_PREFIX + title).slice(0, 200);
  const body = cleanReminderText(input.body ?? '') || title;

  let notification: Notification;
  try {
    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { notificationPreferences: true } });
      if (!user) return null;
      const raw = typeof user.notificationPreferences === 'object' && user.notificationPreferences
        ? user.notificationPreferences as Record<string, unknown>
        : {};
      const prev = (raw.selfReminders ?? {}) as { windowStart?: unknown; count?: unknown };
      const start = typeof prev.windowStart === 'string' ? Date.parse(prev.windowStart) : NaN;
      const inWindow = Number.isFinite(start) && now.getTime() - start < SELF_REMINDER_WINDOW_MS && now.getTime() >= start;
      const count = inWindow && typeof prev.count === 'number' ? prev.count : 0;
      if (count >= SELF_REMINDERS_PER_HOUR) return 'limit' as const;
      const windowStart = inWindow ? new Date(start).toISOString() : now.toISOString();
      await tx.user.update({
        where: { id: userId },
        data: { notificationPreferences: { ...raw, selfReminders: { windowStart, count: count + 1 } } },
      });
      return tx.notification.create({
        data: { userId, senderId: userId, type: 'CUSTOM', title: fullTitle, body, metadata: { source: SELF_REMINDER_SOURCE } }
      });
    }, { isolationLevel: 'Serializable' });
    if (created === null) return fail(404, 'User not found');
    if (created === 'limit') return fail(429, 'Trop de rappels créés, réessayez plus tard.');
    notification = created;
  } catch (error) {
    // Conflit de sérialisation : une autre création est en cours pour ce compte.
    if (typeof error === 'object' && error && (error as { code?: unknown }).code === 'P2034') {
      return fail(429, 'Trop de rappels créés, réessayez plus tard.');
    }
    throw error;
  }
  sendPushNotification(userId, notification).catch(error => {
    console.error('Failed to send push notification:', error);
  });
  return ok(notification);
}

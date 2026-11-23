import { Server, Socket } from 'socket.io';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { sendPushNotification } from '../../services/notificationService.js';
import { markNotificationRead } from '../../privacy/markRead.js';
import { markReadData } from '../../privacy/earlyDeletion.js';

// Schéma de validation
const SendNotificationSchema = z.object({
  userId: z.string(),
  type: z.enum(['MESSAGE', 'CALL', 'MENTION', 'INVITATION', 'CUSTOM']),
  title: z.string().min(1).max(100),
  body: z.string().min(1).max(500),
  data: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

const MarkReadSchema = z.object({
  notificationId: z.string()
});

const MarkAllReadSchema = z.object({});

const GetUnreadCountSchema = z.object({});

// Les clients émettent le plus souvent sans accusé de réception
// (useNotification.ts : socket.emit('notification:mark-read', {...})) :
// callback est alors undefined et l'appeler faisait planter le handler après
// l'écriture en base — puis de nouveau dans le catch (rejet non géré).
type Ack = (response: unknown) => void;
const toAck = (callback: unknown): Ack =>
  typeof callback === 'function' ? (callback as Ack) : () => {};

export default (io: Server, socket: Socket) => {

    // Événement: Envoyer une notification
    socket.on('notification:send', async (payload: any, rawCallback: unknown) => {
      const callback = toAck(rawCallback);
      try {
        // Valider le payload
        const validated = SendNotificationSchema.parse(payload);

        // Vérifier que l'utilisateur est authentifié
        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const senderId = socket.data.userId;
        const { userId, type, title, body, data, metadata } = validated;

        // Même règle que POST /api/notifications depuis N3 : un client ne
        // notifie que lui-même. Sans ça, tout compte authentifié — y compris
        // sans aucune appartenance commune avec la cible — poussait un titre
        // et un corps arbitraires vers n'importe quel utilisateur de la
        // plateforme, jusque dans ses notifications système via FCM/APNS,
        // avec le branding légitime de l'application (audit P9).
        //
        // Les notifications inter-utilisateurs légitimes passent par
        // createAndSendNotification(), côté serveur, après un contrôle métier
        // (assignation de tâche, ajout à un espace, mention).
        if (userId !== senderId) {
          callback({ success: false, error: 'Cannot send notification to other users' });
          return;
        }

        // 1. Créer la notification en base
        const notification = await prisma.notification.create({
          data: {
            userId,
            senderId,
            type,
            title,
            body,
            data,
            metadata
          }
        });

        // 2. Envoyer la notification via WebSocket au destinataire
        io.to(userId).emit('notification:push', {
          id: notification.id,
          userId: notification.userId,
          senderId: notification.senderId,
          type: notification.type,
          title: notification.title,
          body: notification.body,
          data: notification.data,
          metadata: notification.metadata,
          isRead: notification.isRead,
          createdAt: notification.createdAt,
          timestamp: new Date().toISOString()
        });

        // 3. Déclencher l'envoi push (FCM/APNS) en arrière-plan
        // Ne pas attendre le résultat pour ne pas bloquer la réponse
        sendPushNotification(userId, notification)
          .catch(error => {
            console.error('Failed to send push notification:', error);
          });

        // 4. Notifier le client que la notification a été envoyée
        callback({
          success: true,
          id: notification.id
        });

      } catch (error) {
        console.error('Notification send error:', error);

        if (error instanceof z.ZodError) {
          callback({
            success: false,
            error: 'Invalid payload',
            details: (error as any).errors
          });
        } else if (error instanceof Error) {
          callback({
            success: false,
            error: error.message
          });
        } else {
          callback({
            success: false,
            error: 'Unknown error'
          });
        }
      }
    });

    // Événement: Marquer une notification comme lue
    socket.on('notification:mark-read', async (payload: any, rawCallback: unknown) => {
      const callback = toAck(rawCallback);
      try {
        const validated = MarkReadSchema.parse(payload);

        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const userId = socket.data.userId;
        const { notificationId } = validated;

        if (!(await markNotificationRead(prisma, { id: notificationId, userId }))) {
          throw new Error('Notification not found');
        }

        callback({
          success: true,
          notificationId
        });

        // Notifier le client que la notification a été marquée comme lue.
        // `isRead` doit être présent : useNotification.ts fait
        // `notification.isRead = data.isRead` sans filet, donc son absence ici
        // mettait isRead à `undefined` juste après l'optimistic update à
        // `true` — la notification réapparaissait comme non lue dans la
        // même session, immédiatement après le clic qui venait de la retirer.
        socket.emit('notification:read', {
          notificationId,
          isRead: true
        });

      } catch (error) {
        console.error('Mark read error:', error);

        if (error instanceof z.ZodError) {
          callback({
            success: false,
            error: 'Invalid payload',
            details: (error as any).errors
          });
        } else if (error instanceof Error) {
          callback({
            success: false,
            error: error.message
          });
        } else {
          callback({
            success: false,
            error: 'Unknown error'
          });
        }
      }
    });

    // Événement: Marquer toutes les notifications comme lues
    socket.on('notification:mark-all-read', async (payload: any, rawCallback: unknown) => {
      const callback = toAck(rawCallback);
      try {
        MarkAllReadSchema.parse(payload ?? {});

        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const userId = socket.data.userId;

        const result = await prisma.notification.updateMany({
          where: {
            userId,
            isRead: false
          },
          data: markReadData()
        });

        callback({
          success: true,
          count: result.count
        });

        // Notifier le client
        socket.emit('notification:all-read', {
          count: result.count
        });

      } catch (error) {
        console.error('Mark all read error:', error);

        if (error instanceof z.ZodError) {
          callback({
            success: false,
            error: 'Invalid payload',
            details: (error as any).errors
          });
        } else if (error instanceof Error) {
          callback({
            success: false,
            error: error.message
          });
        } else {
          callback({
            success: false,
            error: 'Unknown error'
          });
        }
      }
    });

    // Événement: Marquer les notifications d'un thread comme lues
    socket.on('notification:mark-read-by-thread', async (payload: { threadId: string }, callback: any) => {
      try {
        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const userId = socket.data.userId;
        const { threadId } = payload;

        if (!threadId) throw new Error('threadId required');

        const unread = await prisma.notification.findMany({
          where: { userId, isRead: false }
        });

        const toMark = unread.filter(n => {
          const d = n.data as any;
          return d && d.threadId === threadId;
        }).map(n => n.id);

        if (toMark.length > 0) {
          await prisma.notification.updateMany({
            where: { id: { in: toMark }, isRead: false },
            data: markReadData()
          });
        }

        if (callback) {
          callback({ success: true, count: toMark.length });
        }

        // Notifier le client pour synchro multi-onglets
        socket.emit('notification:thread-read', { threadId, count: toMark.length });

      } catch (error) {
        console.error('Mark read by thread error:', error);
        if (callback) callback({ success: false, error: 'Unknown error' });
      }
    });

    // Événement: Marquer les notifications d'un DM comme lues
    socket.on('notification:mark-read-by-dm', async (payload: { dmUserId: string }, callback: any) => {
      try {
        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const userId = socket.data.userId;
        const { dmUserId } = payload;

        if (!dmUserId) throw new Error('dmUserId required');

        const unread = await prisma.notification.findMany({
          where: { userId, isRead: false }
        });

        const toMark = unread.filter(n => {
          const d = n.data as any;
          return d && d.dmUserId === dmUserId;
        }).map(n => n.id);

        if (toMark.length > 0) {
          await prisma.notification.updateMany({
            where: { id: { in: toMark }, isRead: false },
            data: markReadData()
          });
        }

        if (callback) {
          callback({ success: true, count: toMark.length });
        }

        // Notifier le client pour synchro multi-onglets
        socket.emit('notification:dm-read', { dmUserId, count: toMark.length });

      } catch (error) {
        console.error('Mark read by dm error:', error);
        if (callback) callback({ success: false, error: 'Unknown error' });
      }
    });

    // Événement: Marquer les notifications d'un ticket de support comme lues
    // (même mécanisme que mark-read-by-thread/dm ci-dessus, pour le rond
    // rouge le long du chemin menu → panel → ticket côté app).
    socket.on('notification:mark-read-by-support-ticket', async (payload: { ticketId: string }, callback: any) => {
      try {
        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const userId = socket.data.userId;
        const { ticketId } = payload;

        if (!ticketId) throw new Error('ticketId required');

        const unread = await prisma.notification.findMany({
          where: { userId, isRead: false }
        });

        const toMark = unread.filter(n => {
          const d = n.data as any;
          return d && d.ticketId === ticketId;
        }).map(n => n.id);

        if (toMark.length > 0) {
          await prisma.notification.updateMany({
            where: { id: { in: toMark }, isRead: false },
            data: markReadData()
          });
        }

        if (callback) {
          callback({ success: true, count: toMark.length });
        }

        // Notifier le client pour synchro multi-onglets
        socket.emit('notification:support-ticket-read', { ticketId, count: toMark.length });

      } catch (error) {
        console.error('Mark read by support ticket error:', error);
        if (callback) callback({ success: false, error: 'Unknown error' });
      }
    });

    // Événement: Obtenir le nombre de notifications non lues
    socket.on('notification:get-unread-count', async (payload: any, rawCallback: unknown) => {
      const callback = toAck(rawCallback);
      try {
        GetUnreadCountSchema.parse(payload ?? {});

        if (!socket.data.userId) {
          throw new Error('Unauthorized');
        }

        const userId = socket.data.userId;

        const unreadCount = await prisma.notification.count({
          where: {
            userId,
            isRead: false
          }
        });

        callback({
          success: true,
          count: unreadCount
        });

      } catch (error) {
        console.error('Get unread count error:', error);

        if (error instanceof z.ZodError) {
          callback({
            success: false,
            error: 'Invalid payload',
            details: (error as any).errors
          });
        } else if (error instanceof Error) {
          callback({
            success: false,
            error: error.message
          });
        } else {
          callback({
            success: false,
            error: 'Unknown error'
          });
        }
      }
    });

    // Événement: Abonnement aux notifications
    socket.on('notification:subscribe', (userId: string) => {
      if (socket.data.userId === userId) {
        socket.join(userId);
        console.log(`[WS] Socket ${socket.id} joined notification room for user ${userId}`);
      }
    });

    // Événement: Désabonnement des notifications
    socket.on('notification:unsubscribe', (userId: string) => {
      const currentUserId = socket.data.userId;
      if (currentUserId === userId) {
        socket.leave(userId);
        console.log(`[WS] Socket ${socket.id} left notification room for user ${userId}`);
      }
    });
}

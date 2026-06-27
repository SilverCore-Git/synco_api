# 🎯 Notifications - WebSocket Integration

> **Projet** : Synco - Système de notifications push
> **Date** : 27 Juin 2026
> **Priorité** : ⭐⭐⭐⭐⭐ (Critique)
> **Statut** : À implémenter
> **Dépendances** : [Database Schema](./notifications_database.md), [API Endpoints](./notifications_api.md)

---

## 🎯 Contexte

Ce document décrit l'**intégration WebSocket** pour le système de notifications. Elle permet :
- L'envoi de notifications en **temps réel** via WebSocket
- La synchronisation entre le frontend et le backend
- Le déclenchement des notifications push (FCM/APNS)

**Architecture** :
```
Frontend (Vue) → WebSocket → Backend → FCM/APNS → Device
```

---

## 🔌 Nouveaux événements WebSocket

### 📥 **Événements Client → Serveur**

#### **1. `notification:send`** - Envoyer une notification

Déclenché quand le frontend veut envoyer une notification à un autre utilisateur.

**Payload** :
```typescript
{
  userId: string;        // ID du destinataire
  type: NotificationType; // MESSAGE | CALL | MENTION | INVITATION | CUSTOM
  title: string;         // Titre (max 100 chars)
  body: string;          // Corps (max 500 chars)
  data?: Record<string, any>; // Données supplémentaires
  metadata?: {
    priority?: 'high' | 'normal' | 'low';
    sound?: boolean;
    badge?: number;
  };
}
```

**Exemple d'utilisation (frontend)** :
```typescript
// Dans ChatView.vue ou un composable
socket.emit('notification:send', {
  userId: 'user-123',
  type: 'MESSAGE',
  title: 'Nouveau message',
  body: 'Vous avez reçu un message de John Doe',
  data: {
    threadId: 'thread-456',
    senderId: 'user-789',
    senderName: 'John Doe'
  },
  metadata: {
    priority: 'high',
    sound: true
  }
});
```

**Backend - Gestion de l'événement** :
```typescript
// src/websocket/routes/notifications.ts
import { Server, Socket } from 'socket.io';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { sendPushNotification } from '../../services/notificationService';

// Schéma de validation
const SendNotificationSchema = z.object({
  userId: z.string(),
  type: z.enum(['MESSAGE', 'CALL', 'MENTION', 'INVITATION', 'CUSTOM']),
  title: z.string().min(1).max(100),
  body: z.string().min(1).max(500),
  data: z.record(z.any()).optional(),
  metadata: z.record(z.any()).optional()
});

export function setupNotificationRoutes(io: Server) {
  io.on('connection', (socket: Socket) => {
    
    // Événement: Envoyer une notification
    socket.on('notification:send', async (payload: any, callback: any) => {
      try {
        // Valider le payload
        const validated = SendNotificationSchema.parse(payload);
        
        // Vérifier que l'utilisateur est authentifié
        if (!socket.user) {
          throw new Error('Unauthorized');
        }
        
        const senderId = socket.user.id;
        const { userId, type, title, body, data, metadata } = validated;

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
            details: error.errors
          });
        } else {
          callback({
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
          });
        }
      }
    });
  });
}
```

---

#### **2. `notification:read`** - Marquer une notification comme lue

Déclenché quand le frontend marque une notification comme lue.

**Payload** :
```typescript
{
  notificationId: string;
}
```

**Backend - Gestion de l'événement** :
```typescript
// Dans setupNotificationRoutes (suite)
socket.on('notification:read', async (payload: { notificationId: string }, callback: any) => {
  try {
    const { notificationId } = payload;
    
    // Vérifier que l'utilisateur est le propriétaire de la notification
    const notification = await prisma.notification.findUnique({
      where: { id: notificationId }
    });

    if (!notification) {
      throw new Error('Notification not found');
    }

    if (notification.userId !== socket.user.id) {
      throw new Error('Forbidden: This notification does not belong to you');
    }

    // Marquer comme lue
    const updated = await prisma.notification.update({
      where: { id: notificationId },
      data: { isRead: true }
    });

    // Notifier tous les clients connectés de l'utilisateur
    io.to(notification.userId).emit('notification:read', {
      notificationId: updated.id,
      isRead: updated.isRead
    });

    callback({ success: true, isRead: updated.isRead });

  } catch (error) {
    console.error('Notification read error:', error);
    callback({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});
```

---

### 📤 **Événements Serveur → Client**

#### **1. `notification:push`** - Nouvelle notification push reçue

Émis quand une notification est envoyée au client.

**Payload** :
```typescript
{
  id: string;
  userId: string;
  senderId?: string;
  type: NotificationType;
  title: string;
  body: string;
  data?: Record<string, any>;
  metadata?: Record<string, any>;
  isRead: boolean;
  createdAt: string;
  timestamp: string; // Quand l'événement a été émis
}
```

**Frontend - Écoute de l'événement** :
```typescript
// src/composables/useNotifications.ts
const setupWebSocketListeners = () => {
  if (!socket.value) return;

  socket.value.on('notification:push', (notification: AppNotification) => {
    // Ajouter à la liste des notifications
    notifications.value.unshift(notification);
    
    // Afficher une toast notification
    showToastNotification(notification);
    
    // Incrémenter le compteur de notifications non lues
    // (Géré automatiquement par computed unreadCount)
  });
};
```

---

#### **2. `notification:sent`** - Confirmation d'envoi

Émis pour confirmer que une notification a été envoyée avec succès.

**Payload** :
```typescript
{
  success: boolean;
  id?: string;
  error?: string;
}
```

---

#### **3. `notification:read`** - Notification marquée comme lue

Émis quand une notification est marquée comme lue (pour synchroniser entre onglets).

**Payload** :
```typescript
{
  notificationId: string;
  isRead: boolean;
}
```

**Frontend - Écoute de l'événement** :
```typescript
// src/composables/useNotifications.ts
socket.value.on('notification:read', (data: { notificationId: string; isRead: boolean }) => {
  const notification = notifications.value.find(n => n.id === data.notificationId);
  if (notification) {
    notification.isRead = data.isRead;
  }
});
```

---

## 🔐 Middleware WebSocket

### **1. Middleware d'authentification**

Le middleware existant (`src/websocket/middleware/auth.ts`) doit déjà gérer l'authentification. Vérifier qu'il est appliqué aux routes de notification.

```typescript
// src/websocket/ws.ts
import { setupNotificationRoutes } from './routes/notifications';

export function setupWebSocket(io: Server) {
  // Appliquer le middleware d'authentification
  io.use(authMiddleware);
  
  // Configurer les routes de notification
  setupNotificationRoutes(io);
  
  // ... autres routes
}
```

---

### **2. Middleware de rate limiting**

Protéger contre l'abus d'envoi de notifications.

```typescript
// src/websocket/middleware/rateLimit.ts
import { RateLimiterMemory } from 'rate-limiter-flexible';

const notificationRateLimiter = new RateLimiterMemory({
  points: 5, // 5 notifications
  duration: 60, // par minute
});

export function notificationRateLimit() {
  return async (socket: Socket, next: (err?: Error) => void) => {
    try {
      await notificationRateLimiter.consume(socket.user.id);
      next();
    } catch (error) {
      next(new Error('Too many notifications. Please try again later.'));
    }
  };
}
```

**Application** :
```typescript
// src/websocket/routes/notifications.ts
import { notificationRateLimit } from '../middleware/rateLimit';

export function setupNotificationRoutes(io: Server) {
  io.on('connection', (socket: Socket) => {
    
    // Appliquer le rate limiting à l'événement notification:send
    socket.use(notificationRateLimit());
    
    socket.on('notification:send', ...);
    // ...
  });
}
```

---

## 🎪 Service de notification unifié

Créer un service centralisé pour gérer l'envoi des notifications.

```typescript
// src/services/notificationService.ts
import { prisma } from '../lib/prisma';
import { sendFCMNotification } from './fcmService';
import { sendAPNSNotification } from './apnsService';
import type { Notification } from '@prisma/client';

interface SendNotificationOptions {
  userId: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, any>;
  metadata?: Record<string, any>;
  senderId?: string;
}

/**
 * Créer une notification et l'envoyer via WebSocket
 */
export async function createAndSendNotification(
  options: SendNotificationOptions
): Promise<Notification> {
  const { userId, type, title, body, data, metadata, senderId } = options;

  // Créer la notification en base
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

  return notification;
}

/**
 * Envoyer une notification push (FCM/APNS) à un utilisateur
 */
export async function sendPushNotification(
  userId: string,
  notification: Notification
) {
  try {
    // Récupérer tous les tokens actifs de l'utilisateur
    const tokens = await prisma.notificationToken.findMany({
      where: {
        userId,
        isActive: true
      }
    });

    // Envoyer via FCM
    const fcmTokens = tokens.filter(t => t.platform === 'fcm');
    await Promise.all(
      fcmTokens.map(token => 
        sendFCMNotification(userId, {
          token: token.token,
          title: notification.title,
          body: notification.body,
          data: notification.data
        })
      )
    );

    // Envoyer via APNS
    const apnsTokens = tokens.filter(t => t.platform === 'apns');
    await Promise.all(
      apnsTokens.map(token => 
        sendAPNSNotification(userId, {
          token: token.token,
          title: notification.title,
          body: notification.body,
          data: notification.data
        })
      )
    );

    // Marquer la notification comme envoyée
    await prisma.notification.update({
      where: { id: notification.id },
      data: { isSent: true }
    });

  } catch (error) {
    console.error('Failed to send push notifications:', error);
    // Ne pas échouer même si l'envoi push échoue
  }
}

/**
 * Envoyer une notification via WebSocket
 */
export function sendWebSocketNotification(
  io: Server,
  userId: string,
  notification: Notification
) {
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
    isSent: notification.isSent,
    createdAt: notification.createdAt,
    timestamp: new Date().toISOString()
  });
}
```

---

## 🔄 Synchronisation multi-onglets

Pour synchroniser les notifications entre plusieurs onglets du même utilisateur :

```typescript
// src/websocket/routes/notifications.ts

// Stocker les sockets par utilisateur
const userSockets = new Map<string, Set<Socket>>();

// Dans le on('connection')
socket.on('connect', () => {
  if (socket.user) {
    const userId = socket.user.id;
    if (!userSockets.has(userId)) {
      userSockets.set(userId, new Set());
    }
    userSockets.get(userId)?.add(socket);
  }
});

socket.on('disconnect', () => {
  if (socket.user) {
    const userId = socket.user.id;
    userSockets.get(userId)?.delete(socket);
    if (userSockets.get(userId)?.size === 0) {
      userSockets.delete(userId);
    }
  }
});

// Fonction pour émettre à tous les sockets d'un utilisateur
export function emitToUser(io: Server, userId: string, event: string, data: any) {
  const sockets = userSockets.get(userId);
  if (sockets) {
    sockets.forEach(socket => {
      socket.emit(event, data);
    });
  }
  // Fallback: utiliser io.to() si userSockets n'est pas utilisé
  io.to(userId).emit(event, data);
}
```

---

## 🧪 Tests à implémenter

1. ✅ Test de l'événement `notification:send` avec payload valide
2. ✅ Test de la validation Zod (payload invalide)
3. ✅ Test de l'événement `notification:read`
4. ✅ Test de la synchronisation entre onglets
5. ✅ Test du rate limiting (5 notifications/minute max)
6. ✅ Test avec utilisateur non authentifié (doit échouer)
7. ✅ Test avec notification belonging à un autre utilisateur (doit échouer)
8. ✅ Test de l'envoi push (FCM/APNS) déclenché

---

## 🔐 Sécurité

### **1. Authentication**
- Tous les événements nécessitent une **connexion WebSocket authentifiée**
- Vérifier `socket.user` existe avant de traiter les événements

### **2. Autorisation**
- Les utilisateurs ne peuvent envoyer des notifications **qu'à des utilisateurs avec qui ils ont une relation**
- Implémenter `canSendNotification(senderId, recipientId)` pour vérifier :
  - Même organisation
  - Amis/DM existant
  - Admin

### **3. Validation**
- Valider tous les payloads avec **Zod**
- Limiter la taille des champs `title` et `body`

### **4. Rate Limiting**
- Limiter à **5 notifications/minute** par utilisateur
- Empêcher le spam

### **5. Logging**
- Ne **JAMAIS** logger les jetons de notification
- Logger uniquement : userId, type, timestamp

---

## 📌 Dépendances nécessaires

- ✅ `socket.io` (déjà présent)
- ✅ `zod` (déjà présent)
- ✅ `prisma` (déjà présent)

---

## 🔗 Liens vers les autres documents

- [Notifications - Database Schema](./notifications_database.md)
- [Notifications - API Endpoints](./notifications_api.md)
- [Notifications - FCM Service](./notifications_fcm.md)
- [Notifications - APNS Service](./notifications_apns.md)

---

## ✅ Checklist d'implémentation

- [ ] Créer `src/websocket/routes/notifications.ts`
- [ ] Créer le middleware `src/websocket/middleware/rateLimit.ts`
- [ ] Intégrer les routes dans `src/websocket/ws.ts`
- [ ] Créer le service `src/services/notificationService.ts`
- [ ] Implémenter tous les événements décrits
- [ ] Configurer le rate limiting
- [ ] Tester chaque événement
- [ ] Vérifier la sécurité (authentication, autorisation, validation)
- [ ] Tester la synchronisation multi-onglets

---

## 📝 Exemple d'utilisation complet

### Frontend (Vue)
```vue
<script setup lang="ts">
import { useWSocket } from '../composables/useWSocket';
import { useNotifications } from '../composables/useNotifications';

const { socket } = useWSocket();
const { sendNotification } = useNotifications();

// Envoyer une notification
const handleSendMessage = async () => {
  await sendNotification(
    'user-123', // destinataire
    'MESSAGE',
    'Nouveau message',
    'Vous avez reçu un message',
    { threadId: 'thread-456' }
  );
};

// Ou directement via WebSocket
const sendViaWebSocket = () => {
  socket.value?.emit('notification:send', {
    userId: 'user-123',
    type: 'MESSAGE',
    title: 'Nouveau message',
    body: 'Contenu du message',
    data: { threadId: 'thread-456' }
  }, (response) => {
    if (response.success) {
      console.log('Notification envoyée:', response.id);
    } else {
      console.error('Erreur:', response.error);
    }
  });
};
</script>
```

### Backend (WebSocket)
```typescript
// Déjà implémenté dans les sections précédentes
```

---

> **⚠️ IMPORTANT** : L'intégration WebSocket doit être implémentée **après** le schéma de base de données et l'API REST, et **avant** ou **en parallèle** des services FCM/APNS.

---

*Document généré pour le projet Synco - 27 Juin 2026*
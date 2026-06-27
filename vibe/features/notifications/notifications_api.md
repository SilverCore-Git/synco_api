# 🔌 Notifications - API Endpoints

> **Projet** : Synco - Système de notifications push
> **Date** : 27 Juin 2026
> **Priorité** : ⭐⭐⭐⭐⭐ (Critique)
> **Statut** : À implémenter
> **Dépendances** : [Database Schema](./notifications_database.md)

---

## 🎯 Contexte

Ce document décrit les **endpoints REST API** nécessaires pour gérer les notifications dans Synco. Ces endpoints permettent :
- L'enregistrement et la gestion des jetons de notification (FCM/APNS/Tauri)
- La création, lecture et gestion des notifications
- L'intégration avec le système WebSocket existant

---

## 🔒 Middleware de sécurité

### 1. Middleware de permission pour les notifications

Créer un nouveau middleware pour vérifier les permissions sur les notifications :

```typescript
// src/middleware/notification.ts
import { Request, Response, NextFunction } from 'express';
import { getPermission } from '../lib/permissions';
import { z } from 'zod';

// Middleware pour vérifier que l'utilisateur peut accéder à la ressource
export const notificationPermission = (type: 'read' | 'write' | 'admin') => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.user.id;
    const resourceUserId = req.params.userId || req.body.userId;

    // L'utilisateur peut toujours accéder à ses propres ressources
    if (userId === resourceUserId) {
      return next();
    }

    // Sinon, vérifier les permissions admin
    if (!getPermission(userId, resourceUserId, type)) {
      return res.status(403).json({
        error: 'Forbidden: You do not have permission to access this resource'
      });
    }

    next();
  };
};

// Middleware pour valider l'ID de notification
import { prisma } from '../lib/prisma';

export const validateNotificationOwnership = async (
  req: Request, 
  res: Response, 
  next: NextFunction
) => {
  const { id } = req.params;
  
  try {
    const notification = await prisma.notification.findUnique({
      where: { id }
    });

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    // Vérifier que l'utilisateur est le propriétaire
    if (notification.userId !== req.user.id) {
      return res.status(403).json({
        error: 'Forbidden: This notification does not belong to you'
      });
    }

    // Attacher la notification à la requête
    (req as any).notification = notification;
    next();
  } catch (error) {
    next(error);
  }
};
```

---

## 📡 Endpoints REST

### 🔹 **1. Gestion des jetons de notification**

#### **POST /api/notifications/tokens**
Enregistrer un nouveau token de notification (FCM/APNS/Tauri).

**Authentication** : Requiert JWT valide
**Permission** : L'utilisateur peut seulement enregistrer ses propres tokens

```typescript
// src/routes/notifications.ts
import express from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { authenticate } from '../middleware/auth';

const router = express.Router();

// Schéma de validation
const RegisterTokenSchema = z.object({
  token: z.string().min(1, 'Token is required'),
  platform: z.enum(['fcm', 'apns', 'tauri']),
  deviceId: z.string().optional(),
  deviceInfo: z.record(z.any()).optional()
});

router.post('/tokens', authenticate, async (req, res) => {
  try {
    const validated = RegisterTokenSchema.parse(req.body);
    const userId = req.user.id;

    // Désactiver les anciens tokens pour ce device (si deviceId fourni)
    if (validated.deviceId) {
      await prisma.notificationToken.updateMany({
        where: {
          userId,
          deviceId: validated.deviceId
        },
        data: { isActive: false }
      });
    }

    // Créer le nouveau token
    const token = await prisma.notificationToken.create({
      data: {
        userId,
        token: validated.token,
        platform: validated.platform,
        deviceId: validated.deviceId,
        deviceInfo: validated.deviceInfo,
        isActive: true
      }
    });

    res.status(201).json({
      id: token.id,
      userId: token.userId,
      platform: token.platform,
      isActive: token.isActive,
      createdAt: token.createdAt
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors });
    }
    console.error('Error registering token:', error);
    res.status(500).json({ error: 'Failed to register notification token' });
  }
});
```

**Request Body** :
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "platform": "fcm",
  "deviceId": "device-uuid-12345",
  "deviceInfo": {
    "os": "Android",
    "version": "13",
    "model": "Pixel 7"
  }
}
```

**Response 201** :
```json
{
  "id": "clxxxxx",
  "userId": "user-123",
  "platform": "fcm",
  "isActive": true,
  "createdAt": "2026-06-27T10:00:00.000Z"
}
```

---

#### **GET /api/notifications/tokens**
Lister tous les tokens de l'utilisateur.

**Authentication** : Requiert JWT valide

```typescript
router.get('/tokens', authenticate, async (req, res) => {
  try {
    const tokens = await prisma.notificationToken.findMany({
      where: {
        userId: req.user.id
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json({
      tokens: tokens.map(t => ({
        id: t.id,
        userId: t.userId,
        platform: t.platform,
        deviceId: t.deviceId,
        deviceInfo: t.deviceInfo,
        isActive: t.isActive,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt
      }))
    });
  } catch (error) {
    console.error('Error fetching tokens:', error);
    res.status(500).json({ error: 'Failed to fetch notification tokens' });
  }
});
```

**Response 200** :
```json
{
  "tokens": [
    {
      "id": "clxxxxx",
      "userId": "user-123",
      "platform": "fcm",
      "deviceId": "device-uuid-12345",
      "deviceInfo": {"os": "Android", "version": "13"},
      "isActive": true,
      "createdAt": "2026-06-27T10:00:00.000Z",
      "updatedAt": "2026-06-27T10:00:00.000Z"
    }
  ]
}
```

---

#### **DELETE /api/notifications/tokens/:id**
Supprimer un token de notification.

**Authentication** : Requiert JWT valide

```typescript
router.delete('/tokens/:id', authenticate, async (req, res) => {
  try {
    const { id } = req.params;

    // Vérifier que le token appartient à l'utilisateur
    const token = await prisma.notificationToken.findUnique({
      where: { id }
    });

    if (!token) {
      return res.status(404).json({ error: 'Token not found' });
    }

    if (token.userId !== req.user.id) {
      return res.status(403).json({
        error: 'Forbidden: This token does not belong to you'
      });
    }

    await prisma.notificationToken.delete({
      where: { id }
    });

    res.json({ success: true, message: 'Token deleted successfully' });
  } catch (error) {
    console.error('Error deleting token:', error);
    res.status(500).json({ error: 'Failed to delete notification token' });
  }
});
```

**Response 200** :
```json
{
  "success": true,
  "message": "Token deleted successfully"
}
```

---

### 🔹 **2. Gestion des notifications**

#### **GET /api/notifications**
Lister les notifications de l'utilisateur avec pagination.

**Authentication** : Requiert JWT valide

```typescript
const ListNotificationsSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(20),
  offset: z.coerce.number().min(0).default(0),
  read: z.boolean().optional(), // Filtrer par statut de lecture
  type: z.enum(['MESSAGE', 'CALL', 'MENTION', 'INVITATION', 'CUSTOM']).optional()
});

router.get('/', authenticate, async (req, res) => {
  try {
    const validated = ListNotificationsSchema.parse(req.query);
    const userId = req.user.id;

    const where: any = { userId };
    if (validated.read !== undefined) {
      where.isRead = validated.read;
    }
    if (validated.type) {
      where.type = validated.type;
    }

    const [notifications, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: validated.limit,
        skip: validated.offset,
        include: {
          sender: {
            select: { id: true, username: true, displayName: true }
          }
        }
      }),
      prisma.notification.count({ where }),
      prisma.notification.count({
        where: { userId, isRead: false }
      })
    ]);

    res.json({
      notifications: notifications.map(n => ({
        id: n.id,
        userId: n.userId,
        sender: n.sender ? {
          id: n.sender.id,
          username: n.sender.username,
          displayName: n.sender.displayName
        } : null,
        type: n.type,
        title: n.title,
        body: n.body,
        data: n.data,
        isRead: n.isRead,
        isSent: n.isSent,
        metadata: n.metadata,
        createdAt: n.createdAt
      })),
      total,
      unreadCount
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors });
    }
    console.error('Error fetching notifications:', error);
    res.status(500).json({ error: 'Failed to fetch notifications' });
  }
});
```

**Query Parameters** :
```
?limit=20&offset=0&read=false&type=MESSAGE
```

**Response 200** :
```json
{
  "notifications": [
    {
      "id": "clxxxxx",
      "userId": "user-123",
      "sender": {
        "id": "user-456",
        "username": "johndoe",
        "displayName": "John Doe"
      },
      "type": "MESSAGE",
      "title": "Nouveau message",
      "body": "Vous avez reçu un message de John Doe",
      "data": {
        "threadId": "thread-789",
        "senderId": "user-456"
      },
      "isRead": false,
      "isSent": true,
      "createdAt": "2026-06-27T10:00:00.000Z"
    }
  ],
  "total": 1,
  "unreadCount": 1
}
```

---

#### **POST /api/notifications**
Créer une nouvelle notification.

**Authentication** : Requiert JWT valide
**Permission** : Seuls les admins ou les services internes peuvent créer des notifications pour d'autres utilisateurs

```typescript
const CreateNotificationSchema = z.object({
  userId: z.string(),
  type: z.enum(['MESSAGE', 'CALL', 'MENTION', 'INVITATION', 'CUSTOM']),
  title: z.string().min(1).max(100),
  body: z.string().min(1).max(500),
  data: z.record(z.any()).optional(),
  metadata: z.record(z.any()).optional()
});

router.post('/', authenticate, async (req, res) => {
  try {
    const validated = CreateNotificationSchema.parse(req.body);
    const senderId = req.user.id;

    // Vérifier que l'expéditeur peut envoyer une notification à ce destinataire
    // (Logique métier : dans une même org, amis, etc.)
    // Pour l'instant, on autorise si c'est le même utilisateur ou admin
    if (validated.userId !== req.user.id) {
      // TODO: Implémenter la logique de permission entre utilisateurs
      // if (!await canSendNotification(senderId, validated.userId)) {
      //   return res.status(403).json({ error: 'Cannot send notification to this user' });
      // }
    }

    const notification = await prisma.notification.create({
      data: {
        userId: validated.userId,
        senderId,
        type: validated.type,
        title: validated.title,
        body: validated.body,
        data: validated.data,
        metadata: validated.metadata || {}
      }
    });

    // TODO: Déclencher l'envoi push via FCM/APNS
    // sendPushNotification(validated.userId, notification);

    res.status(201).json({
      id: notification.id,
      userId: notification.userId,
      senderId: notification.senderId,
      type: notification.type,
      title: notification.title,
      body: notification.body,
      data: notification.data,
      isRead: notification.isRead,
      isSent: notification.isSent,
      createdAt: notification.createdAt
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({ error: error.errors });
    }
    console.error('Error creating notification:', error);
    res.status(500).json({ error: 'Failed to create notification' });
  }
});
```

**Request Body** :
```json
{
  "userId": "user-123",
  "type": "MESSAGE",
  "title": "Nouveau message",
  "body": "Vous avez reçu un message de John Doe",
  "data": {
    "threadId": "thread-789",
    "senderId": "user-456",
    "senderName": "John Doe"
  },
  "metadata": {
    "priority": "high",
    "sound": true
  }
}
```

**Response 201** :
```json
{
  "id": "clxxxxx",
  "userId": "user-123",
  "senderId": "user-789",
  "type": "MESSAGE",
  "title": "Nouveau message",
  "body": "Vous avez reçu un message de John Doe",
  "data": {"threadId": "thread-789", "senderId": "user-456"},
  "isRead": false,
  "isSent": false,
  "createdAt": "2026-06-27T10:00:00.000Z"
}
```

---

#### **PATCH /api/notifications/:id/read**
Marquer une notification comme lue.

**Authentication** : Requiert JWT valide

```typescript
router.patch('/:id/read', 
  authenticate, 
  validateNotificationOwnership,
  async (req, res) => {
    try {
      const { id } = req.params;

      const notification = await prisma.notification.update({
        where: { id },
        data: { isRead: true }
      });

      res.json({
        id: notification.id,
        isRead: notification.isRead
      });
    } catch (error) {
      console.error('Error marking notification as read:', error);
      res.status(500).json({ error: 'Failed to mark notification as read' });
    }
  }
);
```

**Response 200** :
```json
{
  "id": "clxxxxx",
  "isRead": true
}
```

---

#### **PATCH /api/notifications/read-all**
Marquer toutes les notifications de l'utilisateur comme lues.

**Authentication** : Requiert JWT valide

```typescript
router.patch('/read-all', authenticate, async (req, res) => {
  try {
    const userId = req.user.id;

    const result = await prisma.notification.updateMany({
      where: {
        userId,
        isRead: false
      },
      data: { isRead: true }
    });

    res.json({
      count: result.count
    });
  } catch (error) {
    console.error('Error marking all notifications as read:', error);
    res.status(500).json({ error: 'Failed to mark all notifications as read' });
  }
});
```

**Response 200** :
```json
{
  "count": 5
}
```

---

#### **DELETE /api/notifications/:id**
Supprimer une notification.

**Authentication** : Requiert JWT valide

```typescript
router.delete('/:id', 
  authenticate, 
  validateNotificationOwnership,
  async (req, res) => {
    try {
      const { id } = req.params;

      await prisma.notification.delete({
        where: { id }
      });

      res.json({
        success: true,
        message: 'Notification deleted successfully'
      });
    } catch (error) {
      console.error('Error deleting notification:', error);
      res.status(500).json({ error: 'Failed to delete notification' });
    }
  }
);
```

**Response 200** :
```json
{
  "success": true,
  "message": "Notification deleted successfully"
}
```

---

## 📦 Routes complètes

```typescript
// src/routes/notifications.ts
import express from 'express';
import { authenticate } from '../middleware/auth';
import { notificationPermission, validateNotificationOwnership } from '../middleware/notification';

const router = express.Router();

// Routes pour les tokens
router.post('/tokens', authenticate, registerToken);
router.get('/tokens', authenticate, listTokens);
router.delete('/tokens/:id', authenticate, deleteToken);

// Routes pour les notifications
router.get('/', authenticate, listNotifications);
router.post('/', authenticate, createNotification);
router.patch('/:id/read', authenticate, validateNotificationOwnership, markAsRead);
router.patch('/read-all', authenticate, markAllAsRead);
router.delete('/:id', authenticate, validateNotificationOwnership, deleteNotification);

export default router;
```

---

## 🔗 Intégration avec l'index

```typescript
// src/index.ts
import notificationsRouter from './routes/notifications';

// ... autre code

// Monter les routes de notifications
app.use('/api/notifications', notificationsRouter);
```

---

## 🧪 Tests à implémenter

1. ✅ Test POST /tokens avec un token FCM valide
2. ✅ Test GET /tokens pour lister les tokens
3. ✅ Test DELETE /tokens/:id pour supprimer un token
4. ✅ Test GET /notifications avec pagination
5. ✅ Test POST /notifications pour créer une notification
6. ✅ Test PATCH /notifications/:id/read
7. ✅ Test PATCH /notifications/read-all
8. ✅ Test DELETE /notifications/:id
9. ✅ Test des permissions (accès interdit aux ressources d'autres utilisateurs)
10. ✅ Test de la validation Zod

---

## 🔐 Sécurité

### 1. Authentication
- Tous les endpoints nécessitent un **JWT valide**
- Utiliser le middleware `authenticate` existant

### 2. Autorisation
- Les utilisateurs ne peuvent accéder **qu'à leurs propres** ressources
- Vérifier avec `validateNotificationOwnership` ou `notificationPermission`

### 3. Validation
- Utiliser **Zod** pour valider tous les inputs
- Limiter la taille des champs `title` (100 chars) et `body` (500 chars)

### 4. Rate Limiting
- Appliquer le middleware de rate limiting existant
- Limiter à **10 requêtes/minute** pour les endpoints sensibles

### 5. Logging
- Ne **JAMAIS** logger les jetons de notification (même chiffrés)
- Logger uniquement les métadonnées (userId, platform, etc.)

---

## 📌 Dépendances nécessaires

- ✅ `express` (déjà présent)
- ✅ `zod` (déjà présent)
- ✅ `prisma` (déjà présent)

---

## 🔗 Liens vers les autres documents

- [Notifications - Database Schema](./notifications_database.md)
- [Notifications - WebSocket Integration](./notifications_websocket.md)
- [Notifications - FCM Service](./notifications_fcm.md)
- [Notifications - APNS Service](./notifications_apns.md)

---

## ✅ Checklist d'implémentation

- [ ] Créer le fichier `src/routes/notifications.ts`
- [ ] Créer le middleware `src/middleware/notification.ts`
- [ ] Implémenter tous les endpoints décrits
- [ ] Ajouter les schémas Zod dans `src/schemas/notifications.ts`
- [ ] Intégrer les routes dans `src/index.ts`
- [ ] Configurer le rate limiting
- [ ] Tester chaque endpoint
- [ ] Vérifier la sécurité (authentication, autorisation, validation)

---

> **⚠️ IMPORTANT** : Cette API doit être implémentée **après** le schéma de base de données et **avant** l'intégration WebSocket et les services FCM/APNS.

---

*Document généré pour le projet Synco - 27 Juin 2026*
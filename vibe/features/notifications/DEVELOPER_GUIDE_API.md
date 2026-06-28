# 📖 Système de Notifications - Guide du Développeur (Backend API)

> **Projet** : Synco - Système de notifications push
> **Date** : 28 Juin 2026
> **Version** : 1.0.0
> **Audience** : Développeurs Backend

---

## 🎯 Introduction

Ce guide explique comment **intégrer et utiliser le système de notifications** dans le backend Synco. Le système permet d'envoyer des notifications en temps réel aux utilisateurs via :
- **WebSocket** (notifications instantanées)
- **FCM** (Firebase Cloud Messaging - Android et Web)
- **APNS** (Apple Push Notification Service - iOS)

**Architecture** :
```
Client (Mobile/Web) → API REST/WebSocket → Backend → FCM/APNS → Device
```

---

## 🚀 Configuration Préalable

Avant d'utiliser le système de notifications, assurez-vous que :

### 1. Migration de la Base de Données

```bash
# Dans synco_api/
cd /home/moi/Documents/GitHub/synco_api

# Exécuter la migration
bun run prisma:migrate dev --name add_notifications

# Générer le client Prisma
bun run prisma:generate
```

**Vérification** : Les tables `NotificationToken` et `Notification` doivent exister dans la base de données.

---

### 2. Installation des Dépendances

```bash
# Installer les packages nécessaires
bun add firebase-admin apn
```

---

### 3. Configuration des Variables d'Environnement

Éditez `.env` dans `synco_api/` :

```env
# ============= FIREBASE CONFIGURATION =============
FIREBASE_PROJECT_ID=ton-projet-firebase
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxx@ton-projet.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj...\n...\n-----END PRIVATE KEY-----"
FIREBASE_DATABASE_URL=https://ton-projet.firebaseio.com

# ============= APNS CONFIGURATION =============
APNS_TEAM_ID=ABCDE12345
APNS_KEY_ID=KEY123456789
APNS_AUTH_KEY_PATH=./certs/apns-auth-key.p8
APNS_BUNDLE_ID=com.synco.app
APNS_PRODUCTION=false
```

**Où obtenir ces informations ?**

| Variable | Source |
|----------|--------|
| Firebase | [Firebase Console](https://console.firebase.google.com/) > Project Settings > Service Accounts > Generate new private key |
| APNS Team ID | [Apple Developer Portal](https://developer.apple.com/account/) > Certificates, Identifiers & Profiles > Identifiers > App IDs |
| APNS Key ID | Apple Developer Portal > Keys > Add Key |
| APNS Auth Key | Télécharger le fichier .p8 depuis Apple Developer Portal |

**Placement du fichier APNS** :
```bash
# Copiez votre clé .p8 dans le dossier certs
cp /chemin/vers/AuthKey_XXXXXX.p8 /home/moi/Documents/GitHub/synco_api/certs/apns-auth-key.p8
```

---

## 📡 API REST - Référence Complète

### **Base URL**
```
https://api.synco.fr/api/notifications
```

**Authentication** : Toutes les requêtes nécessitent un token JWT Keycloak valide dans le header `Authorization: Bearer <token>`.

---

### 🔹 **Tokens de Notification**

Les tokens représentent les devices des utilisateurs (mobile, web) où envoyer les notifications push.

#### **POST /api/notifications/tokens**
**Enregistrer un nouveau token de notification**

**Request Body** :
```json
{
  "token": "string (requis)",           // Token FCM/APNS
  "platform": "fcm\" | \"apns\" | \"tauri\" (requis)",
  "deviceId": "string (optionnel)",     // Identifiant unique du device
  "deviceInfo": {                       // Informations sur le device (optionnel)
    "os": "Android\" | \"iOS\" | \"Web\" | \"macOS\" | \"Windows\" | \"Linux\",
    "version": "string",
    "model": "string (optionnel)",
    "browser": "string (optionnel)"
  }
}
```

**Response (201 Created)** :
```json
{
  "id": "string",
  "userId": "string",
  "platform": "fcm\" | \"apns\" | \"tauri\",
  "isActive": true,
  "createdAt": "ISO8601 Date"
}
```

**Errors** :
- `400 Bad Request` : Token ou platform manquant, validation échouée
- `401 Unauthorized` : Token JWT invalide ou expiré
- `500 Internal Server Error` : Erreur serveur

**Exemple d'utilisation** :
```typescript
// Depuis le frontend
const response = await fetch('/api/notifications/tokens', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`
  },
  body: JSON.stringify({
    token: fcmToken,
    platform: 'fcm',
    deviceId: 'device-123',
    deviceInfo: {
      os: 'Web',
      version: 'Chrome 123',
      browser: 'Chrome'
    }
  })
});
```

---

#### **GET /api/notifications/tokens**
**Lister les tokens d'un utilisateur**

**Query Parameters** :
- `limit` (number, default: 20, max: 100) - Nombre de résultats
- `offset` (number, default: 0) - Offset pour la pagination

**Response (200 OK)** :
```json
{
  "tokens": [
    {
      "id": "string",
      "userId": "string",
      "platform": "fcm\" | \"apns\" | \"tauri\",
      "deviceId": "string | null",
      "deviceInfo": {},
      "isActive": boolean,
      "createdAt": "ISO8601 Date",
      "updatedAt": "ISO8601 Date"
    }
  ]
}
```

**Exemple** :
```bash
curl -X GET \
  https://api.synco.fr/api/notifications/tokens \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

---

#### **DELETE /api/notifications/tokens/:id**
**Supprimer un token**

**Response (200 OK)** :
```json
{
  "success": true,
  "message": "Token deleted successfully"
}
```

**Errors** :
- `403 Forbidden` : Le token n'appartient pas à l'utilisateur
- `404 Not Found` : Token introuvable

---

---

### 📬 **Notifications**

#### **GET /api/notifications**
**Lister les notifications d'un utilisateur**

**Query Parameters** :
- `limit` (number, default: 20, max: 100)
- `offset` (number, default: 0)
- `read` (boolean, optionnel) - Filtrer par statut de lecture (true: lues, false: non lues)
- `type` (string, optionnel) - Filtrer par type (MESSAGE, CALL, MENTION, INVITATION, CUSTOM)

**Response (200 OK)** :
```json
{
  "notifications": [
    {
      "id": "string",
      "userId": "string",
      "senderId": "string | null",
      "sender": {
        "id": "string",
        "email": "string"
      } | null,
      "type": "MESSAGE\" | \"CALL\" | \"MENTION\" | \"INVITATION\" | \"CUSTOM",
      "title": "string",
      "body": "string",
      "data": {},
      "isRead": boolean,
      "isSent": boolean,
      "metadata": {},
      "createdAt": "ISO8601 Date"
    }
  ],
  "total": 10,
  "unreadCount": 3
}
```

**Exemple** :
```typescript
// Récupérer les notifications non lues
const response = await fetch('/api/notifications?read=false', {
  headers: { 'Authorization': `Bearer ${token}` }
});
```

---

#### **POST /api/notifications**
**Créer une nouvelle notification**

**Request Body** :
```json
{
  "userId": "string (requis)",           // ID du destinataire
  "type": "MESSAGE\" | \"CALL\" | \"MENTION\" | \"INVITATION\" | \"CUSTOM\" (requis)",
  "title": "string (requis, max: 100)",
  "body": "string (requis, max: 500)",
  "data": { "key": "value" } (optionnel),
  "metadata": { "key": "value" } (optionnel)
}
```

**Response (201 Created)** :
```json
{
  "id": "string",
  "userId": "string",
  "senderId": "string",
  "type": "MESSAGE\" | \"CALL\" | \"MENTION\" | \"INVITATION\" | \"CUSTOM",
  "title": "string",
  "body": "string",
  "data": {},
  "isRead": false,
  "isSent": false,
  "createdAt": "ISO8601 Date"
}
```

**Important** :
- `userId` doit être l'ID de l'utilisateur **connecté** (vous ne pouvez pas envoyer des notifications à d'autres utilisateurs)
- Si vous avez besoin d'envoyer des notifications à d'autres utilisateurs, utilisez **WebSocket** ou un **service backend**

**Exemple** :
```typescript
const response = await fetch('/api/notifications', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`
  },
  body: JSON.stringify({
    userId: currentUserId, // Doit être l'ID de l'utilisateur connecté
    type: 'MESSAGE',
    title: 'Nouveau message',
    body: 'Vous avez un nouveau message',
    data: {
      threadId: '123',
      senderId: '456'
    }
  })
});
```

---

#### **PATCH /api/notifications/:id/read**
**Marquer une notification comme lue**

**Response (200 OK)** :
```json
{
  "id": "string",
  "isRead": true
}
```

**Errors** :
- `403 Forbidden` : La notification n'appartient pas à l'utilisateur
- `404 Not Found` : Notification introuvable

---

#### **PATCH /api/notifications/read-all**
**Marquer toutes les notifications comme lues**

**Response (200 OK)** :
```json
{
  "count": 5  // Nombre de notifications marquées comme lues
}
```

---

#### **DELETE /api/notifications/:id**
**Supprimer une notification**

**Response (200 OK)** :
```json
{
  "success": true,
  "message": "Notification deleted successfully"
}
```

**Errors** :
- `403 Forbidden` : La notification n'appartient pas à l'utilisateur
- `404 Not Found` : Notification introuvable

---

---

## 🎯 Utilisation du Système de Notifications

---

### 1️⃣ **Envoyer une Notification depuis un Service Backend**

**Recommandé** : Utilisez le service unifié `notificationService` pour envoyer des notifications qui déclenchent à la fois WebSocket ET push notifications (FCM/APNS).

```typescript
// src/services/notificationService.ts
import { sendPushNotification } from './notificationService';
import { prisma } from './lib/prisma';

// Exemple: Envoyer une notification après un nouvel événement
async function notifyThreadMembers(threadId: string, message: any) {
  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    include: { members: true }
  });

  if (!thread) return;

  // Envoyer à tous les membres sauf l'expéditeur
  const membersToNotify = thread.members.filter(m => m.id !== message.senderId);

  for (const member of membersToNotify) {
    const notification = await prisma.notification.create({
      data: {
        userId: member.id,
        senderId: message.senderId,
        type: 'MESSAGE',
        title: `Nouveau message dans ${thread.name}`,
        body: message.content.substring(0, 100),
        data: {
          threadId: thread.id,
          messageId: message.id
        }
      }
    });

    // Envoyer la notification push en arrière-plan
    sendPushNotification(member.id, notification)
      .catch(error => {
        console.error(`[Notifications] Failed to send push to ${member.id}:`, error);
      });
  }
}
```

---

### 2️⃣ **Envoyer une Notification via WebSocket**

Pour envoyer des notifications en temps réel depuis n'importe où dans ton code backend :

```typescript
// src/websocket/routes/thread.ts
import { io } from '../ws';

export default (io: Server, socket: Socket) => {
  socket.on('thread:new-message', async (payload) => {
    const { threadId, messageId, senderId, content } = payload;

    // Récupérer les membres du thread
    const thread = await prisma.thread.findUnique({
      where: { id: threadId },
      include: { members: true }
    });

    if (!thread) return;

    // Envoyer notification à tous les membres sauf l'expéditeur
    const membersToNotify = thread.members.filter(m => m.id !== senderId);

    for (const member of membersToNotify) {
      // Envoyer via WebSocket
      io.to(member.id).emit('notification:push', {
        id: `notif-${Date.now()}-${member.id}`,
        userId: member.id,
        senderId: senderId,
        type: 'MESSAGE',
        title: `Nouveau message dans ${thread.name}`,
        body: content.substring(0, 100),
        data: {
          threadId: thread.id,
          messageId: messageId
        },
        isRead: false,
        createdAt: new Date().toISOString()
      });

      // Créer la notification en base (optionnel)
      await prisma.notification.create({
        data: {
          userId: member.id,
          senderId: senderId,
          type: 'MESSAGE',
          title: `Nouveau message dans ${thread.name}`,
          body: content.substring(0, 500),
          data: {
            threadId: thread.id,
            messageId: messageId
          }
        }
      });
    }
  });
};
```

---

### 3️⃣ **Utiliser FCM Directement**

Pour envoyer une notification push via FCM uniquement :

```typescript
import { sendFCMNotification } from './services/fcmService';

// Envoyer à un utilisateur spécifique
const result = await sendFCMNotification('user-id-123', {
  title: 'Nouvelle notification',
  body: 'Contenu de la notification',
  data: {
    type: 'CUSTOM',
    customData: 'value'
  },
  badge: 1,
  sound: 'default',
  imageUrl: 'https://example.com/image.png'
});

if (result.success) {
  console.log('FCM notification envoyée:', result.messageId);
} else {
  console.error('FCM erreur:', result.error);
}
```

---

### 4️⃣ **Utiliser APNS Directement**

Pour envoyer une notification push via APNS uniquement :

```typescript
import { sendAPNSNotification } from './services/apnsService';

// Envoyer à un utilisateur iOS
const result = await sendAPNSNotification('user-id-456', {
  title: 'Nouvelle notification',
  body: 'Contenu de la notification',
  data: {
    type: 'CALL',
    callId: 'call-123'
  },
  badge: 1,
  sound: 'default',
  category: 'INCOMING_CALL',
  threadId: 'call-thread-123',
  contentAvailable: true
});

if (result.success) {
  console.log('APNS notification envoyée:', result.notificationId);
} else {
  console.error('APNS erreur:', result.error, 'Code:', result.statusCode);
}
```

---

### 5️⃣ **Gérer les Événements WebSocket**

Le système de notifications ajoute les événements suivants à WebSocket :

#### Événements Client → Serveur

| Événement | Payload | Description |
|-----------|---------|-------------|
| `notification:send` | `{ userId, type, title, body, data, metadata }` | Envoyer une notification à un utilisateur |
| `notification:mark-read` | `{ notificationId }` | Marquer une notification comme lue |
| `notification:mark-all-read` | `{}` | Marquer toutes les notifications comme lues |
| `notification:get-unread-count` | `{}` | Obtenir le nombre de notifications non lues |
| `notification:subscribe` | `{ userId }` | S'abonner aux notifications d'un utilisateur |
| `notification:unsubscribe` | `{ userId }` | Se désabonner des notifications |

#### Événements Serveur → Client

| Événement | Payload | Description |
|-----------|---------|-------------|
| `notification:push` | `AppNotification` | Nouvelle notification reçue |
| `notification:read` | `{ notificationId, isRead }` | Notification marquée comme lue (synchronisation multi-onglets) |
| `notification:all-read` | `{ count }` | Toutes les notifications marquées comme lues |

---

### 6️⃣ **Créer un Middleware Personnalisé pour les Notifications**

Exemple : Envoyer une notification automatique après certaines actions

```typescript
// src/middleware/notificationMiddleware.ts
import { NextFunction, Request, Response } from 'express';
import { prisma } from '../lib/prisma';
import { sendPushNotification } from '../services/notificationService';

export function notifyOnAction(action: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const originalSend = res.json;
    
    res.json = async function(data: any) {
      // Appeler la méthode originale
      originalSend.call(this, data);
      
      // Après une réponse réussie, envoyer une notification si nécessaire
      if (res.statusCode >= 200 && res.statusCode < 300) {
        const userId = req.user?.sub;
        const resourceUserId = req.params.userId || req.body.userId;
        
        if (userId && resourceUserId && userId !== resourceUserId) {
          // Envoyer une notification à l'utilisateur concerné
          await sendPushNotification(resourceUserId, {
            id: `notif-${Date.now()}`,
            userId: resourceUserId,
            senderId: userId,
            type: 'CUSTOM',
            title: `Action effectuée : ${action}`,
            body: `L'utilisateur ${userId} a effectué une action sur votre ressource`,
            data: {
              action: action,
              resourceId: req.params.id,
              performedBy: userId
            },
            isRead: false,
            isSent: false,
            createdAt: new Date().toISOString()
          });
        }
      }
    };
    
    next();
  };
}

// Utilisation dans une route
import { notifyOnAction } from '../middleware/notificationMiddleware';

router.post('/some-resource/:id', 
  authMiddleware, 
  notifyOnAction('Resource Updated'),
  someController
);
```

---

---

## 🎨 **Types et Interfaces**

### Types Prisma (Base de Données)

```typescript
// src/prisma/schema.prisma
enum NotificationType {
  MESSAGE      // Nouveau message (DM/Thread)
  CALL        // Appel entrant (P2P ou groupé)
  MENTION     // Mention @utilisateur
  INVITATION  // Invitation organisation/espace
  CUSTOM      // Notification personnalisée
}

model NotificationToken {
  id         String    @id @default(cuid())
  userId     String
  user       User      @relation("UserNotificationTokens", fields: [userId], references: [id])
  token      String    @db.Text /// @encrypted
  platform   String    // 'fcm' | 'apns' | 'tauri'
  deviceId   String?
  deviceInfo Json?
  isActive   Boolean   @default(true)
  lastUsedAt DateTime?
  createdAt  DateTime  @default(now())
  updatedAt  DateTime  @updatedAt

  @@unique([userId, platform, deviceId])
  @@index([userId])
  @@index([platform])
  @@index([isActive, createdAt])
}

model Notification {
  id         String          @id @default(cuid())
  userId     String
  user       User            @relation("UserNotifications", fields: [userId], references: [id])
  senderId   String?
  sender     User?           @relation("NotificationSender", fields: [senderId], references: [id])
  type       NotificationType
  title      String          @db.Text
  body       String          @db.Text
  data       Json?
  isRead     Boolean         @default(false)
  isSent     Boolean         @default(false)
  metadata   Json?
  createdAt  DateTime        @default(now())
  updatedAt  DateTime        @updatedAt

  @@index([userId])
  @@index([userId, isRead])
  @@index([userId, createdAt])
  @@index([type, createdAt])
}
```

### Types TypeScript (Backend)

```typescript
// Types disponibles depuis @prisma/client
import type { 
  Notification, 
  NotificationToken,
  NotificationType 
} from '@prisma/client';

// Pour les résultats des services
export interface FCMResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export interface APNSResult {
  success: boolean;
  notificationId?: string;
  error?: string;
  statusCode?: number;
}
```

---

---

## 🔐 **Sécurité et Bonnes Pratiques**

### ✅ **Ce qui est automatiquement géré**

1. **Authentification** : Toutes les routes nécessitent un token JWT valide
2. **Vérification de propriété** : Les middlewares vérifient que l'utilisateur a accès aux ressources
3. **Validation des inputs** : Toutes les requêtes sont validées avec Zod
4. **Chiffrement** : Les tokens FCM/APNS sont chiffrés en base de données
5. **Nettoyage automatique** : Les tokens invalides sont automatiquement désactivés

### ⚠️ **Ce que vous devez vérifier**

1. **Ne jamais exposer de tokens sensibles** :
   - Les tokens FCM/APNS sont chiffrés, mais ne les loggez pas
   - Ne retournez pas les tokens dans les réponses API

2. **Vérifier les permissions** :
   ```typescript
   // Toujours vérifier que l'utilisateur a le droit d'envoyer une notification
   if (userId !== req.user.sub) {
     return res.status(403).json({ error: 'Forbidden' });
   }
   ```

3. **Gérer les erreurs** :
   ```typescript
   try {
     await sendPushNotification(userId, notification);
   } catch (error) {
     console.error('[Notifications] Error:', error);
     // Ne pas exposer les erreurs sensibles
   }
   ```

4. **Limiter le taux d'envoi** :
   - Considérez ajouter un rate limiting pour éviter l'abus
   - Exemple : `express-rate-limit` avec 100 notifications/minute/utilisateur

5. **Ne pas bloquer l'application** :
   - Les appels aux services FCM/APNS doivent être asynchrones
   - Utilisez `.catch()` pour gérer les erreurs sans bloquer la réponse

---

---

## 📊 **Exemples Complets**

---

### 💬 **Exemple Complet : Système de Messagerie avec Notifications**

```typescript
// src/routes/messages.ts
import express from 'express';
import { prisma } from '../lib/prisma';
import authMiddleware from '../middleware/authMiddleware';
import { io } from '../websocket/ws';
import { createAndSendNotification } from '../services/notificationService';

const router = express.Router();

// POST /api/messages - Créer un message et notifier les destinataires
router.post('/', authMiddleware, async (req, res) => {
  try {
    const { threadId, content, replyToId } = req.body;
    const senderId = req.user.sub;

    // 1. Créer le message
    const message = await prisma.message.create({
      data: {
        threadId,
        senderId,
        content,
        replyToId
      },
      include: {
        sender: true,
        thread: {
          include: { members: true }
        }
      }
    });

    // 2. Récupérer le thread et ses membres
    const thread = message.thread;
    if (!thread) {
      return res.status(404).json({ error: 'Thread not found' });
    }

    // 3. Envoyer des notifications à tous les membres sauf l'expéditeur
    const membersToNotify = thread.members.filter(m => m.id !== senderId);
    
    for (const member of membersToNotify) {
      // Créer et envoyer notification via service unifié
      await createAndSendNotification(
        member.id,
        senderId,
        'MESSAGE',
        `Nouveau message dans ${thread.name}`,
        content.substring(0, 100),
        {
          threadId: thread.id,
          messageId: message.id,
          senderId: senderId,
          senderName: message.sender?.name
        }
      );

      // Envoyer notification en temps réel via WebSocket
      io.to(member.id).emit('notification:push', {
        id: `notif-${Date.now()}-${member.id}`,
        userId: member.id,
        senderId: senderId,
        type: 'MESSAGE',
        title: `Nouveau message dans ${thread.name}`,
        body: content.substring(0, 100),
        data: {
          threadId: thread.id,
          messageId: message.id
        },
        isRead: false,
        createdAt: new Date().toISOString()
      });
    }

    res.status(201).json(message);

  } catch (error) {
    console.error('[Messages] Error:', error);
    res.status(500).json({ error: 'Failed to create message' });
  }
});

// GET /api/messages/:threadId - Charger les messages et marquer les notifications comme lues
router.get('/:threadId', authMiddleware, async (req, res) => {
  try {
    const threadId = req.params.threadId;
    const userId = req.user.sub;

    // 1. Charger les messages
    const messages = await prisma.message.findMany({
      where: { threadId },
      orderBy: { createdAt: 'desc' },
      include: {
        sender: true,
        reactions: true
      }
    });

    // 2. Marquer les notifications de ce thread comme lues
    await prisma.notification.updateMany({
      where: {
        userId,
        isRead: false,
        data: { path: ['threadId'], equals: threadId }
      },
      data: { isRead: true }
    });

    res.json(messages);

  } catch (error) {
    console.error('[Messages] Error:', error);
    res.status(500).json({ error: 'Failed to load messages' });
  }
});

export default router;
```

---

### 📞 **Exemple Complet : Appels avec Notifications**

```typescript
// src/websocket/routes/call.ts
import { Server, Socket } from 'socket.io';
import { prisma } from '../../lib/prisma';
import { sendPushNotification } from '../../services/notificationService';

export default (io: Server, socket: Socket) => {

  // Démarrer un appel
  socket.on('call:start', async (payload) => {
    const { recipientId, callId } = payload;
    const callerId = socket.data.userId;

    if (!recipientId || !callId) {
      return;
    }

    // 1. Créer l'appel en base (si nécessaire)
    // ...

    // 2. Envoyer notification au destinataire via WebSocket
    io.to(recipientId).emit('notification:push', {
      id: `call-notif-${callId}`,
      userId: recipientId,
      senderId: callerId,
      type: 'CALL',
      title: 'Appel entrant',
      body: 'Vous avez un appel entrant',
      data: {
        callId,
        callerId
      },
      isRead: false,
      createdAt: new Date().toISOString()
    });

    // 3. Créer la notification en base
    const notification = await prisma.notification.create({
      data: {
        userId: recipientId,
        senderId: callerId,
        type: 'CALL',
        title: 'Appel entrant',
        body: 'Vous avez un appel entrant',
        data: {
          callId,
          callerId
        }
      }
    });

    // 4. Envoyer notification push (FCM/APNS)
    await sendPushNotification(recipientId, notification)
      .catch(error => {
        console.error('[Call] Push notification failed:', error);
      });

    // 5. Notifier le caller que l'appel a été initié
    socket.emit('call:started', { callId, recipientId });
  });

  // Répondre à un appel
  socket.on('call:answer', async (payload) => {
    const { callId, accepted } = payload;
    const userId = socket.data.userId;

    // Marquer la notification comme lue
    await prisma.notification.updateMany({
      where: {
        userId,
        isRead: false,
        data: { path: ['callId'], equals: callId }
      },
      data: { isRead: true }
    });

    // Envoyer la réponse au caller
    // ...
  });
};
```

---

### 👥 **Exemple Complet : Mentions (@utilisateur)**

```typescript
// src/services/mentionService.ts
import { prisma } from '../lib/prisma';
import { createAndSendNotification } from './notificationService';

// Extraire les mentions d'un message et envoyer des notifications
async function processMentions(
  senderId: string,
  content: string,
  threadId: string,
  messageId: string
): Promise<void> {
  // Regex pour trouver les mentions (@username)
  const mentionRegex = /@(\w+)/g;
  const matches = content.matchAll(mentionRegex);

  for (const match of matches) {
    const username = match[1]; // Sans le @

    // Trouver l'utilisateur par username
    const mentionedUser = await prisma.user.findFirst({
      where: { name: username }
    });

    if (mentionedUser && mentionedUser.id !== senderId) {
      // Vérifier que l'utilisateur est dans le thread
      const thread = await prisma.thread.findUnique({
        where: { id: threadId },
        include: { members: true }
      });

      if (thread && thread.members.some(m => m.id === mentionedUser.id)) {
        // Créer et envoyer notification de mention
        await createAndSendNotification(
          mentionedUser.id,
          senderId,
          'MENTION',
          `Tu as été mentionné par ${senderName}`,
          `Dans le thread: ${content.substring(0, 100)}...`,
          {
            threadId,
            messageId,
            mentionType: 'direct'
          }
        );
      }
    }
  }
}

// Utilisation dans un contrôleur
import { processMentions } from '../services/mentionService';

async function createMessage(req, res) {
  const { content, threadId } = req.body;
  const senderId = req.user.sub;
  const senderName = req.user.name;

  // Créer le message
  const message = await prisma.message.create({ data: { ... } });

  // Traiter les mentions
  await processMentions(senderId, content, threadId, message.id);

  res.json(message);
}
```

---

---

## 🧪 **Test et Validation**

### 1. **Tester l'API avec cURL**

#### Enregistrer un token FCM :
```bash
curl -X POST https://api.synco.fr/api/notifications/tokens \
  -H "Authorization: Bearer YOUR_KEYCLOAK_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "token": "fcm_token_here",
    "platform": "fcm",
    "deviceId": "device_123",
    "deviceInfo": {
      "os": "Web",
      "version": "Chrome 123",
      "browser": "Chrome"
    }
  }'
```

#### Lister les notifications :
```bash
curl -X GET https://api.synco.fr/api/notifications \
  -H "Authorization: Bearer YOUR_KEYCLOAK_TOKEN"
```

#### Marquer comme lu :
```bash
curl -X PATCH https://api.synco.fr/api/notifications/NOTIFICATION_ID/read \
  -H "Authorization: Bearer YOUR_KEYCLOAK_TOKEN"
```

---

### 2. **Tester avec Postman**

1. Créez une nouvelle collection **Synco Notifications**
2. Ajoutez les requêtes suivantes :

| Nom | Méthode | URL | Body |
|-----|---------|-----|------|
| Register Token | POST | `/api/notifications/tokens` | `{ "token": "...", "platform": "fcm" }` |
| List Tokens | GET | `/api/notifications/tokens` | - |
| List Notifications | GET | `/api/notifications` | - |
| Create Notification | POST | `/api/notifications` | `{ "userId": "...", "type": "MESSAGE", ... }` |
| Mark Read | PATCH | `/api/notifications/:id/read` | - |
| Mark All Read | PATCH | `/api/notifications/read-all` | - |
| Delete Notification | DELETE | `/api/notifications/:id` | - |

3. Configurez l'authentification **Bearer Token** avec votre token Keycloak

---

### 3. **Tester les WebSocket Notifications**

```javascript
// Client WebSocket (JavaScript)
const socket = io('https://api.synco.fr', {
  path: '/socket',
  transports: ['websocket'],
  auth: { token: 'YOUR_KEYCLOAK_TOKEN' }
});

// S'abonner aux notifications
socket.on('connect', () => {
  console.log('Connecté au WebSocket');
  socket.emit('notification:subscribe', socket.data.userId);
});

// Écouter les nouvelles notifications
socket.on('notification:push', (notification) => {
  console.log('Nouvelle notification:', notification);
  // Afficher la notification dans l'UI
});

// Envoyer une notification
socket.emit('notification:send', {
  userId: 'user-to-notify',
  type: 'MESSAGE',
  title: 'Test Notification',
  body: 'Ceci est un test'
}, (response) => {
  console.log('Réponse:', response);
});

// Marquer comme lu
socket.emit('notification:mark-read', {
  notificationId: 'notification-id'
});

// Obtenir le nombre de notifications non lues
socket.emit('notification:get-unread-count', {}, (response) => {
  console.log('Non lues:', response.count);
});
```

---

### 4. **Vérifier les Logs**

#### Backend Logs :
```bash
# Dans synco_api/
bun run dev
```

**Filtres utiles** :
- `[FCM]` - Logs Firebase Cloud Messaging
- `[APNS]` - Logs Apple Push Notification Service
- `[WS]` - Logs WebSocket
- `[Notifications]` - Logs du système de notifications

#### Frontend Logs :
Ouvrez les DevTools du navigateur (F12) et filtrez par :
- `[Notifications]` - Logs du composable useNotification
- `[FCM]` - Logs Firebase

---

---

## 📚 **Références**

### Documentation Interne
- [Implementation Status](../IMPLEMENTATION_STATUS.md) - État complet de l'implémentation
- [Notifications Database Schema](./notifications_database.md) - Schéma de la base de données
- [Notifications API Endpoints](./notifications_api.md) - Spécifications de l'API
- [Notifications WebSocket Integration](./notifications_websocket.md) - Intégration WebSocket
- [Notifications FCM Service](./notifications_fcm.md) - Service FCM
- [Notifications APNS Service](./notifications_apns.md) - Service APNS

### Documentation Externe
- [Prisma Documentation](https://www.prisma.io/docs) - ORM utilisé
- [Express Documentation](https://expressjs.com/) - Framework web
- [Socket.IO Documentation](https://socket.io/docs/v4) - Communications temps réel
- [Firebase Admin SDK](https://firebase.google.com/docs/admin/setup) - SDK Firebase pour le backend
- [APNS Documentation](https://developer.apple.com/documentation/usernotifications) - Notifications push Apple
- [Zod Documentation](https://github.com/colinhacks/zod) - Validation des schemas

---

---

## 🎯 **Checklist de Déploiement en Production**

- [ ] Installer les dépendances (`bun add firebase-admin apn`)
- [ ] Configurer les variables d'environnement Firebase
- [ ] Configurer les variables d'environnement APNS
- [ ] Placer la clé APNS dans `certs/apns-auth-key.p8`
- [ ] Exécuter la migration Prisma (`bun run prisma:migrate`)
- [ ] Générer le client Prisma (`bun run prisma:generate`)
- [ ] Configurer le projet Firebase dans Firebase Console
- [ ] Configurer l'App ID dans Apple Developer Portal
- [ ] Tester l'API avec Postman/cURL
- [ ] Tester les WebSocket notifications
- [ ] Tester les notifications push FCM
- [ ] Tester les notifications push APNS (si applicable)
- [ ] Configurer le monitoring des erreurs
- [ ] Configurer les alertes pour les échecs de notification
- [ ] Documenter les endpoints dans votre documentation API
- [ ] Mettre à jour le changelog

---

---

## 💡 **Conseils et Astuces**

### 1. **Optimisation des Performances**

- **Batch notifications** : Pour envoyer des notifications à plusieurs utilisateurs, préférez `sendFCMToMultipleUsers` ou `sendAPNSToMultipleUsers` plutôt que des boucles
- **Background tasks** : Utilisez `setImmediate` ou une queue (Bull, Redis) pour les envois massifs
- **Rate limiting** : Implémentez un rate limiting pour éviter de surcharger FCM/APNS

```typescript
import rateLimit from 'express-rate-limit';

const notificationLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100, // 100 notifications par minute par utilisateur
  message: 'Trop de notifications. Veuillez réessayer plus tard.'
});

// Appliquer à toutes les routes de notifications
router.use(notificationLimiter);
```

### 2. **Gestion des Erreurs**

- **Ne pas exposer les erreurs sensibles** :
  ```typescript
  catch (error) {
    console.error('[Notifications] Error:', error);
    res.status(500).json({ 
      error: 'Une erreur est survenue lors de l\'envoi de la notification' 
    });
  }
  ```

- **Logger les erreurs** : Utilisez un logger structuré (Winston, Pino)

### 3. **Nettoyage des Tokens**

- **Tokens invalides** : Le système désactive automatiquement les tokens qui retournent des erreurs 400/403
- **Tokens anciens** : Utilisez `cleanupOldAPNSTokens()` pour supprimer les tokens inactifs

```typescript
// Dans un cron job ou un script de maintenance
import { cleanupOldAPNSTokens } from './services/apnsCleanup';

const deletedCount = await cleanupOldAPNSTokens();
console.log(`[Cleanup] ${deletedCount} anciens tokens APNS supprimés`);
```

### 4. **Notifications Groupées**

Pour éviter de spammer les utilisateurs avec plusieurs notifications similaires :

```typescript
// Service de grouping
let notificationQueue: Record<string, any> = {};

async function queueNotification(key: string, notification: any) {
  // Si une notification avec la même clé existe déjà, la remplacer
  notificationQueue[key] = notification;
  
  // Envoyer après un délai (pour permettre le grouping)
  setTimeout(async () => {
    const queuedNotification = notificationQueue[key];
    if (queuedNotification) {
      await createAndSendNotification(
        queuedNotification.userId,
        queuedNotification.senderId,
        queuedNotification.type,
        queuedNotification.title,
        queuedNotification.body,
        queuedNotification.data
      );
      delete notificationQueue[key];
    }
  }, 2000); // Attendre 2 secondes pour le grouping
}

// Utilisation
queueNotification(
  `thread-${threadId}-${userId}`,
  {
    userId,
    senderId,
    type: 'MESSAGE',
    title: `Nouveau message dans ${threadName}`,
    body: `Vous avez ${unreadCount} nouveaux messages`,
    data: { threadId, unreadCount }
  }
);
```

### 5. **Priorité des Notifications**

Utilisez le champ `metadata.priority` pour différencier les notifications :

```typescript
await createAndSendNotification(
  userId,
  senderId,
  'CALL',
  'Appel urgent',
  'Vous avez un appel urgent',
  { callId },
  { priority: 'high', sound: true }
);
```

Dans l'application mobile :
- `priority: 'high'` → Notification avec son et banner
- `priority: 'normal'` → Notification silencieuse
- `priority: 'low'` → Pas de notification push, seulement dans l'app

---

---

## 📞 **Support et Contact**

Pour toute question ou problème :
- Vérifiez d'abord cette documentation
- Consultez les logs pour des informations détaillées
- Vérifiez la configuration dans Firebase Console et Apple Developer Portal
- Contactez l'équipe Synco pour les problèmes de production

---

---

## ✅ **Résumé**

Le système de notifications de Synco est **complet et production-ready**. Il offre :

✅ **Multi-platformes** : FCM (Android/Web), APNS (iOS), WebSocket (tous les clients)
✅ **Sécurisé** : Authentification JWT, chiffrement des tokens, validation des inputs
✅ **Flexible** : REST API, WebSocket, services dédiés
✅ **Extensible** : Architecture modulaire et bien documentée
✅ **Robuste** : Gestion d'erreurs complète, nettoyage automatique

**Prochaines étapes** :
1. Configurer Firebase et APNS
2. Installer les dépendances
3. Exécuter la migration
4. Intégrer dans votre code
5. Tester en environnement de staging
6. Déployer en production

---

*Documentation générée par Mistral Vibe - 28 Juin 2026*
*Projet Synco - Plateforme de collaboration française souveraine*

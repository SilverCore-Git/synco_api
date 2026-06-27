# 📊 Notifications - Database Schema

> **Projet** : Synco - Système de notifications push
> **Date** : 27 Juin 2026
> **Priorité** : ⭐⭐⭐⭐⭐ (Critique)
> **Statut** : À implémenter

---

## 🎯 Contexte

Ce document décrit le **schéma de base de données** nécessaire pour implémenter le système de notifications push dans Synco. 

Le système doit supporter :
- Notifications **FCM** (Firebase Cloud Messaging) pour Android et Web
- Notifications **APNS** (Apple Push Notification Service) pour iOS
- Notifications **Tauri** pour desktop
- Stockage **chiffré** des jetons de notification (conformément à l'architecture E2EE de Synco)
- Historique des notifications pour chaque utilisateur

---

## 🗃️ Tables à créer

### 1. `NotificationToken` - Jetons de notification

Stocke les jetons FCM/APNS/Tauri de chaque utilisateur, **chiffrés** avec `prisma-field-encryption`.

```prisma
// src/prisma/schema.prisma
model NotificationToken {
  id        String    @id @default(cuid())
  userId    String    // Lien vers User (1-to-many)
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  token     String    @encrypted // Jetons FCM/APNS/Tauri CHIFFRÉS
  platform  String    // Enum: 'fcm' | 'apns' | 'tauri'
  deviceId  String?   // Identifiant unique du device (ex: UUID)
  deviceInfo Json?    // Infos supplémentaires (OS, version, modèle)
  isActive  Boolean   @default(true) // Permet de désactiver un token
  lastUsedAt DateTime? // Dernière utilisation pour le cleanup
  createdAt DateTime  @default(now())
  updatedAt DateTime  @updatedAt

  @@unique([userId, platform, deviceId])
  @@index([userId])
  @@index([platform])
  @@index([isActive, createdAt])
}
```

**Champs détaillés :**
| Champ | Type | Description | Chiffré |
|-------|------|-------------|---------|
| `id` | String | CUID unique | ❌ |
| `userId` | String | Lien vers l'utilisateur propriétaire | ❌ |
| `token` | String | Jeton FCM/APNS/Tauri | ✅ **OUI** (prisma-field-encryption) |
| `platform` | String | Plateforme (`fcm`, `apns`, `tauri`) | ❌ |
| `deviceId` | String | ID unique du device | ❌ |
| `deviceInfo` | Json | `{os: 'Android'|'iOS'|'Windows'|'macOS'|'Linux', version: string, model?: string}` | ❌ |
| `isActive` | Boolean | Token actif/inactif | ❌ |
| `lastUsedAt` | DateTime | Dernière utilisation (cleanup des tokens invalides) | ❌ |

---

### 2. `Notification` - Historique des notifications

Stocke l'historique des notifications pour chaque utilisateur.

```prisma
// src/prisma/schema.prisma
model Notification {
  id        String    @id @default(cuid())
  userId    String    // Destinataire (1-to-many)
  user      User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  senderId  String?   // Expéditeur (nullable pour notifications système)
  sender    User?     @relation(fields: [senderId], references: [id])
  type      String    // Enum: MESSAGE | CALL | MENTION | INVITATION | CUSTOM
  title     String    @db.Text
  body      String    @db.Text
  data      Json?     // Données supplémentaires (ex: {threadId: "xxx", orgId: "yyy"})
  isRead    Boolean   @default(false)
  isSent    Boolean   @default(false) // Si notification push a été envoyée
  metadata  Json?     // Métadonnées (ex: {priority: "high", sound: true})
  createdAt DateTime  @default(now())
  updatedAt DateTime  @updatedAt

  @@index([userId])
  @@index([userId, isRead])
  @@index([userId, createdAt])
  @@index([type, createdAt])
}
```

**Champs détaillés :**
| Champ | Type | Description |
|-------|------|-------------|
| `id` | String | CUID unique |
| `userId` | String | Destinataire de la notification |
| `senderId` | String | Expéditeur (optionnel) |
| `type` | String | Type de notification (voir [Types](#-types-de-notifications)) |
| `title` | String | Titre de la notification (max 100 chars recommandé) |
| `body` | String | Corps de la notification (max 500 chars recommandé) |
| `data` | Json | Données contextuelles pour la navigation |
| `isRead` | Boolean | Notification lue/non lue |
| `isSent` | Boolean | Notification push envoyée au device |
| `metadata` | Json | `{priority: 'high'|'normal'|'low', sound: boolean, badge: number?}` |

---

### 3. Mise à jour de `User` (optionnel)

Ajouter des champs pour faciliter les requêtes :

```prisma
// src/prisma/schema.prisma
model User {
  // ... champs existants
  
  // Dernier token actif par plateforme (pour optimisation)
  lastFcmTokenId   String?
  lastFcmToken     NotificationToken? @relation(fields: [lastFcmTokenId], references: [id])
  lastApnsTokenId  String?
  lastApnsToken    NotificationToken? @relation(fields: [lastApnsTokenId], references: [id])
  
  // Préférences de notification
  notificationPreferences Json? @default("{\"email\": true, \"push\": true, \"sound\": true}")
}
```

---

## 🏷️ Types de notifications

Définir un **enum** dans Prisma et TypeScript :

```prisma
// src/prisma/schema.prisma
enum NotificationType {
  MESSAGE      // Nouveau message (DM/Thread)
  CALL        // Appel entrant (P2P ou groupé)
  MENTION     // Mention @utilisateur
  INVITATION  // Invitation organisation/espace
  CUSTOM      // Notification personnalisée
}
```

```typescript
// src/types/types.ts
export type NotificationType = 
  | 'MESSAGE' 
  | 'CALL' 
  | 'MENTION' 
  | 'INVITATION' 
  | 'CUSTOM';
```

---

## 🔐 Sécurité

### 1. Chiffrement des jetons
- **Tous les jetons** (`NotificationToken.token`) sont chiffrés avec `prisma-field-encryption`
- Utiliser la même configuration que pour les messages E2EE existants

### 2. Accès restreint
- Un utilisateur ne peut accéder **qu'à ses propres** tokens/notifications
- Vérifier avec `getPermission()` dans les middlewares

### 3. Validation des inputs
- Valider tous les champs avec **Zod** avant insertion
- Limiter la taille des champs `title` et `body`

---

## 📦 Migration Prisma

### 1. Créer la migration
```bash
# Dans synco_api/
bun run prisma:migrate dev --name add_notifications
```

### 2. Vérifier la migration
- Vérifier que les tables sont créées correctement
- Vérifier que le chiffrement est bien configuré
- Tester les requêtes de base

---

## 📝 Exemples de requêtes

### 1. Récupérer les tokens d'un utilisateur
```typescript
const tokens = await prisma.notificationToken.findMany({
  where: {
    userId: user.id,
    isActive: true
  },
  orderBy: { createdAt: 'desc' }
});
```

### 2. Récupérer les notifications non lues
```typescript
const unreadNotifications = await prisma.notification.findMany({
  where: {
    userId: user.id,
    isRead: false
  },
  orderBy: { createdAt: 'desc' },
  take: 20
});
```

### 3. Compter les notifications non lues
```typescript
const unreadCount = await prisma.notification.count({
  where: {
    userId: user.id,
    isRead: false
  }
});
```

### 4. Marquer une notification comme lue
```typescript
const notification = await prisma.notification.update({
  where: {
    id: notificationId,
    userId: user.id // Vérification de propriété
  },
  data: { isRead: true }
});
```

---

## 🧪 Tests à prévoir

1. ✅ Vérifier que les jetons sont bien chiffrés en base
2. ✅ Tester les requêtes CRUD sur `NotificationToken`
3. ✅ Tester les requêtes CRUD sur `Notification`
4. ✅ Vérifier les permissions (un utilisateur ne peut pas accéder aux notifications d'un autre)
5. ✅ Tester les index pour les performances

---

## 📌 Dépendances nécessaires

- ✅ `prisma-field-encryption` (déjà présent dans le projet)
- ✅ `@prisma/client` (déjà présent)

---

## 🔗 Liens vers les autres documents

- [Notifications - API Endpoints](./notifications_api.md)
- [Notifications - WebSocket Integration](./notifications_websocket.md)
- [Notifications - FCM Service](./notifications_fcm.md)
- [Notifications - APNS Service](./notifications_apns.md)

---

## ✅ Checklist d'implémentation

- [ ] Ajouter les modèles `NotificationToken` et `Notification` dans `schema.prisma`
- [ ] Configurer le chiffrement pour `NotificationToken.token`
- [ ] Ajouter l'enum `NotificationType`
- [ ] Optionnel : Mettre à jour le modèle `User`
- [ ] Créer et appliquer la migration
- [ ] Tester les requêtes de base
- [ ] Vérifier la sécurité (accès restreint)

---

> **⚠️ IMPORTANT** : Ce schéma doit être implémenté **avant** les autres parties du système de notifications (API, WebSocket, services FCM/APNS).

---

*Document généré pour le projet Synco - 27 Juin 2026*
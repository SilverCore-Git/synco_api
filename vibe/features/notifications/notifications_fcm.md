# 🔥 Notifications - FCM Service (Firebase Cloud Messaging)

> **Projet** : Synco - Système de notifications push
> **Date** : 27 Juin 2026
> **Priorité** : ⭐⭐⭐⭐⭐ (Critique - Mobile Android & Web)
> **Statut** : À implémenter
> **Dépendances** : [Database Schema](./notifications_database.md), [API Endpoints](./notifications_api.md)

---

## 🎯 Contexte

Ce document décrit le **service FCM** (Firebase Cloud Messaging) pour envoyer des notifications push aux appareils **Android** et **navigateurs web** compatibles.

FCM est utilisé pour :
- ✅ Notifications push sur Android (via l'app mobile Capacitor)
- ✅ Notifications push dans les navigateurs web (Chrome, Firefox, Edge)
- ✅ Notifications push sur desktop (via service worker)

---

## 📦 Configuration initiale

### **1. Installation de Firebase Admin SDK**

```bash
# Dans synco_api/
bun add firebase-admin
```

---

### **2. Configuration Firebase**

Créer un fichier de configuration :

```typescript
// src/config/firebase.ts
import admin from 'firebase-admin';
import { env } from '../lib/env';

// Vérifier que les variables d'environnement sont définies
const requiredEnvVars = [
  'FIREBASE_PROJECT_ID',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY'
];

for (const varName of requiredEnvVars) {
  if (!env[varName]) {
    throw new Error(`Missing required environment variable: ${varName}`);
  }
}

// Configuration Firebase Admin
const firebaseConfig: admin.AppOptions = {
  credential: admin.credential.cert({
    projectId: env.FIREBASE_PROJECT_ID,
    clientEmail: env.FIREBASE_CLIENT_EMAIL,
    // Remplacer les \n par des sauts de ligne réels
    privateKey: env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
  }),
  databaseURL: env.FIREBASE_DATABASE_URL
};

// Singleton pour l'application Firebase
let firebaseApp: admin.app.App | null = null;

export function getFirebaseApp(): admin.app.App {
  if (!firebaseApp) {
    firebaseApp = admin.initializeApp(firebaseConfig);
  }
  return firebaseApp;
}

export function getFirebaseMessaging(): admin.messaging.Messaging {
  return getFirebaseApp().messaging();
}

// Pour les tests : réinitialiser l'application
export function resetFirebaseApp(): void {
  if (firebaseApp) {
    firebaseApp.delete();
    firebaseApp = null;
  }
}
```

---

### **3. Variables d'environnement**

Ajouter dans `.env` :

```env
# ============= FIREBASE CONFIGURATION =============
# Récupérer depuis Firebase Console > Project Settings > Service Accounts

# Identifiant du projet Firebase
FIREBASE_PROJECT_ID=your-project-id

# Email du service account
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxx@your-project.iam.gserviceaccount.com

# Clé privée (remplacer les \n par \\n dans le .env)
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC...\n...\n-----END PRIVATE KEY-----"

# URL de la base de données (optionnel)
FIREBASE_DATABASE_URL=https://your-project-id.firebaseio.com

# ====================================================
```

**Comment obtenir ces informations :**
1. Aller sur [Firebase Console](https://console.firebase.google.com/)
2. Sélectionner votre projet
3. Cliquer sur ⚙️ > **Project Settings**
4. Onglet **Service accounts**
5. Cliquer sur **Generate new private key**
6. Le fichier JSON téléchargé contient toutes les informations nécessaires

---

## 🚀 Service FCM

### **1. Interface et types**

```typescript
// src/types/fcm.ts
export interface FCMNotification {
  token: string;          // Token FCM du device
  title: string;          // Titre de la notification
  body: string;           // Corps de la notification
  data?: Record<string, string>; // Données supplémentaires
  imageUrl?: string;      // URL d'une image (optionnel)
}

export interface FCMResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

export interface FCMTokenInfo {
  token: string;
  platform: 'fcm';
  deviceId?: string;
  deviceInfo?: {
    os: string;
    version: string;
    model?: string;
  };
}
```

---

### **2. Service principal**

```typescript
// src/services/fcmService.ts
import { getFirebaseMessaging } from '../config/firebase';
import { prisma } from '../lib/prisma';
import type { FCMNotification, FCMResult } from '../types/fcm';

/**
 * Envoyer une notification FCM à un token spécifique
 */
export async function sendFCMNotification(
  userId: string,
  notification: Omit<FCMNotification, 'token'>
): Promise<FCMResult> {
  try {
    // Récupérer le dernier token FCM actif de l'utilisateur
    const token = await prisma.notificationToken.findFirst({
      where: {
        userId,
        platform: 'fcm',
        isActive: true
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!token) {
      return {
        success: false,
        error: 'No FCM token found for user'
      };
    }

    return await sendFCMToToken(token.token, notification);

  } catch (error) {
    console.error('[FCM] Error sending notification to user:', userId, error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Envoyer une notification FCM à un token spécifique
 */
export async function sendFCMToToken(
  token: string,
  notification: Omit<FCMNotification, 'token'>
): Promise<FCMResult> {
  try {
    const messaging = getFirebaseMessaging();

    // Construire le message FCM
    const message: admin.messaging.Message = {
      token,
      notification: {
        title: notification.title,
        body: notification.body
      },
      data: notification.data,
      // Configuration Android
      android: {
        priority: 'high',
        notification: {
          sound: 'default',
          channel_id: 'synco_notifications',
          icon: 'ic_notification',
          color: '#4F46E5' // Couleur primaire Synco
        }
      },
      // Configuration Web
      webpush: {
        notification: {
          title: notification.title,
          body: notification.body,
          icon: '/icons/icon-192x192.png',
          badge: '/icons/badge-72x72.png',
          vibrate: [100, 50, 100],
          data: notification.data
        },
        headers: {
          // Requis pour Chrome
          Urgency: 'high'
        }
      },
      // Configuration iOS (pour FCM via APNS)
      apns: {
        payload: {
          aps: {
            contentAvailable: true,
            sound: 'default',
            badge: 1
          }
        },
        headers: {
          'apns-priority': '10'
        }
      }
    };

    // Envoyer le message
    const response = await messaging.send(message);

    return {
      success: true,
      messageId: response
    };

  } catch (error) {
    console.error('[FCM] Error sending message to token:', token, error);
    
    // Gérer les erreurs spécifiques FCM
    if (error instanceof Error) {
      const firebaseError = error as any;
      
      // Token invalide ou expiré
      if (firebaseError.code === 'messaging/registration-token-not-registered' ||
          firebaseError.code === 'messaging/invalid-registration') {
        // Marquer le token comme inactif
        await prisma.notificationToken.updateMany({
          where: { token },
          data: { isActive: false }
        });
        return {
          success: false,
          error: 'Invalid FCM token - marked as inactive'
        };
      }

      // Quota dépassé
      if (firebaseError.code === 'messaging/quota-exceeded') {
        return {
          success: false,
          error: 'FCM quota exceeded'
        };
      }

      // Projet non trouvé
      if (firebaseError.code === 'messaging/project-not-found') {
        return {
          success: false,
          error: 'Firebase project not found'
        };
      }
    }

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown FCM error'
    };
  }
}

/**
 * Envoyer une notification à plusieurs tokens FCM
 */
export async function sendFCMToMultipleTokens(
  tokens: string[],
  notification: Omit<FCMNotification, 'token'>
): Promise<{ successCount: number; failureCount: number; errors: FCMResult[] }> {
  const results = await Promise.all(
    tokens.map(token => sendFCMToToken(token, notification))
  );

  const successCount = results.filter(r => r.success).length;
  const failureCount = results.length - successCount;
  const errors = results.filter(r => !r.success);

  return { successCount, failureCount, errors };
}

/**
 * Envoyer une notification à un topic FCM
 * (Utile pour les notifications groupées, ex: tous les membres d'une organisation)
 */
export async function sendFCMToTopic(
  topic: string,
  notification: Omit<FCMNotification, 'token'>
): Promise<FCMResult> {
  try {
    const messaging = getFirebaseMessaging();

    const message: admin.messaging.Message = {
      notification: {
        title: notification.title,
        body: notification.body
      },
      data: notification.data,
      topic
    };

    const response = await messaging.send(message);

    return {
      success: true,
      messageId: response
    };

  } catch (error) {
    console.error('[FCM] Error sending to topic:', topic, error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Souscrire un token à un topic
 */
export async function subscribeToTopic(
  token: string,
  topic: string
): Promise<FCMResult> {
  try {
    const messaging = getFirebaseMessaging();
    await messaging.subscribeToTopic(token, topic);
    return { success: true };
  } catch (error) {
    console.error('[FCM] Error subscribing to topic:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Désabonner un token d'un topic
 */
export async function unsubscribeFromTopic(
  token: string,
  topic: string
): Promise<FCMResult> {
  try {
    const messaging = getFirebaseMessaging();
    await messaging.unsubscribeFromTopic(token, topic);
    return { success: true };
  } catch (error) {
    console.error('[FCM] Error unsubscribing from topic:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}
```

---

## 📡 Intégration avec le système de notification

Le service FCM est appelé automatiquement par le **service de notification unifié** :

```typescript
// src/services/notificationService.ts (extrait)
import { sendFCMNotification } from './fcmService';

export async function sendPushNotification(userId: string, notification: Notification) {
  // ...
  
  // Envoyer via FCM
  const fcmResult = await sendFCMNotification(userId, {
    title: notification.title,
    body: notification.body,
    data: notification.data as Record<string, string>
  });
  
  // ...
}
```

---

## 🔄 Gestion des erreurs et cleanup

### **1. Cleanup des tokens invalides**

Créer une tâche planifiée pour nettoyer les tokens invalides :

```typescript
// src/services/fcmCleanup.ts
import { prisma } from '../lib/prisma';
import { sendFCMToToken } from './fcmService';

/**
 * Vérifier si un token est toujours valide
 */
async function isTokenValid(token: string): Promise<boolean> {
  const result = await sendFCMToToken(token, {
    title: 'Token Validation',
    body: 'This is a test notification to verify token validity',
    data: { type: 'token_validation' }
  });
  return result.success;
}

/**
 * Nettoyer les tokens invalides
 * À exécuter quotidiennement via cron job
 */
export async function cleanupInvalidTokens(): Promise<{
  totalChecked: number;
  invalidCount: number;
  deletedCount: number;
}> {
  try {
    // Récupérer tous les tokens FCM actifs
    const tokens = await prisma.notificationToken.findMany({
      where: {
        platform: 'fcm',
        isActive: true
      },
      select: { id: true, token: true }
    });

    let invalidCount = 0;
    const invalidTokenIds: string[] = [];

    // Vérifier chaque token
    for (const { id, token } of tokens) {
      const isValid = await isTokenValid(token);
      if (!isValid) {
        invalidCount++;
        invalidTokenIds.push(id);
      }
    }

    // Marquer les tokens invalides comme inactifs
    if (invalidTokenIds.length > 0) {
      await prisma.notificationToken.updateMany({
        where: { id: { in: invalidTokenIds } },
        data: { isActive: false }
      });
    }

    return {
      totalChecked: tokens.length,
      invalidCount,
      deletedCount: invalidTokenIds.length
    };

  } catch (error) {
    console.error('[FCM Cleanup] Error:', error);
    return {
      totalChecked: 0,
      invalidCount: 0,
      deletedCount: 0
    };
  }
}

/**
 * Supprimer les anciens tokens (plus de 6 mois sans utilisation)
 */
export async function cleanupOldTokens(): Promise<number> {
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

  const result = await prisma.notificationToken.deleteMany({
    where: {
      platform: 'fcm',
      OR: [
        { isActive: false },
        { updatedAt: { lt: sixMonthsAgo } }
      ]
    }
  });

  return result.count;
}
```

---

## ⚡ Optimisations

### **1. Cache des tokens**

Pour éviter de requêter la base de données à chaque envoi :

```typescript
// src/services/fcmService.ts (ajout)
import NodeCache from 'node-cache';

const tokenCache = new NodeCache({ 
  stdTTL: 3600, // 1 heure
  checkperiod: 600 // Vérifier toutes les 10 minutes
});

// Interface pour le cache
interface CachedToken {
  token: string;
  userId: string;
  platform: string;
}

/**
 * Récupérer un token FCM depuis le cache ou la base
 */
async function getCachedFCMToken(userId: string): Promise<CachedToken | null> {
  const cacheKey = `fcm_token:${userId}`;
  
  // Vérifier le cache
  const cached = tokenCache.get<CachedToken>(cacheKey);
  if (cached) {
    return cached;
  }

  // Requêter la base
  const token = await prisma.notificationToken.findFirst({
    where: {
      userId,
      platform: 'fcm',
      isActive: true
    },
    orderBy: { createdAt: 'desc' },
    select: { token: true, userId: true, platform: true }
  });

  if (token) {
    // Mettre en cache
    tokenCache.set(cacheKey, token);
    return token;
  }

  return null;
}
```

---

### **2. Batch processing**

Pour envoyer des notifications à plusieurs utilisateurs :

```typescript
// src/services/fcmService.ts (ajout)
/**
 * Envoyer une notification à plusieurs utilisateurs
 */
export async function sendFCMToMultipleUsers(
  userIds: string[],
  notification: Omit<FCMNotification, 'token'>
): Promise<{
  total: number;
  success: number;
  failed: number;
  results: Record<string, FCMResult>;
}> {
  const results: Record<string, FCMResult> = {};
  
  for (const userId of userIds) {
    const result = await sendFCMNotification(userId, notification);
    results[userId] = result;
  }

  const success = Object.values(results).filter(r => r.success).length;
  const failed = userIds.length - success;

  return {
    total: userIds.length,
    success,
    failed,
    results
  };
}
```

---

## 🧪 Tests à implémenter

### **1. Tests unitaires**

```typescript
// src/tests/fcmService.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { getFirebaseApp, resetFirebaseApp } from '../config/firebase';
import { sendFCMToToken } from '../services/fcmService';

describe('FCM Service', () => {
  beforeEach(() => {
    resetFirebaseApp();
  });

  afterEach(() => {
    resetFirebaseApp();
  });

  it('should initialize Firebase app', () => {
    const app = getFirebaseApp();
    expect(app).toBeDefined();
    expect(app.name).toContain('firebase');
  });

  it('should return error for invalid token', async () => {
    const result = await sendFCMToToken(
      'invalid-token-12345',
      { title: 'Test', body: 'Test notification' }
    );
    
    expect(result.success).toBe(false);
    expect(result.error).toContain('Invalid');
  });

  // ... autres tests
});
```

### **2. Tests d'intégration**

1. ✅ Test d'envoi d'une notification FCM valide
2. ✅ Test avec un token invalide
3. ✅ Test avec un token expiré
4. ✅ Test du cleanup des tokens
5. ✅ Test de l'envoi à plusieurs tokens
6. ✅ Test de la souscription/désabonnement à un topic

---

## 📊 Monitoring et métriques

Ajouter des métriques pour le monitoring :

```typescript
// src/services/fcmService.ts (ajout)
import { metrics } from '../lib/metrics';

// Incrémenter les métriques
function incrementMetric(metricName: string, labels?: Record<string, string>) {
  metrics.increment(metricName, labels);
}

// Modifier sendFCMToToken pour ajouter des métriques
export async function sendFCMToToken(
  token: string,
  notification: Omit<FCMNotification, 'token'>
): Promise<FCMResult> {
  incrementMetric('fcm_notifications_sent_total', {
    platform: 'fcm'
  });
  
  try {
    // ... code existant
    
    incrementMetric('fcm_notifications_success_total', {
      platform: 'fcm'
    });
    
    return { success: true, messageId: response };
  } catch (error) {
    incrementMetric('fcm_notifications_failed_total', {
      platform: 'fcm',
      error: error instanceof Error ? error.message : 'unknown'
    });
    
    // ... gestion d'erreur
  }
}
```

---

## 🔐 Sécurité

### **1. Validation des tokens**
- Ne **JAMAIS** exposer les tokens FCM dans les logs
- Ne **JAMAIS** retourner un token dans une réponse API
- Toujours vérifier que le token appartient bien à l'utilisateur

### **2. Rate Limiting**
- Appliquer le middleware de rate limiting existant
- Limiter à **10 notifications/minute** par utilisateur pour FCM

### **3. Protection contre les attaques**
- Utiliser des tokens courts (FCM les limite à 4000 caractères)
- Valider la taille des payloads
- Limiter la taille des données (`data` field)

---

## 📌 Dépendances nécessaires

```bash
# Déjà présent dans le projet
bun add firebase-admin

# Pour le cache (optionnel)
bun add node-cache

# Pour le rate limiting
bun add rate-limiter-flexible
```

---

## 🔗 Liens vers les autres documents

- [Notifications - Database Schema](./notifications_database.md)
- [Notifications - API Endpoints](./notifications_api.md)
- [Notifications - WebSocket Integration](./notifications_websocket.md)
- [Notifications - APNS Service](./notifications_apns.md)

---

## ✅ Checklist d'implémentation

### **Backend (synco_api)**
- [ ] Ajouter `firebase-admin` dans `package.json`
- [ ] Créer `src/config/firebase.ts` avec la configuration Firebase
- [ ] Ajouter les variables d'environnement dans `.env`
- [ ] Créer `src/types/fcm.ts` avec les interfaces
- [ ] Créer `src/services/fcmService.ts` avec toutes les fonctions
- [ ] Intégrer FCM dans `src/services/notificationService.ts`
- [ ] Créer `src/services/fcmCleanup.ts` pour le cleanup des tokens
- [ ] Configurer les métriques (optionnel)
- [ ] Tester chaque fonction
- [ ] Vérifier la sécurité

### **Frontend (synco_app)**
> Voir [FCM Web Configuration](../synco_app/vibe/future/notifications_fcm_web.md)

---

## 📝 Configuration Firebase Console

### **1. Créer un projet Firebase**
1. Aller sur [Firebase Console](https://console.firebase.google.com/)
2. Cliquer sur **Add project**
3. Donner un nom (ex: `synco-notifications`)
4. Accepter les conditions

### **2. Configurer Firebase Cloud Messaging**
1. Dans le projet, aller sur **Cloud Messaging**
2. Activer Firebase Cloud Messaging
3. Aller dans **Project Settings** > **Service Accounts**
4. Cliquer sur **Generate new private key**
5. Sauvegarder le fichier JSON
6. Extraire les valeurs pour `.env`

### **3. Configurer pour Android**
1. Dans **Project Settings** > **Your apps**, cliquer sur **Add app** > Android
2. Entrer le **package name** (ex: `com.synco.app`)
3. Télécharger `google-services.json`
4. Placer le fichier dans `synco_app/android/app/`

### **4. Configurer pour Web**
1. Dans **Project Settings** > **Your apps**, cliquer sur **Add app** > Web
2. Entrer le nom de l'app (ex: `Synco Web`)
3. Enregistrer l'app
4. Récupérer la configuration Firebase

---

## 💡 Conseils

1. **Pour le développement** : Utiliser un projet Firebase séparé pour le dev/staging
2. **Pour la production** : Utiliser un projet Firebase dédié à la production
3. **Sauvegarder les clés privées** : Ne jamais commiter les clés Firebase dans le repository
4. **Monitorer les quotas** : Firebase a des quotas gratuits (10k notifications/jour pour Spark plan)
5. **Tester sur appareils réels** : Les notifications push ne fonctionnent pas toujours sur les émulateurs

---

> **⚠️ IMPORTANT** : FCM est **obligatoire** pour les notifications Android et Web. Les services FCM et APNS peuvent être implémentés en parallèle.

---

*Document généré pour le projet Synco - 27 Juin 2026*
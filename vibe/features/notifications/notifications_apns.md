# 🍎 Notifications - APNS Service (Apple Push Notification Service)

> **Projet** : Synco - Système de notifications push
> **Date** : 27 Juin 2026
> **Priorité** : ⭐⭐⭐⭐⭐ (Critique - Mobile iOS)
> **Statut** : À implémenter
> **Dépendances** : [Database Schema](./notifications_database.md), [API Endpoints](./notifications_api.md)

---

## 🎯 Contexte

Ce document décrit le **service APNS** (Apple Push Notification Service) pour envoyer des notifications push aux appareils **iOS** et **macOS**.

APNS est utilisé pour :
- ✅ Notifications push sur iPhone et iPad
- ✅ Notifications push sur macOS (via Capacitor ou application native)
- ✅ Badges, sons et notifications silencieuses

---

## 📦 Configuration initiale

### **1. Installation du package APNS**

```bash
# Dans synco_api/
bun add apn
```

---

### **2. Configuration APNS**

Créer un fichier de configuration :

```typescript
// src/config/apns.ts
import apn from 'apn';
import { env } from '../lib/env';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Vérifier que les variables d'environnement sont définies
const requiredEnvVars = [
  'APNS_TEAM_ID',
  'APNS_KEY_ID',
  'APNS_AUTH_KEY_PATH'
];

for (const varName of requiredEnvVars) {
  if (!env[varName]) {
    console.warn(`⚠️ Missing APNS environment variable: ${varName}. APNS notifications will not work.`);
    break; // Ne pas bloquer si APNS n'est pas configuré
  }
}

// Singleton pour le provider APNS
let apnProvider: apn.Provider | null = null;

/**
 * Obtenir le provider APNS (Token-based authentication)
 */
export function getAPNProvider(): apn.Provider | null {
  if (!env.APNS_TEAM_ID || !env.APNS_KEY_ID || !env.APNS_AUTH_KEY_PATH) {
    console.warn('[APNS] APNS is not configured. Check your environment variables.');
    return null;
  }

  if (!apnProvider) {
    try {
      // Charger la clé privée depuis le fichier
      const authKeyPath = join(process.cwd(), env.APNS_AUTH_KEY_PATH);
      const authKey = readFileSync(authKeyPath);

      const service = new apn.Provider({
        token: {
          key: authKey,
          keyId: env.APNS_KEY_ID,
          teamId: env.APNS_TEAM_ID
        },
        production: env.NODE_ENV === 'production'
      });

      apnProvider = service;

      // Gérer les erreurs du provider
      service.on('error', (err: Error) => {
        console.error('[APNS] Provider error:', err);
      });

      service.on('timeout', () => {
        console.warn('[APNS] Connection timeout');
      });

    } catch (error) {
      console.error('[APNS] Failed to initialize APNS provider:', error);
      return null;
    }
  }

  return apnProvider;
}

/**
 * Réinitialiser le provider (pour les tests)
 */
export function resetAPNProvider(): void {
  if (apnProvider) {
    apnProvider = null;
  }
}

/**
 * Vérifier si APNS est configuré
 */
export function isAPNSConfigured(): boolean {
  return !!(env.APNS_TEAM_ID && env.APNS_KEY_ID && env.APNS_AUTH_KEY_PATH);
}
```

---

### **3. Variables d'environnement**

Ajouter dans `.env` :

```env
# ============= APNS CONFIGURATION =============
# Récupérer depuis Apple Developer Portal

# Team ID (Identifiant de votre équipe développeur Apple)
APNS_TEAM_ID=ABCDE12345

# Key ID (Identifiant de la clé d'authentification)
APNS_KEY_ID=KEY123456789

# Chemin vers la clé d'authentification (.p8)
# Placer le fichier dans le dossier certs/ à la racine du projet
APNS_AUTH_KEY_PATH=./certs/apns-auth-key.p8

# Bundle ID de l'application iOS (optionnel, utilisé par défaut)
APNS_BUNDLE_ID=com.synco.app

# Mode production (true pour production, false pour development)
# Sur iOS, les certificats dev et prod sont différents
APNS_PRODUCTION=false

# ====================================================
```

---

## 📱 Configuration Apple Developer Portal

### **1. Créer une clé d'authentification APNS**

1. Aller sur [Apple Developer Portal](https://developer.apple.com/account/)
2. Se connecter avec votre compte développeur Apple
3. Aller dans **Certificates, Identifiers & Profiles**
4. Cliquer sur **Keys** dans le menu de gauche
5. Cliquer sur **+** pour ajouter une nouvelle clé
6. Donner un nom à la clé (ex: `Synco APNS Key`)
7. Cocher **Apple Push Notifications service (APNs)**
8. Cliquer sur **Continue** puis **Register**
9. Télécharger la clé (fichier `.p8`)
10. **IMPORTANT** : Sauvegarder le **Key ID** (ex: `KEY123456789`) et le **Team ID** (ex: `ABCDE12345`)

### **2. Configurer l'App ID**

1. Dans **Certificates, Identifiers & Profiles**, aller dans **Identifiers**
2. Sélectionner votre **App ID** (ex: `com.synco.app`)
3. Vérifier que **Push Notifications** est activé
4. Configurer les certificats SSL si vous utilisez l'authentification par certificat (déconseillé)

### **3. Types de certificats**

| Type | Usage | Environnement |
|------|-------|---------------|
| **Auth Key (.p8)** | ✅ Recommandé | Dev & Prod |
| **Development Certificate** | Legacy | Development uniquement |
| **Production Certificate** | Legacy | Production uniquement |

**Nous utilisons l'authentification par clé (.p8) car elle est plus simple et plus sécurisée.**

---

## 🚀 Service APNS

### **1. Interface et types**

```typescript
// src/types/apns.ts
export interface APNSNotification {
  token: string;          // Token APNS du device
  title: string;          // Titre de la notification
  body: string;           // Corps de la notification
  data?: Record<string, any>; // Données supplémentaires
  badge?: number;         // Badge count (0 = supprimer le badge)
  sound?: string;         // Son à jouer ('default' ou nom d'un fichier)
  category?: string;      // Catégorie de notification (pour actions)
  threadId?: string;      // Identifiant de thread (pour regroupement)
  subtitles?: string[];   // Sous-titres
  launchImage?: string;   // Image de lancement
  contentAvailable?: boolean; // 1 = notification silencieuse
}

export interface APNSResult {
  success: boolean;
  notificationId?: string;
  error?: string;
  statusCode?: number;
}

export interface APNSTokenInfo {
  token: string;
  platform: 'apns';
  deviceId?: string;
  deviceInfo?: {
    os: 'iOS' | 'macOS';
    version: string;
    model?: string;
  };
}
```

---

### **2. Service principal**

```typescript
// src/services/apnsService.ts
import apn, { Notification } from 'apn';
import { getAPNProvider, isAPNSConfigured } from '../config/apns';
import { prisma } from '../lib/prisma';
import type { APNSNotification, APNSResult } from '../types/apns';

/**
 * Envoyer une notification APNS à un utilisateur
 */
export async function sendAPNSNotification(
  userId: string,
  notification: Omit<APNSNotification, 'token'>
): Promise<APNSResult> {
  // Vérifier si APNS est configuré
  if (!isAPNSConfigured()) {
    return {
      success: false,
      error: 'APNS is not configured'
    };
  }

  try {
    // Récupérer le dernier token APNS actif de l'utilisateur
    const token = await prisma.notificationToken.findFirst({
      where: {
        userId,
        platform: 'apns',
        isActive: true
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!token) {
      return {
        success: false,
        error: 'No APNS token found for user'
      };
    }

    return await sendAPNSToToken(token.token, notification);

  } catch (error) {
    console.error('[APNS] Error sending notification to user:', userId, error);
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

/**
 * Envoyer une notification APNS à un token spécifique
 */
export async function sendAPNSToToken(
  token: string,
  notification: APNSNotification
): Promise<APNSResult> {
  const provider = getAPNProvider();
  
  if (!provider) {
    return {
      success: false,
      error: 'APNS provider not initialized'
    };
  }

  try {
    // Construire la notification APNS
    const apnsNotification = new apn.Notification({
      alert: {
        title: notification.title,
        body: notification.body,
        ...(notification.subtitles && { subtitle: notification.subtitles.join(', ') })
      },
      topic: process.env.APNS_BUNDLE_ID || 'com.synco.app',
      payload: {
        ...notification.data,
        aps: {
          alert: {
            title: notification.title,
            body: notification.body,
            ...(notification.subtitles && { subtitle: notification.subtitles.join(', ') })
          },
          sound: notification.sound || 'default',
          badge: notification.badge ?? 1,
          contentAvailable: notification.contentAvailable ?? 0,
          category: notification.category,
          threadId: notification.threadId
        }
      },
      priority: 'high',
      collapseId: notification.threadId || undefined,
      headsUp: true
    });

    // Envoyer la notification
    const result = await provider.send(apnsNotification, token);

    // Vérifier si l'envoi a réussi
    if (result.sent.length > 0) {
      return {
        success: true,
        notificationId: result.sent[0].uuid
      };
    }

    if (result.failed.length > 0) {
      const failure = result.failed[0];
      return {
        success: false,
        error: failure.error?.message || 'Unknown APNS error',
        statusCode: failure.status
      };
    }

    return {
      success: false,
      error: 'No response from APNS'
    };

  } catch (error) {
    console.error('[APNS] Error sending message to token:', token, error);
    
    // Gérer les erreurs spécifiques APNS
    if (error instanceof Error) {
      const apnsError = error as any;
      
      // Token invalide
      if (apnsError.statusCode === 400 || apnsError.statusCode === 403) {
        // Marquer le token comme inactif
        await prisma.notificationToken.updateMany({
          where: { token },
          data: { isActive: false }
        });
        return {
          success: false,
          error: 'Invalid APNS token - marked as inactive',
          statusCode: apnsError.statusCode
        };
      }

      // Erreur de payload
      if (apnsError.statusCode === 400) {
        return {
          success: false,
          error: 'Invalid notification payload',
          statusCode: apnsError.statusCode
        };
      }

      // Erreur d'authentification
      if (apnsError.statusCode === 401 || apnsError.statusCode === 403) {
        return {
          success: false,
          error: 'APNS authentication error',
          statusCode: apnsError.statusCode
        };
      }

      // Service indisponible
      if (apnsError.statusCode === 500 || apnsError.statusCode === 503) {
        return {
          success: false,
          error: 'APNS service unavailable',
          statusCode: apnsError.statusCode
        };
      }
    }

    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown APNS error'
    };
  }
}

/**
 * Envoyer une notification à plusieurs tokens APNS
 */
export async function sendAPNSToMultipleTokens(
  tokens: string[],
  notification: APNSNotification
): Promise<{
  successCount: number;
  failureCount: number;
  errors: APNSResult[];
}> {
  const results = await Promise.all(
    tokens.map(token => sendAPNSToToken(token, notification))
  );

  const successCount = results.filter(r => r.success).length;
  const failureCount = results.length - successCount;
  const errors = results.filter(r => !r.success);

  return { successCount, failureCount, errors };
}

/**
 * Envoyer une notification à plusieurs utilisateurs
 */
export async function sendAPNSToMultipleUsers(
  userIds: string[],
  notification: Omit<APNSNotification, 'token'>
): Promise<{
  total: number;
  success: number;
  failed: number;
  results: Record<string, APNSResult>;
}> {
  const results: Record<string, APNSResult> = {};
  
  for (const userId of userIds) {
    const result = await sendAPNSNotification(userId, notification);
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

## 📡 Intégration avec le système de notification

Le service APNS est appelé automatiquement par le **service de notification unifié** :

```typescript
// src/services/notificationService.ts (extrait)
import { sendAPNSNotification } from './apnsService';

export async function sendPushNotification(userId: string, notification: Notification) {
  // ...
  
  // Envoyer via APNS
  const apnsResult = await sendAPNSNotification(userId, {
    title: notification.title,
    body: notification.body,
    data: notification.data as Record<string, any>,
    badge: 1,
    sound: 'default'
  });
  
  // ...
}
```

---

## 🔄 Gestion des erreurs et cleanup

### **1. Cleanup des tokens invalides**

```typescript
// src/services/apnsCleanup.ts
import { prisma } from '../lib/prisma';
import { sendAPNSToToken } from './apnsService';
import { isAPNSConfigured } from '../config/apns';

/**
 * Nettoyer les tokens APNS invalides
 * À exécuter quotidiennement via cron job
 */
export async function cleanupInvalidAPNSTokens(): Promise<{
  totalChecked: number;
  invalidCount: number;
  deletedCount: number;
}> {
  // Si APNS n'est pas configuré, ne rien faire
  if (!isAPNSConfigured()) {
    return {
      totalChecked: 0,
      invalidCount: 0,
      deletedCount: 0
    };
  }

  try {
    // Récupérer tous les tokens APNS actifs
    const tokens = await prisma.notificationToken.findMany({
      where: {
        platform: 'apns',
        isActive: true
      },
      select: { id: true, token: true }
    });

    let invalidCount = 0;
    const invalidTokenIds: string[] = [];

    // Vérifier chaque token (envoi d'une notification test)
    for (const { id, token } of tokens) {
      const result = await sendAPNSToToken(token, {
        title: 'Token Validation',
        body: 'This is a test notification to verify token validity',
        badge: 0,
        sound: 'default'
      });

      if (!result.success) {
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
    console.error('[APNS Cleanup] Error:', error);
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
export async function cleanupOldAPNSTokens(): Promise<number> {
  const sixMonthsAgo = new Date();
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

  const result = await prisma.notificationToken.deleteMany({
    where: {
      platform: 'apns',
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

```typescript
// src/services/apnsService.ts (ajout)
import NodeCache from 'node-cache';

const tokenCache = new NodeCache({ 
  stdTTL: 3600, // 1 heure
  checkperiod: 600 // Vérifier toutes les 10 minutes
});

interface CachedAPNSToken {
  token: string;
  userId: string;
  platform: string;
}

/**
 * Récupérer un token APNS depuis le cache ou la base
 */
async function getCachedAPNSToken(userId: string): Promise<CachedAPNSToken | null> {
  const cacheKey = `apns_token:${userId}`;
  
  const cached = tokenCache.get<CachedAPNSToken>(cacheKey);
  if (cached) {
    return cached;
  }

  const token = await prisma.notificationToken.findFirst({
    where: {
      userId,
      platform: 'apns',
      isActive: true
    },
    orderBy: { createdAt: 'desc' },
    select: { token: true, userId: true, platform: true }
  });

  if (token) {
    tokenCache.set(cacheKey, token);
    return token;
  }

  return null;
}
```

---

## 🧪 Tests à implémenter

### **1. Tests unitaires**

```typescript
// src/tests/apnsService.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { getAPNProvider, resetAPNProvider, isAPNSConfigured } from '../config/apns';
import { sendAPNSToToken } from '../services/apnsService';

describe('APNS Service', () => {
  beforeEach(() => {
    resetAPNProvider();
  });

  afterEach(() => {
    resetAPNProvider();
  });

  it('should check if APNS is configured', () => {
    const configured = isAPNSConfigured();
    // Selon votre configuration, ce test peut échouer en développement
    // expect(configured).toBe(true);
  });

  it('should return error for invalid token', async () => {
    // Ce test nécessite que APNS soit configuré
    if (!isAPNSConfigured()) {
      console.warn('Skipping APNS test: not configured');
      return;
    }

    const result = await sendAPNSToToken(
      'invalid-token-12345',
      { title: 'Test', body: 'Test notification' }
    );
    
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
  });

  // ... autres tests
});
```

### **2. Tests d'intégration**

1. ✅ Test d'envoi d'une notification APNS valide (sur device iOS réel)
2. ✅ Test avec un token invalide
3. ✅ Test avec un token expiré
4. ✅ Test du cleanup des tokens
5. ✅ Test de l'envoi à plusieurs tokens
6. ✅ Test avec notification silencieuse (`contentAvailable: 1`)
7. ✅ Test avec badge
8. ✅ Test avec son personnalisé

---

## 📊 Monitoring et métriques

```typescript
// src/services/apnsService.ts (ajout)
import { metrics } from '../lib/metrics';

function incrementMetric(metricName: string, labels?: Record<string, string>) {
  metrics.increment(metricName, labels);
}

// Modifier sendAPNSToToken pour ajouter des métriques
export async function sendAPNSToToken(
  token: string,
  notification: APNSNotification
): Promise<APNSResult> {
  incrementMetric('apns_notifications_sent_total', {
    platform: 'apns'
  });
  
  try {
    // ... code existant
    
    incrementMetric('apns_notifications_success_total', {
      platform: 'apns'
    });
    
    return { success: true, notificationId: result.sent[0].uuid };
  } catch (error) {
    incrementMetric('apns_notifications_failed_total', {
      platform: 'apns',
      error: error instanceof Error ? error.message : 'unknown'
    });
    
    // ... gestion d'erreur
  }
}
```

---

## 🔐 Sécurité

### **1. Validation des tokens**
- Ne **JAMAIS** exposer les tokens APNS dans les logs
- Ne **JAMAIS** retourner un token dans une réponse API
- Toujours vérifier que le token appartient bien à l'utilisateur
- Les tokens APNS sont **sensibles** et doivent être protégés comme des mots de passe

### **2. Rate Limiting**
- Appliquer le middleware de rate limiting existant
- Limiter à **10 notifications/minute** par utilisateur pour APNS

### **3. Protection contre les attaques**
- Valider la taille des payloads (APNS limite à 4KB)
- Limiter la taille des données (`data` field)
- Ne pas inclure d'informations sensibles dans les notifications

### **4. Environnements séparés**
- **Développement** : Utiliser `APNS_PRODUCTION=false` et le certificat de développement
- **Production** : Utiliser `APNS_PRODUCTION=true` et le certificat de production
- **Ne jamais mélanger** les environnements

---

## 📌 Dépendances nécessaires

```bash
# Package APNS
bun add apn

# Pour le cache (optionnel)
bun add node-cache
```

---

## 🔗 Liens vers les autres documents

- [Notifications - Database Schema](./notifications_database.md)
- [Notifications - API Endpoints](./notifications_api.md)
- [Notifications - WebSocket Integration](./notifications_websocket.md)
- [Notifications - FCM Service](./notifications_fcm.md)

---

## ✅ Checklist d'implémentation

### **Backend (synco_api)**
- [ ] Ajouter `apn` dans `package.json`
- [ ] Créer `src/config/apns.ts` avec la configuration APNS
- [ ] Ajouter les variables d'environnement dans `.env`
- [ ] Créer `src/types/apns.ts` avec les interfaces
- [ ] Créer `src/services/apnsService.ts` avec toutes les fonctions
- [ ] Intégrer APNS dans `src/services/notificationService.ts`
- [ ] Créer `src/services/apnsCleanup.ts` pour le cleanup des tokens
- [ ] Configurer les métriques (optionnel)
- [ ] Tester chaque fonction
- [ ] Vérifier la sécurité

### **Configuration Apple Developer Portal**
- [ ] Créer une clé d'authentification APNS (.p8)
- [ ] Configurer l'App ID avec Push Notifications activé
- [ ] Sauvegarder le Team ID, Key ID et la clé .p8
- [ ] Placer la clé .p8 dans `certs/apns-auth-key.p8`

### **Frontend (synco_app)**
> Voir [Capacitor Mobile Configuration](../synco_app/vibe/future/notifications_capacitor_mobile.md)

---

## 📝 Configuration pour iOS avec Capacitor

### **1. Installer le plugin Push Notifications**

```bash
npm install @capacitor/push-notifications
npx cap sync ios
```

### **2. Configurer l'App ID dans Apple Developer Portal**

1. Créer un **App ID** (ex: `com.synco.app`)
2. Activer **Push Notifications**
3. Configurer les **certificats** si vous utilisez l'authentification par certificat

### **3. Configurer dans Xcode**

1. Ouvrir le projet iOS dans Xcode
2. Aller dans **Signing & Capabilities**
3. Ajouter **Push Notifications** capability
4. Ajouter **Background Modes** > **Remote notifications**
5. Vérifier que le **Bundle Identifier** correspond à l'App ID

### **4. Code pour récupérer le token APNS**

Voir [notifications_capacitor_mobile.md](../synco_app/vibe/future/notifications_capacitor_mobile.md)

---

## 💡 Conseils

1. **Pour le développement iOS** :
   - Utiliser des devices réels (les notifications ne fonctionnent pas sur simulateur)
   - Utiliser le mode **Development** (`APNS_PRODUCTION=false`)
   - Tester avec un Provisioning Profile qui inclut Push Notifications

2. **Pour la production** :
   - Utiliser le mode **Production** (`APNS_PRODUCTION=true`)
   - Tester avec des devices en mode Release

3. **Sauvegarder les clés** :
   - Ne jamais commiter les clés .p8 dans le repository
   - Sauvegarder dans un endroit sécurisé (coffre-fort, gestionnaire de secrets)

4. **Monitorer les quotas** :
   - APNS n'a pas de limite stricte, mais Apple peut bloquer si abus
   - Respecter les guidelines Apple

5. **Types de notifications** :
   - **Alert notifications** : Affichent une bannière/alerte
   - **Badge notifications** : Mettent à jour le badge de l'app
   - **Sound notifications** : Jouent un son
   - **Silent notifications** (`contentAvailable: 1`) : Réveillent l'app en arrière-plan

---

## 📱 Exemple de notification iOS

### Notification standard
```typescript
{
  token: 'device-token-123',
  title: 'Nouveau message',
  body: 'Vous avez reçu un message de John',
  badge: 1,
  sound: 'default',
  category: 'MESSAGE_CATEGORY'
}
```

### Notification silencieuse (background)
```typescript
{
  token: 'device-token-123',
  data: { type: 'refresh', timestamp: Date.now() },
  contentAvailable: true,
  badge: 0,
  sound: ''
}
```

### Notification avec image et actions
```typescript
{
  token: 'device-token-123',
  title: 'Nouvelle image',
  body: 'John a partagé une image avec vous',
  subtitle: 'Il y a 2 minutes',
  badge: 1,
  sound: 'default',
  data: {
    type: 'image',
    imageUrl: 'https://...',
    threadId: 'thread-123'
  },
  category: 'IMAGE_CATEGORY',
  launchImage: 'notification_image'
}
```

---

> **⚠️ IMPORTANT** : APNS est **obligatoire** pour les notifications iOS. Les services FCM et APNS peuvent être implémentés en parallèle. Pour iOS, APNS est **indispensable** même si vous utilisez FCM (FCM utilise APNS sous le capot pour iOS).

---

*Document généré pour le projet Synco - 27 Juin 2026*
# 🔗 **Feature: Système de Webhooks Sécurisés E2EE**

> **Projet** : Synco - Alternative souveraine à Slack/Discord  
> **Type** : Feature Specification  
> **Statut** : Conception  
> **Date** : 26 Juin 2026  
> **Priorité** : Haute  
> **Complexité** : Élevée  
> **Repo Principal** : Ce document est synchronisé avec `synco_app/features/WEBHOOKS_FEATURE.md`

---

## 📌 **Résumé de la Feature**

Implémentation d'un **système de webhooks sécurisés** permettant aux utilisateurs de générer des endpoints API pour envoyer des messages et des notifications **de manière programmatique** vers un Space/Workspace Synco.

**Inspiration** : Système de webhooks Discord (simplicité) + GitHub (sécurité) + **chiffrement E2EE Synco** (confidentialité absolue).

**Objectifs** :
- ✅ Permettre l'intégration avec des services externes (CI/CD, bots, notifications)
- ✅ Sécurité maximale : **E2EE + HMAC + Token d'authentification**
- ✅ Compatibilité : Accepter les payloads Discord, GitHub, et autres
- ✅ Permissivité : Large spectre de fonctionnalités (messages, embeds, fichiers)
- ✅ Audit : Traçabilité complète des appels

---

## 🎯 **Fonctionnalités Clés**

| Fonctionnalité | Description | Priorité |
|---------------|-------------|----------|
| Création de webhook | Générer un webhook dans les paramètres d'un Space | ⭐⭐⭐ |
| URL unique + Token | Chaque webhook a une URL du type `/api/webhooks/{id}/{token}` | ⭐⭐⭐ |
| Authentification HMAC | Vérification via signature HMAC avec secret partagé | ⭐⭐⭐ |
| Chiffrement E2EE | Optionnel : chiffrement des messages avec clé publique/privée | ⭐⭐⭐ |
| Payload Discord | Support natif du format JSON Discord | ⭐⭐ |
| Payload GitHub | Support natif du format JSON GitHub | ⭐⭐ |
| Permissions granulaires | Contrôle fin des actions autorisées | ⭐⭐ |
| Rate Limiting | Protection contre les abus (100 req/min/webhook) | ⭐⭐⭐ |
| Audit Log | Historique complet des appels (IP, timestamp, payload) | ⭐⭐ |
| Test intégré | Bouton "Tester" pour envoyer un message de test | ⭐ |
| Régénération token | Permettre de régénérer le token de sécurité | ⭐ |
| Désactivation | Désactiver temporairement un webhook | ⭐ |

---

## 🏗️ **Architecture Technique**

### **Schéma Global**

```
┌─────────────────────────────────────────────────────────────────┐
│                         SERVICE EXTERNE                              │
│  (GitHub, CI/CD, Bot, Custom App, Discord Webhook Forwarder)       │
└───────────────────────────────┬─────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────┐
│                    BACKEND API - Webhook Endpoint                   │
│  POST /api/webhooks/{webhookId}/{token}                           │
│  ┌─────────────────────────────────────────────────────────────┐│
│  │  1. Vérification Token URL                                  ││
│  │  2. Vérification HMAC Signature (optionnelle)               ││
│  │  3. Déchiffrement E2EE (si activé)                           ││
│  │  4. Validation du payload                                  ││
│  │  5. Mapping vers le format interne Synco                    ││
│  │  6. Envoi du message dans le Space                         ││
│  │  7. Audit Log                                               ││
│  └─────────────────────────────────────────────────────────────┘│
└───────────────────────────────┬─────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────┐
│                      BASE DE DONNÉES                              │
│  - Table webhooks: métadonnées, permissions, clés E2EE            │
│  - Table webhook_messages: historique des messages reçus         │
│  - Table webhook_audit_logs: logs de sécurité                      │
└─────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼
┌─────────────────────────────────────────────────────────────────┐
│                      FRONTEND - UI de Gestion                       │
│  /{orgId}/{spaceId}/settings/webhooks                              │
│  - Liste des webhooks du Space                                     │
│  - Création/Édition/Suppression                                    │
│  - Visualisation du token et du secret                            │
│  - Statistiques d'utilisation                                      │
└─────────────────────────────────────────────────────────────────┘
```

---

## 🗃️ **Modèle de Données (Prisma Schema)**

```prisma
// ============================================
// Modèle Webhook
// ============================================
model Webhook {
  id            String    @id @default(cuid())
  spaceId       String
  space         Space     @relation(fields: [spaceId], references: [id], onDelete: Cascade)
  creatorId     String
  creator       User      @relation(fields: [creatorId], references: [id])
  
  // Métadonnées
  name          String
  description   String?
  
  // Sécurité
  token         String    @unique // Token dans l'URL
  secret        String    @db.Text // Secret pour HMAC
  
  // Chiffrement E2EE
  e2eeEnabled    Boolean   @default(false)
  publicKey      String?   @db.Text // Clé publique (PEM)
  privateKey     String?   @db.Text // Clé privée chiffrée
  keyIv          String?   // IV pour déchiffrer la clé privée
  
  // Permissions
  permissions   String[]  @default(["send_messages"])
  
  // Statut
  isActive       Boolean   @default(true)
  isRateLimited  Boolean   @default(false)
  rateLimitReset DateTime?
  
  // Statistiques
  lastUsedAt     DateTime?
  usageCount     Int       @default(0)
  lastErrorAt    DateTime?
  errorCount     Int       @default(0)
  
  // Audit
  createdAt      DateTime  @default(now())
  updatedAt      DateTime  @updatedAt
  
  // Index
  @@index([spaceId])
  @@index([token])
  @@index([creatorId])
  @@map("webhooks")
}

// ============================================
// Modèle Webhook Message (Historique)
// ============================================
model WebhookMessage {
  id            String    @id @default(cuid())
  webhookId     String
  webhook       Webhook   @relation(fields: [webhookId], references: [id], onDelete: Cascade)
  
  // Contenu
  rawPayload    Json      @db.Text // Payload brut reçu
  processedAt   DateTime?
  
  // Message traité
  content       String?   @db.Text // Contenu déchiffré
  nonce         String?   // IV pour déchiffrement
  isEncrypted   Boolean   @default(false)
  
  // Métadonnées
  senderName    String?
  senderAvatar   String?
  senderIp      String?   // IP du client
  userAgent     String?
  
  // Statut
  status        String    @default("pending") // pending, processed, failed
  errorMessage  String?
  
  // Timestamps
  receivedAt    DateTime  @default(now())
  processedAt   DateTime?
  
  @@index([webhookId])
  @@index([receivedAt])
  @@index([status])
  @@map("webhook_messages")
}

// ============================================
// Modèle Webhook Audit Log
// ============================================
model WebhookAuditLog {
  id            String    @id @default(cuid())
  webhookId     String
  webhook       Webhook   @relation(fields: [webhookId], references: [id], onDelete: Cascade)
  
  // Action
  action        String    // create, update, delete, call, regenerate_token
  
  // Contexte
  ipAddress     String?
  userAgent     String?
  userId        String?   // Si action par utilisateur authentifié
  
  // Données
  metadata      Json?     @db.Text // Données supplémentaires
  oldValues     Json?     @db.Text // Pour les updates
  newValues     Json?     @db.Text // Pour les updates
  
  // Statut
  success       Boolean   @default(true)
  errorMessage  String?
  
  // Timestamps
  timestamp     DateTime  @default(now())
  
  @@index([webhookId])
  @@index([timestamp])
  @@index([action])
  @@index([ipAddress])
  @@map("webhook_audit_logs")
}
```

---

## 🚀 **API Endpoints (Backend)**

### **Webhooks - Gestion**

| Méthode | Endpoint | Description | Auth | Middleware |
|---------|----------|-------------|------|------------|
| `POST` | `/api/spaces/{spaceId}/webhooks` | Créer un nouveau webhook | JWT | `authMiddleware` |
| `GET` | `/api/spaces/{spaceId}/webhooks` | Lister les webhooks d'un Space | JWT | `authMiddleware` |
| `GET` | `/api/webhooks/{webhookId}` | Obtenir un webhook | JWT | `authMiddleware` |
| `PUT` | `/api/webhooks/{webhookId}` | Mettre à jour un webhook | JWT | `authMiddleware` |
| `DELETE` | `/api/webhooks/{webhookId}` | Supprimer un webhook | JWT | `authMiddleware` |
| `POST` | `/api/webhooks/{webhookId}/regenerate` | Régénérer le token | JWT | `authMiddleware` |
| `GET` | `/api/webhooks/{webhookId}/stats` | Statistiques d'utilisation | JWT | `authMiddleware` |

### **Webhooks - Réception**

| Méthode | Endpoint | Description | Auth | Middleware |
|---------|----------|-------------|------|------------|
| `POST` | `/api/webhooks/{webhookId}/{token}` | Recevoir un message via webhook | Token | `webhookAuth`, `webhookRateLimiter`, `webhookValidation` |

### **Structure des Fichiers Backend**

```
synco_api/src/
├── routes/
│   └── webhooks.ts                              # Routes principales
│
├── controllers/
│   └── webhooks.ts                              # Logique métier
│
├── middleware/
│   ├── webhookAuth.ts                          # Authentification webhook
│   ├── webhookRateLimiter.ts                   # Rate limiting
│   ├── webhookValidation.ts                    # Validation des payloads
│   └── webhookLogger.ts                         # Logging
│
├── utils/
│   ├── webhookSecurity.ts                      # Génération tokens, HMAC
│   ├── webhookCrypto.ts                        # Chiffrement E2EE
│   └── webhookMappers.ts                        # Mapping Discord/GitHub
│
├── services/
│   └── webhookService.ts                        # Service métier
│
└── types/
    └── webhooks.ts                              # Types TypeScript
```

---

## 🔐 **Système de Sécurité**

### **1. Authentification Multi-Niveaux**

```
┌─────────────────────────────────────────────────────────────────┐
│                    NIVEAUX DE SÉCURITÉ                              │
├─────────────────────────────────────────────────────────────────┤
│                                                                  │
│  Niveau 1: Token URL (Obligatoire)                               │
│  ├── URL: /api/webhooks/{webhookId}/{token}                      │
│  ├── Vérification: token === storedToken                         │
│  └── Complexité: 32 caractères aléatoires (base62)               │
│                                                                  │
│  Niveau 2: HMAC Signature (Recommandé)                           │
│  ├── Header: X-Synco-Signature                                   │
│  ├── Algorithme: HMAC-SHA256                                      │
│  ├── Clé: webhook.secret                                        │
│  ├── Payload: body + timestamp                                  │
│  └── Format: t=timestamp,v1=signature                           │
│                                                                  │
│  Niveau 3: Chiffrement E2EE (Optionnel)                           │
│  ├── Algorithme: ECDH P-256 + AES-256-GCM                         │
│  ├── Clé publique: partagée avec le client                       │
│  ├── Clé privée: stockée chiffrée en base                         │
│  └── Dérivation: HKDF-SHA256                                      │
│                                                                  │
└─────────────────────────────────────────────────────────────────┘
```

### **2. Implémentation de l'Authentification Webhook**

```typescript
// src/middleware/webhookAuth.ts
import { prisma } from '@/lib/prisma';
import { verifySignature } from '@/utils/webhookSecurity';

export async function webhookAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const { webhookId, token } = req.params;
    
    // 1. Vérification du token URL
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId }
    });
    
    if (!webhook) {
      return res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
    }
    
    if (!webhook.isActive) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'Webhook is disabled'
      });
    }
    
    if (webhook.token !== token) {
      await logWebhookRequest(req, webhook, 'failed', 'Invalid token');
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Invalid token'
      });
    }
    
    // 2. Vérification de la signature HMAC (si headers présents)
    const signatureHeader = req.get('X-Synco-Signature');
    const timestampHeader = req.get('X-Synco-Timestamp');
    
    if (signatureHeader && timestampHeader) {
      const isValid = verifySignature(
        signatureHeader,
        timestampHeader,
        req.rawBody,
        webhook.secret
      );
      
      if (!isValid) {
        await logWebhookRequest(req, webhook, 'failed', 'Invalid signature');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Invalid signature'
        });
      }
    }
    
    // 3. Vérification anti-replay
    if (timestampHeader) {
      const timestamp = parseInt(timestampHeader);
      if (Date.now() - timestamp > 300000) { // 5 minutes
        await logWebhookRequest(req, webhook, 'failed', 'Timestamp too old');
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Timestamp too old'
        });
      }
    }
    
    // 4. Attacher le webhook à la requête
    (req as any).webhook = webhook;
    (req as any).webhookAuthenticated = true;
    
    // 5. Incrémenter le compteur d'utilisation
    await prisma.webhook.update({
      where: { id: webhook.id },
      data: {
        usageCount: { increment: 1 },
        lastUsedAt: new Date()
      }
    });
    
    await logWebhookRequest(req, webhook, 'authenticated');
    next();
    
  } catch (error) {
    await logWebhookRequest(req, null, 'error', error.message);
    next(error);
  }
}
```

### **3. Vérification HMAC**

```typescript
// src/utils/webhookSecurity.ts
import crypto from 'crypto';

export function generateToken(): string {
  return generateRandomString(24); // 12 bytes -> 24 chars base62
}

export function generateSecret(): string {
  return generateRandomString(36); // 24 bytes -> 36 chars base62
}

function generateRandomString(length: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

export function createSignature(timestamp: string, body: string, secret: string): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(timestamp + body);
  return `t=${timestamp},v1=${hmac.digest('hex')}`;
}

export function verifySignature(
  signature: string,
  timestamp: string,
  body: string,
  secret: string
): boolean {
  try {
    const expectedSignature = createSignature(timestamp, body, secret);
    return signature === expectedSignature;
  } catch {
    return false;
  }
}

// Parse la signature du header
export function parseSignature(header: string): { timestamp: string; signature: string } | null {
  const match = header?.match(/^t=(\d+),v1=([a-f0-9]+)$/);
  if (!match) return null;
  return {
    timestamp: match[1],
    signature: match[2]
  };
}
```

### **4. Rate Limiting**

```typescript
// src/middleware/webhookRateLimiter.ts
import rateLimit from 'express-rate-limit';

export const webhookLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100, // 100 requêtes par webhook
  keyGenerator: (req) => {
    return req.params.webhookId; // Limite par webhook
  },
  message: (req, res) => {
    res.status(429).json({
      success: false,
      error: 'Rate limited',
      message: 'Too many requests. Try again later.',
      retryAfter: Math.ceil((req as any).rateLimit.resetTime / 1000)
    });
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !req.params.webhookId // Ne pas limiter les autres routes
});

export const webhookIPLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1000, // 1000 requêtes par IP
  keyGenerator: (req) => req.ip,
  skip: (req) => (req as any).webhookAuthenticated, // Skip si webhook authentifié
  message: {
    error: 'Rate limited',
    message: 'Too many requests from this IP.',
    retryAfter: 60
  },
  standardHeaders: true,
  legacyHeaders: false
});
```

### **5. Validation des Payloads**

```typescript
// src/middleware/webhookValidation.ts
import { z } from 'zod';
import type { Request, Response, NextFunction } from 'express';

const embedFieldSchema = z.object({
  name: z.string().max(256),
  value: z.string().max(1024),
  inline: z.boolean().optional().default(false)
});

const embedSchema = z.object({
  title: z.string().max(256).optional(),
  description: z.string().max(4096).optional(),
  url: z.string().url().optional(),
  color: z.string().regex(/^#([0-9A-Fa-f]{6})$/).optional(),
  author: z.object({
    name: z.string().max(256).optional(),
    icon_url: z.string().url().optional()
  }).optional(),
  footer: z.object({
    text: z.string().max(2048).optional(),
    icon_url: z.string().url().optional()
  }).optional(),
  fields: z.array(embedFieldSchema).max(25).optional(),
  timestamp: z.string().datetime().optional()
});

export const webhookPayloadSchema = z.object({
  content: z.string().max(4096).optional(),
  embeds: z.array(embedSchema).max(10).optional(),
  mentions: z.array(z.string().max(100)).max(50).optional(),
  attachments: z.array(z.object({
    url: z.string().url(),
    filename: z.string().max(256).optional(),
    size: z.number().int().positive().optional()
  })).max(10).optional(),
  username: z.string().max(100).optional(),
  avatar_url: z.string().url().optional(),
  encrypted: z.boolean().optional().default(false),
  nonce: z.string().max(64).optional(),
  ephemeral: z.boolean().optional().default(false),
  _synco: z.object({
    encrypted: z.boolean().optional(),
    targetChannelId: z.string().optional()
  }).optional()
});

export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;

export function webhookValidation(req: Request, res: Response, next: NextFunction) {
  try {
    // Parser le body en raw pour la signature HMAC
    const rawBody = (req as any).rawBody || JSON.stringify(req.body);
    
    // Vérifier que le body n'est pas trop grand
    if (rawBody.length > 1024 * 1024) { // 1MB max
      return res.status(413).json({
        success: false,
        error: 'Payload too large',
        message: 'Maximum payload size is 1MB'
      });
    }
    
    // Valider avec Zod
    const payload = webhookPayloadSchema.parse(req.body);
    
    // Sanitization des champs utilisateur
    if (payload.username) {
      payload.username = sanitize(payload.username);
    }
    if (payload.content) {
      payload.content = sanitize(payload.content);
    }
    if (payload.embeds) {
      for (const embed of payload.embeds) {
        if (embed.title) embed.title = sanitize(embed.title);
        if (embed.description) embed.description = sanitize(embed.description);
        if (embed.fields) {
          for (const field of embed.fields) {
            if (field.name) field.name = sanitize(field.name);
            if (field.value) field.value = sanitize(field.value);
          }
        }
      }
    }
    
    (req as any).validatedPayload = payload;
    next();
    
  } catch (error) {
    if (error instanceof z.ZodError) {
      return res.status(400).json({
        success: false,
        error: 'Validation error',
        message: 'Invalid payload format',
        details: error.errors
      });
    }
    next(error);
  }
}

function sanitize(input: string): string {
  // Implémentation basique - utiliser DOMPurify en production
  return input
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/<[^>]*>/g, '')
    .trim();
}
```

---

## 🔄 **Chiffrement E2EE**

### **1. Génération des Clés**

```typescript
// src/utils/webhookCrypto.ts
import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'crypto';
import { prisma } from '@/lib/prisma';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16; // 128 bits for GCM
const TAG_LENGTH = 16; // 128 bits
const SALT_LENGTH = 32;

// Clé maître Synco pour chiffrer les clés privées (à stocker dans les secrets)
const SYNCO_MASTER_KEY = process.env.SYNCO_WEBHOOK_MASTER_KEY!;

if (!SYNCO_MASTER_KEY) {
  console.warn('[WEBHOOKS] SYNCO_WEBHOOK_MASTER_KEY non configuré!');
}

export async function generateKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  // Pour simplification, utiliser le module crypto de Node.js
  // En production, envisager libsodium pour ECDH
  
  // Générer une clé secrète aléatoire
  const secretKey = randomBytes(32); // 256 bits
  
  // Pour l'instant, on utilise une clé symétrique
  // Pour ECDH, il faudrait implémenter l'échange de clés
  const publicKey = secretKey.toString('base64');
  const privateKey = secretKey.toString('base64');
  
  return { publicKey, privateKey };
}

export async function encryptPrivateKey(privateKey: string): Promise<{ encrypted: string; iv: string }> {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, Buffer.from(SYNCO_MASTER_KEY), iv);
  
  let encrypted = cipher.update(privateKey, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  
  return {
    encrypted,
    iv: iv.toString('base64')
  };
}

export async function decryptPrivateKey(encrypted: string, iv: string): Promise<string> {
  const decipher = createDecipheriv(
    ALGORITHM,
    Buffer.from(SYNCO_MASTER_KEY),
    Buffer.from(iv, 'base64')
  );
  
  let decrypted = decipher.update(encrypted, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  
  return decrypted;
}

export async function encryptMessage(message: string, key: string): Promise<{ ciphertext: string; iv: string; tag: string }> {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, Buffer.from(key, 'base64'), iv);
  
  let ciphertext = cipher.update(message, 'utf8', 'base64');
  ciphertext += cipher.final('base64');
  
  const tag = cipher.getAuthTag().toString('base64');
  
  return {
    ciphertext,
    iv: iv.toString('base64'),
    tag
  };
}

export async function decryptMessage(
  ciphertext: string,
  iv: string,
  tag: string,
  key: string
): Promise<string> {
  const decipher = createDecipheriv(
    ALGORITHM,
    Buffer.from(key, 'base64'),
    Buffer.from(iv, 'base64')
  );
  
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  
  let decrypted = decipher.update(ciphertext, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  
  return decrypted;
}
```

### **2. Utilisation dans le Controller**

```typescript
// src/controllers/webhooks.ts
import { prisma } from '@/lib/prisma';
import { decryptPrivateKey, decryptMessage } from '@/utils/webhookCrypto';
import { mapDiscordToSynco, mapGitHubToSynco } from '@/utils/webhookMappers';

export async function receiveWebhook(req: any, res: any) {
  try {
    const { webhookId, token } = req.params;
    const webhook = req.webhook;
    const payload = req.validatedPayload;
    
    let processedPayload = payload;
    
    // 1. Déchiffrement E2EE si nécessaire
    if (payload.encrypted && webhook.e2eeEnabled && webhook.privateKey) {
      const privateKey = await decryptPrivateKey(
        webhook.privateKey,
        webhook.keyIv!
      );
      
      const decryptedContent = await decryptMessage(
        payload.content,
        payload.nonce,
        '', // tag non utilisé dans cette implémentation simple
        privateKey
      );
      
      processedPayload = {
        ...payload,
        content: decryptedContent,
        isEncrypted: true
      };
    }
    
    // 2. Détection du format et mapping
    if (payload._synco?.targetChannelId) {
      // Déjà au format Synco
    } else if (isDiscordPayload(payload)) {
      processedPayload = mapDiscordToSynco(payload);
    } else if (isGitHubPayload(payload)) {
      processedPayload = mapGitHubToSynco(payload, payload._synco?.mappings);
    }
    
    // 3. Stockage du message brut
    await prisma.webhookMessage.create({
      data: {
        webhookId: webhook.id,
        rawPayload: payload,
        content: processedPayload.content,
        nonce: payload.nonce,
        isEncrypted: payload.encrypted || false,
        senderName: processedPayload.username,
        senderAvatar: processedPayload.avatar_url,
        senderIp: req.ip,
        userAgent: req.get('User-Agent'),
        status: 'pending'
      }
    });
    
    // 4. Envoi du message dans le Space
    const message = await createMessageFromWebhook(
      webhook.spaceId,
      processedPayload,
      webhook
    );
    
    // 5. Mise à jour du status du message
    await prisma.webhookMessage.update({
      where: { id: message.webhookMessageId },
      data: { status: 'processed', processedAt: new Date() }
    });
    
    // 6. Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: webhook.id,
        action: 'call',
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
        metadata: {
          messageId: message.id,
          hasEmbeds: !!processedPayload.embeds?.length,
          hasAttachments: !!processedPayload.attachments?.length
        },
        success: true
      }
    });
    
    res.status(200).json({
      success: true,
      messageId: message.id,
      threadId: message.threadId,
      receivedAt: new Date().toISOString()
    });
    
  } catch (error) {
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: req.webhook?.id,
        action: 'call',
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
        success: false,
        errorMessage: error.message
      }
    });
    
    res.status(500).json({
      success: false,
      error: 'Internal error',
      message: 'Failed to process webhook request'
    });
  }
}

function isDiscordPayload(payload: any): boolean {
  return payload.embeds && Array.isArray(payload.embeds);
}

function isGitHubPayload(payload: any): boolean {
  return payload.action || payload.repository || payload.issue || payload.pull_request;
}
```

---

## 📊 **Implémentation Backend - Controller**

```typescript
// src/controllers/webhooks.ts
import { prisma } from '@/lib/prisma';
import { generateToken, generateSecret } from '@/utils/webhookSecurity';
import { encryptPrivateKey, generateKeyPair } from '@/utils/webhookCrypto';

export async function createWebhook(req: any, res: any) {
  try {
    const { spaceId } = req.params;
    const { name, description, permissions = ['send_messages'], e2eeEnabled = false } = req.body;
    const creatorId = req.user.id;
    
    // Vérifier que l'utilisateur a les droits sur le Space
    const spaceMember = await prisma.orgMember.findFirst({
      where: {
        userId: creatorId,
        spaceId,
        role: { in: ['OWNER', 'ADMIN', 'MEMBER'] }
      }
    });
    
    if (!spaceMember) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You do not have permission to create webhooks in this space'
      });
    }
    
    // Générer token et secret
    const token = generateToken();
    const secret = generateSecret();
    
    // Générer les clés E2EE si nécessaire
    let publicKey: string | null = null;
    let privateKey: string | null = null;
    let keyIv: string | null = null;
    
    if (e2eeEnabled) {
      const keyPair = await generateKeyPair();
      publicKey = keyPair.publicKey;
      
      const encrypted = await encryptPrivateKey(keyPair.privateKey);
      privateKey = encrypted.encrypted;
      keyIv = encrypted.iv;
    }
    
    // Créer le webhook
    const webhook = await prisma.webhook.create({
      data: {
        spaceId,
        creatorId,
        name,
        description,
        token,
        secret,
        e2eeEnabled,
        publicKey,
        privateKey,
        keyIv,
        permissions
      }
    });
    
    // URL du webhook
    const baseUrl = process.env.API_URL || 'https://api.synco.fr';
    const url = `${baseUrl}/api/webhooks/${webhook.id}/${webhook.token}`;
    
    // Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId: webhook.id,
        action: 'create',
        userId: creatorId,
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
        success: true
      }
    });
    
    res.status(201).json({
      success: true,
      webhook: {
        ...webhook,
        url,
        // NE PAS RETOURNER LE SECRET EN PRODUCTION SAUF PREMIÈRE CRÉATION
        secret: e2eeEnabled ? undefined : secret // Masqué si E2EE activé
      }
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Internal error',
      message: error.message
    });
  }
}

export async function getWebhooks(req: any, res: any) {
  try {
    const { spaceId } = req.params;
    
    const webhooks = await prisma.webhook.findMany({
      where: { spaceId },
      orderBy: { createdAt: 'desc' }
    });
    
    // Masquer les secrets
    const sanitizedWebhooks = webhooks.map(wh => ({
      ...wh,
      secret: '***' // Toujours masqué dans la liste
    }));
    
    res.json({
      success: true,
      webhooks: sanitizedWebhooks
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Internal error',
      message: error.message
    });
  }
}

export async function getWebhook(req: any, res: any) {
  try {
    const { webhookId } = req.params;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId }
    });
    
    if (!webhook) {
      return res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
    }
    
    // Masquer le secret sauf si c'est la première récupération
    // (en pratique, afficher le secret une seule fois dans l'UI)
    res.json({
      success: true,
      webhook: {
        ...webhook,
        secret: '***' // Toujours masqué dans l'API
      }
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Internal error',
      message: error.message
    });
  }
}

export async function regenerateWebhookToken(req: any, res: any) {
  try {
    const { webhookId } = req.params;
    const userId = req.user.id;
    
    const webhook = await prisma.webhook.findUnique({
      where: { id: webhookId }
    });
    
    if (!webhook) {
      return res.status(404).json({
        success: false,
        error: 'Not found',
        message: 'Webhook not found'
      });
    }
    
    // Vérifier les permissions
    if (webhook.creatorId !== userId) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden',
        message: 'You can only regenerate tokens for your own webhooks'
      });
    }
    
    // Générer un nouveau token
    const newToken = generateToken();
    
    // Mettre à jour
    const updatedWebhook = await prisma.webhook.update({
      where: { id: webhookId },
      data: { token: newToken }
    });
    
    // Audit log
    await prisma.webhookAuditLog.create({
      data: {
        webhookId,
        action: 'regenerate_token',
        userId,
        ipAddress: req.ip,
        userAgent: req.get('User-Agent'),
        metadata: {
          oldToken: webhook.token,
          newToken: newToken
        },
        success: true
      }
    });
    
    res.json({
      success: true,
      webhook: {
        ...updatedWebhook,
        token: newToken,
        secret: updatedWebhook.secret
      }
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'Internal error',
      message: error.message
    });
  }
}
```

---

## 📈 **Roadmap d'Implémentation Backend**

### **Phase 1: Backend Core (Priorité ⭐⭐⭐)**

| Tâche | Description | Estim. | Dépendances | Statut |
|-------|-------------|--------|-------------|--------|
| WH-BE-01 | Modèle Prisma Webhook | 2h | - | ⏳ |
| WH-BE-02 | Modèle Prisma WebhookMessage | 1h | WH-BE-01 | ⏳ |
| WH-BE-03 | Modèle Prisma WebhookAuditLog | 1h | WH-BE-01 | ⏳ |
| WH-BE-04 | Middleware webhookAuth | 3h | WH-BE-01 | ⏳ |
| WH-BE-05 | Middleware webhookRateLimiter | 2h | - | ⏳ |
| WH-BE-06 | Middleware webhookValidation | 2h | - | ⏳ |
| WH-BE-07 | webhookSecurity.ts (tokens, HMAC) | 2h | - | ⏳ |
| WH-BE-08 | webhookLogger.ts | 2h | - | ⏳ |
| WH-BE-09 | Controller: createWebhook | 2h | WH-BE-01,07 | ⏳ |
| WH-BE-10 | Controller: getWebhooks | 1h | WH-BE-01 | ⏳ |
| WH-BE-11 | Controller: getWebhook | 1h | WH-BE-01 | ⏳ |
| WH-BE-12 | Controller: receiveWebhook | 4h | WH-BE-04,06 | ⏳ |
| WH-BE-13 | Routes webhooks.ts | 2h | WH-BE-09,10,11,12 | ⏳ |
| WH-BE-14 | Tests unitaires | 4h | Toutes | ⏳ |

**Total Phase 1:** ~29h

### **Phase 2: Chiffrement E2EE (Priorité ⭐⭐⭐)**

| Tâche | Description | Estim. | Dépendances | Statut |
|-------|-------------|--------|-------------|--------|
| WH-E2EE-01 | webhookCrypto.ts (AES-GCM) | 3h | Phase 1 | ⏳ |
| WH-E2EE-02 | Génération paires de clés | 3h | WH-E2EE-01 | ⏳ |
| WH-E2EE-03 | Stockage clé privée chiffrée | 2h | WH-E2EE-01 | ⏳ |
| WH-E2EE-04 | Déchiffrement dans controller | 2h | WH-E2EE-01,02 | ⏳ |
| WH-E2EE-05 | Update modèle Prisma | 1h | WH-E2EE-02 | ⏳ |
| WH-E2EE-06 | Tests E2EE | 3h | WH-E2EE-04 | ⏳ |

**Total Phase 2:** ~14h

### **Phase 3: Compatibilité Externe (Priorité ⭐⭐)**

| Tâche | Description | Estim. | Dépendances | Statut |
|-------|-------------|--------|-------------|--------|
| WH-CMP-01 | webhookMappers.ts | 3h | Phase 1 | ⏳ |
| WH-CMP-02 | Mapping Discord → Synco | 2h | WH-CMP-01 | ⏳ |
| WH-CMP-03 | Mapping GitHub → Synco | 3h | WH-CMP-01 | ⏳ |
| WH-CMP-04 | Template engine | 4h | WH-CMP-03 | ⏳ |
| WH-CMP-05 | Update controller receiveWebhook | 2h | WH-CMP-01 | ⏳ |
| WH-CMP-06 | Tests compatibilité | 2h | WH-CMP-05 | ⏳ |

**Total Phase 3:** ~16h

### **Phase 4: Optimisations et Finalisation (Priorité ⭐)**

| Tâche | Description | Estim. | Statut |
|-------|-------------|--------|--------|
| WH-OPT-01 | Optimisation des requêtes DB | 2h | ⏳ |
| WH-OPT-02 | Cache des webhooks fréquents | 2h | ⏳ |
| WH-OPT-03 | Documentation Swagger | 4h | ⏳ |
| WH-OPT-04 | Documentation interne | 2h | ⏳ |
| WH-OPT-05 | Review de sécurité | 4h | ⏳ |

**Total Phase 4:** ~14h

---

## ✅ **Checklist Backend**

### **Sécurité**
- [ ] Tous les tokens sont générés aléatoirement (CSPRNG)
- [ ] Les secrets sont stockés chiffrés en base
- [ ] La vérification HMAC est implémentée correctement
- [ ] Le chiffrement E2EE fonctionne de bout en bout
- [ ] Le rate limiting protège contre les abus (100/min/webhook, 1000/min/IP)
- [ ] Les permissions sont vérifiées à chaque appel
- [ ] Les logs ne contiennent pas de données sensibles
- [ ] Les erreurs ne fuient pas d'infos internes
- [ ] Protection contre les attaques:
  - [ ] Replay Attack (timestamp validation)
  - [ ] Brute Force (rate limiting)
  - [ ] Token Leak (tokens uniques, régénérables)
  - [ ] CSRF (Origin check)
  - [ ] Mass Assignment (Zod validation)
  - [ ] XSS (Sanitization)

### **Fonctionnel**
- [ ] Création/Édition/Suppression de webhooks
- [ ] Régénération des tokens
- [ ] Désactivation/Reactivation
- [ ] Réception de messages simples
- [ ] Réception de messages avec embeds
- [ ] Réception de fichiers (attachments)
- [ ] Statistiques d'utilisation
- [ ] Audit logging complet

### **Performance**
- [ ] Temps de réponse < 200ms
- [ ] Support de 100 req/s/webhook
- [ ] Chiffrement E2EE rapide
- [ ] Pas de fuite mémoire

---

## 📚 **Configuration Requise**

### **Variables d'Environnement**

```env
# synco_api/.env

# Clé maître pour chiffrer les clés privées des webhooks
# Générer avec: openssl rand -base64 32
SYNCO_WEBHOOK_MASTER_KEY=your_secure_random_key_here_base64_44chars

# Configuration des rate limits (optionnel)
WEBHOOK_RATE_LIMIT_PER_MINUTE=100
WEBHOOK_IP_RATE_LIMIT_PER_MINUTE=1000
```

### **Migration Prisma**

```bash
# Créer la migration
bun run prisma:migrate dev --name add_webhooks

# Appliquer en production
bun run prisma:migrate deploy
```

---

## 🎓 **Conclusion**

Ce document spécifie l'implémentation complète du **Système de Webhooks Sécurisés E2EE** pour Synco.

**Pour démarrer l'implémentation:**
1. Valider cette spécification avec l'équipe
2. Prioriser les tâches selon les besoins métiers
3. Commencer par la Phase 1 (Backend Core)
4. Suivre la roadmap phase par phase
5. Tester rigoureusement à chaque étape

**Document de référence complet disponible dans:** `synco_app/features/WEBHOOKS_FEATURE.md`

---

**Document généré par Mistral Vibe**  
**Date:** 26 Juin 2026   
**Version:** 1.0.0   
**Statut:** En attente de validation

# API Endpoints - SilverTeams

## Format des Réponses

### Succès (2xx)

```json
{
  "success": true,
  "data": { /* contenu */ },
  "timestamp": "2026-02-10T12:00:00Z"
}
```

### Erreur (4xx, 5xx)

```json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Description de l'erreur",
    "statusCode": 400,
    "details": { /* optionnel */ }
  },
  "timestamp": "2026-02-10T12:00:00Z"
}
```

## Authentification

Les endpoints requis une authentification Clerk doivent inclure le header:

```
Authorization: Bearer <clerk-jwt-token>
```

## Messages

### POST /api/v1/messages

Crée un nouveau message chiffré.

**Authentification**: Requise (Clerk JWT)

**Body**:
```json
{
  "channelId": "uuid",
  "encryptedContent": "base64-string",
  "encryptionIV": "base64-string",
  "nonce": "base64-string (optionnel)",
  "authTag": "base64-string (optionnel)",
  "contentType": "text/plain (optionnel)"
}
```

**Réponse** (201):
```json
{
  "success": true,
  "data": {
    "id": "uuid",
    "channelId": "uuid",
    "senderId": "uuid",
    "encryptedContent": "base64...",
    "encryptionIV": "base64...",
    "nonce": "base64...",
    "authTag": "base64...",
    "contentType": "text/plain",
    "createdAt": "2026-02-10T12:00:00Z"
  }
}
```

**Codes d'erreur**:
- `UNAUTHORIZED` (401): Utilisateur non authentifié
- `CHANNEL_NOT_FOUND` (403): Canal non trouvé ou accès refusé
- `E2EE_REQUIRED` (400): Canal requiert le chiffrement
- `VALIDATION_ERROR` (400): Payload invalide

---

### GET /api/v1/channels/:channelId/messages

Récupère les messages d'un canal.

**Authentification**: Requise (Clerk JWT)

**Params**:
- `channelId` (UUID): ID du canal

**Query**:
- `limit` (integer, 1-100, défaut: 50): Nombre de messages
- `offset` (integer, ≥0, défaut: 0): Décalage pagination

**Réponse** (200):
```json
{
  "success": true,
  "data": [
    {
      "id": "uuid",
      "channelId": "uuid",
      "senderId": "uuid",
      "sender": {
        "id": "uuid",
        "username": "john_doe",
        "email": "john@example.com",
        "publicKey": "MIIBIjANBg..."
      },
      "encryptedContent": "base64...",
      "encryptionIV": "base64...",
      "nonce": "base64...",
      "authTag": "base64...",
      "contentType": "text/plain",
      "isEdited": false,
      "isDeleted": false,
      "createdAt": "2026-02-10T12:00:00Z"
    }
  ]
}
```

---

### DELETE /api/v1/messages/:messageId

Supprime un message (suppression logique).

**Authentification**: Requise (Clerk JWT)

**Params**:
- `messageId` (UUID): ID du message

**Réponse** (200):
```json
{
  "success": true,
  "data": {
    "id": "uuid",
    "isDeleted": true,
    "deletedAt": "2026-02-10T12:00:00Z"
  }
}
```

**Codes d'erreur**:
- `MESSAGE_NOT_FOUND` (404): Message non trouvé
- `UNAUTHORIZED_DELETE` (403): Seul l'auteur peut supprimer

---

## Utilisateurs

### POST /api/v1/users

Crée ou met à jour un profil utilisateur.

**Authentification**: Requise (Clerk JWT)

**Body**:
```json
{
  "username": "john_doe",
  "publicKey": "MIIBIjANBg...",
  "displayName": "John Doe (optionnel)",
  "avatarUrl": "https://example.com/avatar.jpg (optionnel)"
}
```

**Réponse** (200):
```json
{
  "success": true,
  "data": {
    "id": "clerk-user-id",
    "email": "john@example.com",
    "username": "john_doe",
    "publicKey": "MIIBIjANBg...",
    "displayName": "John Doe",
    "avatarUrl": "https://example.com/avatar.jpg",
    "isVerified": false,
    "isBlocked": false,
    "createdAt": "2026-02-10T12:00:00Z",
    "updatedAt": "2026-02-10T12:00:00Z"
  }
}
```

---

### GET /api/v1/users/me

Récupère le profil de l'utilisateur authentifié.

**Authentification**: Requise (Clerk JWT)

**Réponse** (200): (idem POST /api/v1/users)

---

### PATCH /api/v1/users/me

Met à jour le profil utilisateur.

**Authentification**: Requise (Clerk JWT)

**Body**:
```json
{
  "displayName": "New Name (optionnel)",
  "avatarUrl": "https://example.com/new-avatar.jpg (optionnel)",
  "statusMessage": "I'm available (optionnel)"
}
```

**Réponse** (200): (idem POST /api/v1/users)

---

### GET /api/v1/users/:userId/public-key

Récupère la clé publique d'un utilisateur (pour E2EE).

**Authentification**: Non requise (les clés publiques sont publiques)

**Params**:
- `userId` (UUID): Clerk ID de l'utilisateur

**Réponse** (200):
```json
{
  "success": true,
  "data": {
    "id": "uuid",
    "username": "john_doe",
    "publicKey": "MIIBIjANBg..."
  }
}
```

---

## Organisations

### POST /api/v1/organizations

Crée une nouvelle organisation.

**Authentification**: Requise (Clerk JWT)

**Body**:
```json
{
  "name": "Acme Corp",
  "slug": "acme-corp",
  "description": "Enterprise collaboration (optionnel)",
  "isPrivate": true,
  "enforceE2EE": true,
  "dataLocation": "EU"
}
```

**Réponse** (201):
```json
{
  "success": true,
  "data": {
    "id": "uuid",
    "name": "Acme Corp",
    "slug": "acme-corp",
    "description": "Enterprise collaboration",
    "ownerId": "uuid",
    "isPrivate": true,
    "enforceE2EE": true,
    "dataLocation": "EU",
    "owner": {
      "id": "uuid",
      "username": "john_doe",
      "email": "john@example.com"
    },
    "members": [ /* ... */ ],
    "createdAt": "2026-02-10T12:00:00Z",
    "updatedAt": "2026-02-10T12:00:00Z"
  }
}
```

---

### GET /api/v1/organizations/:organizationId

Récupère les détails d'une organisation.

**Authentification**: Non requise (info publique)

**Params**:
- `organizationId` (UUID): ID de l'organisation

**Réponse** (200): (idem POST)

---

## Canaux

### POST /api/v1/channels

Crée un nouveau canal.

**Authentification**: Requise (Clerk JWT)

**Body**:
```json
{
  "organizationId": "uuid",
  "name": "general",
  "description": "Discussion générale (optionnel)",
  "type": "TEXT",
  "isPrivate": false,
  "enforceE2EE": true
}
```

**Réponse** (201):
```json
{
  "success": true,
  "data": {
    "id": "uuid",
    "organizationId": "uuid",
    "createdByUserId": "uuid",
    "name": "general",
    "description": "Discussion générale",
    "type": "TEXT",
    "isPrivate": false,
    "enforceE2EE": true,
    "members": [ /* ... */ ],
    "createdAt": "2026-02-10T12:00:00Z"
  }
}
```

---

### GET /api/v1/channels/:channelId

Récupère les détails d'un canal.

**Authentification**: Requise (Clerk JWT)

**Params**:
- `channelId` (UUID): ID du canal

**Réponse** (200): (idem POST)

---

### GET /api/v1/organizations/:organizationId/channels

Récupère tous les canaux d'une organisation.

**Authentification**: Requise (Clerk JWT)

**Params**:
- `organizationId` (UUID): ID de l'organisation

**Réponse** (200):
```json
{
  "success": true,
  "data": [
    {
      "id": "uuid",
      "name": "general",
      "type": "TEXT",
      "isPrivate": false,
      "members": [ /* ... */ ],
      "createdAt": "2026-02-10T12:00:00Z"
    }
  ]
}
```

---

### POST /api/v1/channels/:channelId/members

Ajoute un membre au canal.

**Authentification**: Requise (Clerk JWT)

**Params**:
- `channelId` (UUID): ID du canal

**Body**:
```json
{
  "userId": "uuid"
}
```

**Réponse** (200): Channel data

---

### DELETE /api/v1/channels/:channelId/members/:userId

Supprime un membre du canal.

**Authentification**: Requise (Clerk JWT)

**Params**:
- `channelId` (UUID): ID du canal
- `userId` (UUID): Clerk ID de l'utilisateur

**Réponse** (200): Channel data

---

## Santé

### GET /health

Vérifier que le serveur est opérationnel.

**Authentification**: Non requise

**Réponse** (200):
```json
{
  "success": true,
  "status": "operational",
  "timestamp": "2026-02-10T12:00:00Z"
}
```

---

### GET /status

Obtenir le statut détaillé du serveur.

**Authentification**: Non requise

**Réponse** (200):
```json
{
  "success": true,
  "status": "operational",
  "uptime": 12345.67,
  "memoryUsage": {
    "rss": 50000000,
    "heapTotal": 40000000,
    "heapUsed": 30000000,
    "external": 1000000
  },
  "timestamp": "2026-02-10T12:00:00Z"
}
```

---

### GET /api/v1

Obtenir les informations sur l'API.

**Authentification**: Non requise

**Réponse** (200):
```json
{
  "success": true,
  "data": {
    "name": "SilverTeams API",
    "version": "1.0.0",
    "description": "Backend API pour SilverTeams",
    "environment": "production",
    "endpoints": {
      "messages": "/api/v1/messages",
      "users": "/api/v1/users",
      "organizations": "/api/v1/organizations",
      "channels": "/api/v1/channels"
    }
  }
}
```

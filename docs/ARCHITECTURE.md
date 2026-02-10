# Architecture SilverTeams API - Backend

## Vue d'ensemble

SilverTeams est un SaaS "Discord-like" professionnel et souverain avec support complet du chiffrement bout-à-bout (E2EE).

## Stack Technique

- **Runtime**: Node.js 18+
- **Langage**: TypeScript
- **Compilateur**: SWC (compilation rapide)
- **Framework Web**: Express.js
- **Base de Données**: PostgreSQL + Prisma ORM
- **Authentification**: Clerk
- **Communication Temps Réel**: Socket.io
- **Validation**: Zod
- **Sécurité**: Helmet, CORS

## Architecture des Dossiers

```
src/
├── controllers/      # Contrôleurs (couche présentation)
├── middlewares/      # Middlewares (auth, validation, erreurs, sécurité)
├── services/         # Services métier (logique applicative)
├── sockets/          # Gestion Socket.io pour temps réel
├── routes/           # Définition des routes API
├── types/            # Types et interfaces TypeScript
├── utils/            # Utilitaires (validation, crypto, etc.)
└── server.ts         # Point d'entrée principal
```

## Principes de Sécurité

### 1. **Chiffrement Bout-à-Bout (E2EE)**

- **Le serveur NE JAMAIS déchiffre les messages**
- Le client chiffre les messages AVANT envoi
- Le serveur stocke uniquement les payloads opaques chiffrés
- Les métadonnées (expéditeur, timestamp, IV, nonce) sont lisibles
- Les clés privées NE QUITTENT JAMAIS le client

### 2. **Authentification Clerk**

- JWT validation pour chaque requête
- Middleware Clerk extrait automatiquement `userId` et `sessionId`
- Pas de gestion de mots de passe côté SilverTeams

### 3. **Autorisation et Contrôle d'Accès**

- Vérification d'appartenance aux organisations/canaux
- Permissions granulaires par rôle (future)
- Suppression logique des messages (audit trail)

### 4. **Headers de Sécurité**

- Helmet pour les headers CSP, HSTS, X-Frame-Options, etc.
- CORS strictement configuré
- Rate limiting (à implémenter)

## Modèle de Données

### User
- `id` (Clerk ID)
- `email`, `username`, `publicKey`
- Métadonnées: displayName, avatarUrl, statusMessage
- Timestamps: createdAt, updatedAt

### Organization
- `id`, `name`, `slug`, `description`
- `ownerId`: Propriétaire
- `members`: Liste des utilisateurs
- Paramètres: `isPrivate`, `enforceE2EE`, `dataLocation` (souveraineté)

### Channel
- `id`, `name`, `description`, `type` (TEXT/VOICE/VIDEO)
- `organizationId`, `createdByUserId`
- `members`: Utilisateurs ayant accès
- `enforceE2EE`: Chiffrement obligatoire

### Message
- `id`, `channelId`, `senderId`
- `encryptedContent` (opaque, base64), `encryptionIV`, `nonce`, `authTag`
- Métadonnées: `contentType`, `isEdited`, `isDeleted`
- Timestamps: `createdAt`, `updatedAt`, `deletedAt`

## Routes API

### Utilisateurs

```
POST   /api/v1/users              # Créer/mettre à jour profil
GET    /api/v1/users/me           # Obtenir profil actuel
PATCH  /api/v1/users/me           # Mettre à jour profil
GET    /api/v1/users/:userId/public-key  # Récupérer clé publique
```

### Organisations

```
POST   /api/v1/organizations      # Créer organisation
GET    /api/v1/organizations/:id  # Obtenir détails
```

### Canaux

```
POST   /api/v1/channels                    # Créer canal
GET    /api/v1/channels/:id                # Obtenir détails
GET    /api/v1/organizations/:id/channels  # Lister canaux org
POST   /api/v1/channels/:id/members        # Ajouter membre
DELETE /api/v1/channels/:id/members/:userId # Retirer membre
```

### Messages

```
POST   /api/v1/messages                    # Créer message chiffré
GET    /api/v1/channels/:id/messages       # Lister messages (chiffrés)
DELETE /api/v1/messages/:id                # Supprimer message
```

### Santé

```
GET    /health                   # Health check
GET    /status                   # Statut serveur
GET    /api/v1                   # Info API
```

## Socket.io - Temps Réel

### Événements Client → Serveur

```typescript
// Rejoindre un canal
socket.emit('channel:join', { channelId: 'uuid' })

// Quitter un canal
socket.emit('channel:leave', { channelId: 'uuid' })

// Envoyer un message chiffré
socket.emit('message:send', {
  channelId: 'uuid',
  encryptedContent: 'base64...',
  encryptionIV: 'base64...',
  nonce?: 'base64...',
  authTag?: 'base64...',
  contentType?: 'text/plain'
})

// Indicateur de frappe
socket.emit('typing:start', { channelId: 'uuid' })
socket.emit('typing:stop', { channelId: 'uuid' })
```

### Événements Serveur → Client

```typescript
// Nouvel utilisateur a rejoint
socket.on('user:joined', { userId: 'uuid', timestamp: 'ISO8601' })

// Utilisateur a quitté
socket.on('user:left', { userId: 'uuid', timestamp: 'ISO8601' })

// Nouveau message
socket.on('message:new', {
  id: 'uuid',
  channelId: 'uuid',
  senderId: 'uuid',
  sender: { id, username, email, publicKey },
  encryptedContent: 'base64...',
  encryptionIV: 'base64...',
  nonce?: 'base64...',
  authTag?: 'base64...',
  createdAt: 'ISO8601'
})

// Utilisateur tape
socket.on('user:typing', { userId: 'uuid' })
socket.on('user:typing-stopped', { userId: 'uuid' })

// Erreur
socket.on('error', { code: 'ERROR_CODE', message: 'Description' })
```

## Installation et Démarrage

### Prérequis

- Node.js 18+
- PostgreSQL 12+
- Compte Clerk

### Installation

```bash
# Cloner le repository
git clone https://github.com/silverteams/api.git
cd silverteams_api

# Installer les dépendances
npm install

# Configurer les variables d'environnement
cp .env.example .env
# Éditer .env avec vos valeurs

# Initialiser la base de données
npx prisma migrate deploy

# Générer le client Prisma
npx prisma generate
```

### Démarrage

```bash
# Développement (avec hot-reload)
npm run dev

# Production
npm run build
npm run start

# Watch mode (compilation SWC)
npm run watch
```

## Variables d'Environnement

```env
NODE_ENV=development
PORT=3000
HOST=localhost

# Database
DATABASE_URL=postgresql://user:password@localhost:5432/silverteams

# Clerk
CLERK_SECRET_KEY=sk_...
CLERK_PUBLISHABLE_KEY=pk_...

# CORS
CORS_ORIGIN=http://localhost:3000

# Socket.io
SOCKET_IO_PING_INTERVAL=25000
SOCKET_IO_PING_TIMEOUT=20000
```

## Validation avec Zod

Tous les payloads sont validés avec Zod:

```typescript
const createMessageSchema = z.object({
  channelId: z.string().uuid(),
  encryptedContent: z.string().min(1).max(50000),
  encryptionIV: z.string().min(1).max(500),
  nonce: z.string().optional(),
  authTag: z.string().optional(),
  contentType: z.string().default("text/plain"),
});
```

## Gestion des Erreurs

Les erreurs retournent un format JSON standardisé:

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

## Performance et Optimisation

- **SWC**: Compilation 10-20x plus rapide que Babel/tsc
- **Prisma**: Requêtes optimisées, lazy loading
- **Socket.io**: Rooms par canal pour broadcast ciblé
- **Indexation DB**: Index sur `channelId`, `senderId`, `userId`

## Tests

```bash
npm run type-check  # Vérifier les types TypeScript
npm run lint        # Linter ESLint
npm run format      # Formater avec Prettier
```

## Déploiement

### Production Checklist

- [ ] Variables d'environnement sécurisées
- [ ] Database PostgreSQL configurée
- [ ] Clerk configuré en production
- [ ] CORS restrictif
- [ ] HTTPS forcé
- [ ] Rate limiting activé
- [ ] Logging centralisé
- [ ] Monitoring (Sentry, etc.)
- [ ] Backups réguliers

## Architecture Future

- [ ] Rate limiting par utilisateur
- [ ] WebRTC pour audio/vidéo
- [ ] Encryption de bout en bout pour les fichiers
- [ ] Recherche chiffrée
- [ ] Audit logging complet
- [ ] Analytics dans le respect de la vie privée
- [ ] Multi-region failover
- [ ] Cache distribué (Redis)

## Support et Contact

- Issues: [GitHub Issues](https://github.com/silverteams/api/issues)
- Docs: [API Documentation](./docs)
- Email: support@silverteams.io

## Licence

MIT - Voir LICENSE.md

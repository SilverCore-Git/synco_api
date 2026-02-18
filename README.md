# SilverTeams API

REST API backend pour SilverTeams - une plateforme de collaboration sécurisée avec support du chiffrement de bout en bout (E2EE).

## Stack Technique

- **Runtime**: Node.js
- **Langage**: TypeScript
- **Compilateur**: SWC
- **Framework**: Express.js
- **Base de données**: PostgreSQL (via Prisma ORM)
- **Authentification**: Clerk
- **Validation**: Zod

## Architecture

### Structure des fichiers

```
├── src/
│   ├── index.ts           # Point d'entrée principal
│   ├── routes/            # Routes API modulaires
│   │   ├── orgs.ts        # Routes /api/orgs
│   │   ├── spaces.ts      # Routes /api/spaces
│   │   └── messages.ts    # Routes /api/messages
│   ├── middleware/        # Middlewares Express
│   │   ├── auth.ts        # Authentification Clerk
│   │   └── validation.ts  # Validation Zod
│   ├── validators/        # Schémas Zod
│   │   └── index.ts
│   └── types/             # Interfaces TypeScript
│       └── index.ts
├── prisma/
│   └── schema.prisma      # Schéma de la base de données
└── dist/                  # Code compilé (généré)
```

## Installation

### Prérequis

- Node.js 18+
- PostgreSQL 14+

### Setup

```bash
# 1. Cloner le repo
git clone <repo-url>
cd silverteams_api

# 2. Installer les dépendances
npm install

# 3. Configurer les variables d'environnement
cp .env.example .env.local
# Éditer .env.local avec vos credentials

# 4. Initialiser la base de données Prisma
npm run prisma:generate
npm run prisma:push

# 5. Démarrer le serveur
npm run dev
```

## Utilisation

### Démarrage

```bash
# Développement (avec hot reload)
npm run dev

# Build
npm run build

# Production
npm start
```

### Gestion de la base de données

```bash
# Générer le client Prisma
npm run prisma:generate

# Créer et appliquer une migration
npm run prisma:migrate

# Appliquer les changements de schéma
npm run prisma:push

# Ouvrir Prisma Studio (GUI)
npm run prisma:studio
```

## API Routes

### Organizations (`/api/orgs`)

- `GET /:orgId` - Récupérer une organisation avec sa structure home
- `POST /` - Créer une nouvelle organisation
- `PATCH /:orgId` - Mettre à jour une organisation
- `PATCH /:orgId/stats` - Mettre à jour les statistiques
- `PATCH /:orgId/config` - Mettre à jour la configuration
- `DELETE /:orgId` - Supprimer une organisation

### WorkSpaces (`/api/spaces`)

- `GET /:spaceId` - Récupérer un espace de travail
- `GET /org/:orgId` - Lister tous les espaces d'une organisation
- `POST /org/:orgId` - Créer un nouvel espace
- `PATCH /:spaceId` - Mettre à jour un espace
- `DELETE /:spaceId` - Supprimer un espace

### Messages (`/api/messages` et `/api/threads/:threadId`)

- `GET /:threadId` - Récupérer l'historique des messages (paginated)
- `POST /` - Envoyer un nouveau message
- `GET /message/:messageId` - Récupérer un message
- `PATCH /message/:messageId` - Modifier un message
- `DELETE /message/:messageId` - Supprimer un message

## Authentification

Toutes les routes `/api/*` sont protégées par le middleware Clerk. Une authentification valide est requise.

### Headers requis

```
Authorization: Bearer <clerk_token>
```

## Modèle de données

### Organization

```typescript
{
  id: string;
  name: string;
  logo?: string;
  stats: {
    memberCount: number;
    onlineCount: number;
  };
  config: {
    maxNotesPerSpace: number;
    maxFileStoragePerSpace: number;
    maxUsersPerSpace: number;
    maxTotalUsers: number;
  };
  home: {
    categories: Category[];
    threads: Thread[];
  };
}
```

### WorkSpace

```typescript
{
  id: string;
  org_id: string;
  name: string;
  logo?: string;
  categories: Category[];
  threads: Thread[];
}
```

### Category

```typescript
{
  id: string;
  index: number;
  name: string;
}
```

### Thread

```typescript
{
  id: string;
  categoryId: string;
  index: number;
  name: string;
  type: 'text' | 'vocal';
}
```

### Message (E2EE)

```typescript
{
  id: string;
  threadId: string;
  senderId: string;
  content: string;    // Encrypted
  nonce: string;
  createdAt: Date;
  updatedAt: Date;
}
```

## Sécurité (E2EE)

Le modèle de données est préparé pour le chiffrement de bout en bout :

- Les messages stockent le contenu chiffré et un nonce
- Chaque utilisateur possède une clé publique
- Les clés privées sont gérées côté client

## Validation

Toutes les payloads sont validées avec Zod. Les erreurs de validation retournent un statut 400 avec les détails des erreurs.

## License

MIT

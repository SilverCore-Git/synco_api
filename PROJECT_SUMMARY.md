# Récapitulatif de la structure du projet SilverTeams API

## 📁 Structure des fichiers

```
silverteams_api/
├── src/
│   ├── index.ts                   # Point d'entrée Express
│   ├── middleware/
│   │   ├── auth.ts               # Middleware Clerk + erreurs
│   │   └── validation.ts         # Middleware validation Zod
│   ├── routes/
│   │   ├── orgs.ts              # CRUD Organizations
│   │   ├── spaces.ts            # CRUD WorkSpaces
│   │   ├── categories.ts        # CRUD Categories
│   │   ├── threads.ts           # CRUD Threads
│   │   ├── messages.ts          # CRUD Messages
│   │   └── users.ts             # User profiles & public keys
│   ├── validators/
│   │   └── index.ts             # Schémas Zod
│   └── types/
│       └── index.ts             # Interfaces TypeScript
├── prisma/
│   └── schema.prisma            # Schéma Prisma avec tous les modèles
├── docs/
│   ├── API_EXAMPLES.md          # Exemples de requêtes cURL
│   ├── SETUP.md                 # Guide d'installation
│   ├── ARCHITECTURE.md          # Architecture et prochaines étapes
│   └── README.md                # Documentation générale
├── package.json                 # Dépendances et scripts
├── tsconfig.json               # Configuration TypeScript
├── .swcrc                      # Configuration SWC
├── .env.example                # Variables d'environnement (exemple)
├── .env.local                  # Variables d'environnement (local)
├── .gitignore                  # Fichiers à ignorer
├── Dockerfile                  # Image Docker
├── docker-compose.yml          # Orchestration avec PostgreSQL
└── .dockerignore               # Fichiers à ignorer pour Docker
```

## 🔌 Endpoints disponibles

### Organizations (`/api/orgs`)
```
GET    /api/orgs/:orgId                # Récupérer une org
POST   /api/orgs                       # Créer une org
PATCH  /api/orgs/:orgId                # Mettre à jour une org
PATCH  /api/orgs/:orgId/stats         # Mettre à jour stats
PATCH  /api/orgs/:orgId/config        # Mettre à jour config
DELETE /api/orgs/:orgId                # Supprimer une org
```

### WorkSpaces (`/api/spaces`)
```
GET    /api/spaces/:spaceId            # Récupérer un espace
GET    /api/spaces/org/:orgId          # Lister les espaces d'une org
POST   /api/spaces/org/:orgId          # Créer un espace
PATCH  /api/spaces/:spaceId            # Mettre à jour un espace
DELETE /api/spaces/:spaceId            # Supprimer un espace
```

### Categories (`/api/categories`)
```
GET    /api/categories/org/:orgId      # Lister catégories (org)
GET    /api/categories/space/:spaceId  # Lister catégories (space)
POST   /api/categories/org/:orgId      # Créer catégorie (org)
POST   /api/categories/space/:spaceId  # Créer catégorie (space)
PATCH  /api/categories/:catId          # Mettre à jour catégorie
DELETE /api/categories/:catId          # Supprimer catégorie
```

### Threads (`/api/threads`)
```
GET    /api/threads/org/:orgId         # Lister threads (org)
GET    /api/threads/space/:spaceId     # Lister threads (space)
GET    /api/threads/:threadId          # Récupérer thread
POST   /api/threads/org/:orgId         # Créer thread (org)
POST   /api/threads/space/:spaceId     # Créer thread (space)
PATCH  /api/threads/:threadId          # Mettre à jour thread
DELETE /api/threads/:threadId          # Supprimer thread
```

### Messages (`/api/messages`)
```
GET    /api/threads/:threadId          # Historique (paginated)
POST   /api/messages                   # Envoyer message
GET    /api/messages/message/:msgId    # Récupérer message
PATCH  /api/messages/message/:msgId    # Modifier message
DELETE /api/messages/message/:msgId    # Supprimer message
```

### Users (`/api/users`)
```
GET    /api/users/me                   # Profil courant
GET    /api/users/:userId              # Profil d'un utilisateur
PATCH  /api/users/me/publicKey         # Mettre à jour clé publique
```

## 🗄️ Modèles Prisma

1. **User** - Utilisateurs Clerk
2. **Organization** - Organisations (orgs)
3. **OrgMember** - Membres d'une organisation
4. **WorkSpace** - Espaces de travail
5. **Category** - Catégories
6. **Thread** - Threads/Canaux texte ou vocaux
7. **Message** - Messages avec contenu chiffré E2EE

## 🔐 Sécurité

- ✅ Authentification Clerk requise pour toutes les routes `/api/*`
- ✅ Validation Zod sur tous les payloads
- ✅ Messages chiffrés (E2EE) avec nonce
- ✅ Clés publiques par utilisateur
- ✅ Permissions : modifi cation propres messages uniquement
- ⏳ À ajouter : Rate limiting, CORS, audit logs

## 📝 Scripts npm

```bash
npm run dev                 # Mode développement (hot reload)
npm run build              # Compiler avec SWC
npm start                  # Démarrer serveur compilé
npm run prisma:generate    # Générer client Prisma
npm run prisma:migrate     # Créer migration
npm run prisma:push        # Appliquer changements
npm run prisma:studio      # Interface GUI Prisma
npm run lint               # ESLint
npm run type-check         # TypeScript check
```

## 🚀 Quick Start

1. **Copier variables d'environnement**
   ```bash
   cp .env.example .env.local
   ```

2. **Installer dépendances**
   ```bash
   npm install
   ```

3. **Démarrer PostgreSQL** (avec Docker)
   ```bash
   docker-compose up -d
   ```

4. **Initialiser la base de données**
   ```bash
   npm run prisma:generate
   npm run prisma:push
   ```

5. **Mettre à jour `.env.local`** avec clés Clerk

6. **Démarrer le serveur**
   ```bash
   npm run dev
   ```

7. **Vérifier** → http://localhost:3000/health

## 📚 Documentation

- [README.md](README.md) - Vue d'ensemble
- [SETUP.md](SETUP.md) - Guide d'installation détaillé
- [API_EXAMPLES.md](API_EXAMPLES.md) - Exemples cURL
- [ARCHITECTURE.md](ARCHITECTURE.md) - Architecture et prochaines étapes

## ❓ Questions / Support

Consultez les fichiers de documentation ou vérifiez les logs Prisma :

```bash
npm run prisma:studio  # Interface graphique pour explorer la DB
```

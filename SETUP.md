# SilverTeams API - Guide d'initialisation

## 1. Installation des dépendances

```bash
npm install
```

## 2. Configuration de la base de données

### Option A : PostgreSQL local

Assurez-vous que PostgreSQL est en cours d'exécution, puis mettez à jour `.env.local` :

```
DATABASE_URL="postgresql://postgres:password@localhost:5432/silverteams_dev?schema=public"
```

### Option B : Docker Compose

```bash
docker-compose up -d
```

La base de données sera automatiquement créée et accessible sur `postgresql://postgres:password@localhost:5432/silverteams_dev`.

## 3. Configuration Clerk

1. Créez un compte sur [Clerk.com](https://clerk.com)
2. Créez une application
3. Récupérez vos clés dans les paramètres
4. Mettez à jour `.env.local` :

```
CLERK_SECRET_KEY="sk_test_..."
CLERK_API_KEY="pk_test_..."
```

## 4. Initialisation Prisma

### Générer le client Prisma

```bash
npm run prisma:generate
```

### Créer/mettre à jour la base de données

```bash
npm run prisma:push
```

Ou pour créer une migration :

```bash
npm run prisma:migrate
```

### Ouvrir Prisma Studio (interface graphique)

```bash
npm run prisma:studio
```

## 5. Démarrage du serveur

### Mode développement

```bash
npm run dev
```

Le serveur démarrera sur `http://localhost:3000`

### Vérifier que le serveur fonctionne

```bash
curl http://localhost:3000/health
```

Response :
```json
{"status":"OK"}
```

## 6. Premier test API

### Créer une organisation

```bash
curl -X POST http://localhost:3000/api/orgs \
  -H "Authorization: Bearer <your-clerk-token>" \
  -H "Content-Type: application/json" \
  -d '{"name": "My Organization", "logo": "https://example.com/logo.png"}'
```

## Troubleshooting

### Erreur: "Cannot find module '@prisma/client'"

```bash
npm run prisma:generate
```

### Erreur de connexion à la base de données

1. Vérifiez que PostgreSQL est accessible
2. Vérifiez la valeur de `DATABASE_URL` dans `.env.local`
3. Testez la connexion :

```bash
npx prisma db push --skip-generate
```

### Erreur d'authentification Clerk

1. Vérifiez que `CLERK_SECRET_KEY` est correct
2. Vérifiez que le token d'authentification est valide
3. Consultez les logs de Clerk pour plus de détails

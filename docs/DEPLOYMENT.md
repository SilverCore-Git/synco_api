# Guide de Déploiement - SilverTeams API

## Déploiement Local (Développement)

### Prérequis

```bash
Node.js >= 18.0.0
PostgreSQL >= 12
npm >= 8.0.0
```

### Étapes

```bash
# 1. Cloner le repository
git clone https://github.com/silverteams/api.git
cd silverteams_api

# 2. Installer les dépendances
npm install

# 3. Configurer les variables d'environnement
cp .env.example .env
# Éditer .env avec vos valeurs Clerk et DB

# 4. Initialiser la base de données
npx prisma migrate deploy
npx prisma generate

# 5. Lancer en mode développement
npm run dev

# Le serveur démarre sur http://localhost:3000
```

## Déploiement Production

### Architecture Recommandée

```
┌─────────────────────┐
│   Client Web        │
│  (Socket.io + App)  │
└──────────┬──────────┘
           │ HTTPS/WSS
           ▼
    ┌──────────────┐
    │ Load Balancer│
    │  (Nginx)     │
    └──────┬───────┘
           │
    ┌──────┴──────────┐
    ▼                 ▼
┌────────────┐   ┌────────────┐
│ API Pod 1  │   │ API Pod 2  │
│ (Node.js)  │   │ (Node.js)  │
└────────────┘   └────────────┘
    │                 │
    └────────┬────────┘
             ▼
    ┌──────────────────┐
    │  PostgreSQL      │
    │  (Managed DB)    │
    └──────────────────┘
             ▲
             │
    ┌──────────────────┐
    │  Redis Cache     │
    │  (Optionnel)     │
    └──────────────────┘
```

### Plateforme: Vercel

```bash
# 1. Déployer depuis GitHub
# - Connecter le repository GitHub
# - Vercel détecte package.json

# 2. Configuration des variables d'environnement
# Dans le dashboard Vercel:
# - DATABASE_URL
# - CLERK_SECRET_KEY
# - CLERK_PUBLISHABLE_KEY
# - NODE_ENV=production

# 3. Build command
npm run build

# 4. Start command
npm run start

# 5. Prisma
# - Exécuter les migrations avant déploiement
npx prisma migrate deploy
```

### Plateforme: Railway / Render

```yaml
# railway.json ou render.yaml
{
  "buildCommand": "npm install && npm run build && npx prisma migrate deploy",
  "startCommand": "npm run start",
  "env": {
    "NODE_ENV": "production",
    "DATABASE_URL": "$DATABASE_URL",
    "CLERK_SECRET_KEY": "$CLERK_SECRET_KEY",
    "CLERK_PUBLISHABLE_KEY": "$CLERK_PUBLISHABLE_KEY"
  }
}
```

### Plateforme: Docker (Kubernetes)

```dockerfile
# Dockerfile
FROM node:18-alpine

WORKDIR /app

# Install dependencies
COPY package*.json ./
RUN npm ci --only=production

# Build
COPY . .
RUN npm run build

# Generate Prisma client
RUN npx prisma generate

# Run migrations
RUN npx prisma migrate deploy

# Expose port
EXPOSE 3000

# Start server
CMD ["npm", "run", "start"]
```

```yaml
# kubernetes/deployment.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: silverteams-api
spec:
  replicas: 3
  selector:
    matchLabels:
      app: silverteams-api
  template:
    metadata:
      labels:
        app: silverteams-api
    spec:
      containers:
      - name: api
        image: silverteams/api:latest
        ports:
        - containerPort: 3000
        env:
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef:
              name: silverteams-secrets
              key: database-url
        - name: CLERK_SECRET_KEY
          valueFrom:
            secretKeyRef:
              name: silverteams-secrets
              key: clerk-secret
        - name: NODE_ENV
          value: "production"
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "512Mi"
            cpu: "500m"
        livenessProbe:
          httpGet:
            path: /health
            port: 3000
          initialDelaySeconds: 30
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /health
            port: 3000
          initialDelaySeconds: 5
          periodSeconds: 5
```

```bash
# Deploy
kubectl apply -f kubernetes/deployment.yaml
kubectl apply -f kubernetes/service.yaml
```

## Configuration en Production

### Variables d'Environnement

```env
# Node
NODE_ENV=production
PORT=3000
HOST=0.0.0.0

# Database
DATABASE_URL=postgresql://user:password@host:5432/silverteams

# Clerk
CLERK_SECRET_KEY=sk_live_xxxxx
CLERK_PUBLISHABLE_KEY=pk_live_xxxxx

# CORS
CORS_ORIGIN=https://app.silverteams.io

# Socket.io
SOCKET_IO_PING_INTERVAL=25000
SOCKET_IO_PING_TIMEOUT=20000

# Logging
LOG_LEVEL=info

# Sentry (Error Tracking)
SENTRY_DSN=https://xxxxx@sentry.io/12345
```

### Database (PostgreSQL)

```sql
-- Backups automatiques
-- Replicas en lecture
-- Connection pooling (PgBouncer)

-- Configuration pour production:
-- max_connections = 200
-- shared_buffers = 256MB
-- effective_cache_size = 1GB
-- maintenance_work_mem = 64MB
-- checkpoint_completion_target = 0.9
-- wal_buffers = 16MB
-- default_statistics_target = 100
-- random_page_cost = 1.1
-- effective_io_concurrency = 200
-- work_mem = 4MB
-- min_wal_size = 1GB
-- max_wal_size = 4GB
```

### HTTPS et Certificats

```nginx
# nginx.conf
upstream silverteams_api {
  server api1:3000;
  server api2:3000;
  server api3:3000;
}

server {
  listen 443 ssl http2;
  server_name api.silverteams.io;

  ssl_certificate /etc/ssl/certs/certificate.crt;
  ssl_certificate_key /etc/ssl/private/private.key;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_ciphers HIGH:!aNULL:!MD5;

  location / {
    proxy_pass http://silverteams_api;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}

# Redirect HTTP to HTTPS
server {
  listen 80;
  server_name api.silverteams.io;
  return 301 https://$server_name$request_uri;
}
```

## Monitoring et Observabilité

### Health Check

```bash
curl -X GET http://localhost:3000/health
```

### Metrics (Prometheus)

```bash
npm install prom-client
```

```typescript
import promClient from 'prom-client';

const requestCounter = new promClient.Counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', promClient.register.contentType);
  res.end(await promClient.register.metrics());
});
```

### Logging (Winston)

```typescript
import winston from 'winston';

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.json(),
  transports: [
    new winston.transports.File({ filename: 'error.log', level: 'error' }),
    new winston.transports.File({ filename: 'combined.log' }),
  ],
});

logger.info('Server started');
```

### Error Tracking (Sentry)

```typescript
import * as Sentry from "@sentry/node";

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV,
  tracesSampleRate: 1.0,
});

app.use(Sentry.Handlers.errorHandler());
```

## Performance et Scalabilité

### Benchmarks

```bash
# Load testing avec Apache Bench
ab -n 10000 -c 100 http://localhost:3000/health

# Avec siege
siege -c 100 -r 100 -b http://localhost:3000/health
```

### Optimisations

1. **Caching** (Redis)
```typescript
import Redis from 'ioredis';
const redis = new Redis();
```

2. **Database Connection Pooling**
- Prisma pool par défaut
- PgBouncer pour large scale

3. **CDN**
- CloudFlare pour avatars et assets statiques

4. **Compression**
```typescript
import compression from 'compression';
app.use(compression());
```

## Checkliste de Déploiement

- [ ] Variables d'environnement sécurisées
- [ ] HTTPS forcé
- [ ] Rate limiting activé
- [ ] CORS restrictif
- [ ] Backups de base de données activés
- [ ] Logging centralisé
- [ ] Monitoring/Alertes activés
- [ ] Sentry ou similaire configuré
- [ ] Health checks configurés
- [ ] Tests de charge exécutés
- [ ] SSL/TLS certificats valides
- [ ] DNS configuré et testé
- [ ] Plan de récupération d'urgence
- [ ] Documentation de déploiement mise à jour

## Rollback

```bash
# Docker
docker pull silverteams/api:v1.0.0-previous
docker service update --image silverteams/api:v1.0.0-previous silverteams-api

# Kubernetes
kubectl rollout history deployment/silverteams-api
kubectl rollout undo deployment/silverteams-api --to-revision=1

# Database migration rollback
npx prisma migrate resolve --rolled-back [migration-name]
```

## Support

Pour les questions de déploiement:
- GitHub Discussions
- Email: deploy@silverteams.io
- Slack: #deployment channel

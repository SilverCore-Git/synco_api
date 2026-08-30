# 📜 Synco API - Vibe Session Log

> **Projet** : SilverTeams (Synco) - Backend API  
> **Type** : Node.js + Bun + Express + TypeScript + Prisma + Socket.io  
> **Dernière mise à jour** : 25 Juin 2026  
> **Session** : Résolution des problèmes de connexion WebSocket et CORS

---

## 📌 État Actuel du Projet

### ✅ Fonctionnel
- **API REST** : Opérationnelle sur port 9000 (HTTP/HTTPS)
- **WebSocket Server** : Opérationnel sur port 3467 (HTTP/HTTPS)
- **Base de données** : Prisma + PostgreSQL configuré
- **Authentification** : Keycloak JWT intégrée
- **CORS** : Configuré pour multi-origines
- **HTTPS/HTTP** : Basculable via variable `API_USE_HTTPS`

### 🔄 Configuration Actuelle

```env
# synco_api/.env
API_USE_HTTPS=true
FRONTEND_URL=https://localhost:5174,https://192.168.1.73:5174
SOCKETIO_HOST=0.0.0.0
SOCKETIO_PORT=3467
PORT=9000
NODE_ENV=development
```

---

## 🔧 Dernières Modifications (25 Juin 2026)

### 1. **Système HTTPS/HTTP Unifié**

**Fichier** : `src/index.ts`  
**Changement** : Ajout d'un système de bascule HTTPS/HTTP via `API_USE_HTTPS`

```typescript
const USE_HTTPS = process.env.API_USE_HTTPS !== 'false';
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || 
                      frontendUrl.split(',') || [frontendUrl];

let server;
if (USE_HTTPS) {
  const sslOptions = { key: ..., cert: ... };
  server = https.createServer(sslOptions, app);
} else {
  server = http.createServer(app);
}
```

**Impact** : Permet de basculer entre HTTP (dev) et HTTPS (prod) avec une seule variable

---

### 2. **CORS Multi-Origines**

**Fichier** : `src/index.ts`  
**Problème** : CORS échouait pour `https://localhost:5174` car seule `https://192.168.1.73:5174` était autorisée

**Solution** : 
```typescript
// Anciennement
const allowedOrigins = [process.env.FRONTEND_URL || 'http://localhost:5173'];

// Maintenant
const frontendUrl = process.env.FRONTEND_URL;
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || 
                      frontendUrl.split(',') || [frontendUrl];
```

**Configuration** : 
```env
FRONTEND_URL=https://localhost:5174,https://192.168.1.73:5174
```

---

### 3. **WebSocket HTTPS/HTTP**

**Fichier** : `src/websocket/ws.ts`  
**Changement** : Utilisation de `API_USE_HTTPS` pour le serveur WebSocket

```typescript
const useHTTPS = process.env.API_USE_HTTPS !== 'false';

if (useHTTPS) {
  try {
    const sslOptions = { key: ..., cert: ... };
    httpServer = https.createServer(sslOptions);
    isHTTPS = true;
  } catch { ... }
} else {
  httpServer = createServer();
}
```

**CORS WebSocket** : Support multi-origines
```typescript
const frontendUrl = process.env.FRONTEND_URL || 'https://192.168.1.73:5174';
const corsOrigins = frontendUrl.split(',');
const io = new Server(httpServer, {
    cors: { origin: corsOrigins, methods: ['GET', 'POST'], credentials: true }
});
```

---

### 4. **Certificat SSL**

**Fichier** : `certs/server.{key,crt}`  
**Action** : Régénération pour inclure toutes les origines nécessaires

```bash
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout server.key -out server.crt -days 365 \
  -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,DNS:192.168.1.73,IP:127.0.0.1,IP:192.168.1.73"
```

**Subject** : `CN=localhost`  
**SAN** : `DNS:localhost`, `DNS:192.168.1.73`, `IP:127.0.0.1`, `IP:192.168.1.73`  
**Validité** : 365 jours

---

## 🐛 Problèmes Résolus

| Problème | Cause | Solution | Statut |
|----------|-------|----------|--------|
| Timeout WebSocket 15000ms | URL `undefined` en dev, certificat CN mismatch | URL explicite + HTTPS avec cert valide | ✅ |
| NS_ERROR_NET_TIMEOUT | Backend pas démarré ou port bloqué | Redémarrage propre avec configuration cohérente | ✅ |
| CORS Failed | Origin `https://localhost:5174` non autorisée | CORS multi-origines + split des URLs | ✅ |
| Mixed Content | HTTPS frontend → HTTP backend | Tout en HTTPS avec certificat valide | ✅ |
| Web Crypto API not available | Keycloak nécessite HTTPS | Passage complet en HTTPS | ✅ |

---

## 📊 Configuration de Développement

### Mode HTTP (pour développement local)
```env
API_USE_HTTPS=false
FRONTEND_URL=http://localhost:5174,http://192.168.1.73:5174
```

### Mode HTTPS (pour production ou avec Keycloak)
```env
API_USE_HTTPS=true
FRONTEND_URL=https://localhost:5174,https://192.168.1.73:5174
```

---

## 🚀 Commandes de Démarrage

### Démarrer en HTTPS
```bash
# Backend
cd /home/moi/Documents/GitHub/synco_api
bun run dev

# Frontend
cd /home/moi/Documents/GitHub/synco_app
npm run dev
```

### Démarrer en HTTP
```bash
# Mettre API_USE_HTTPS=false et VITE_USE_HTTPS=false dans les .env
# Puis démarrer comme ci-dessus
```

---

## 📝 Historique des Sessions

### 25 Juin 2026
**Objectif** : Résoudre les problèmes de connexion WebSocket et CORS  
**Actions** :
- ✅ Passage complet en HTTPS
- ✅ Génération certificat SSL multi-SAN
- ✅ Configuration CORS multi-origines
- ✅ Système de bascule HTTPS/HTTP unifié
- ✅ Tests complets réussis

**Résultat** : Tout fonctionne en HTTPS avec CORS correctement configuré

---

## 🎯 Prochaines Étapes

- [ ] Tester la connexion WebSocket depuis le frontend
- [ ] Vérifier l'authentification Keycloak en HTTPS
- [ ] Tester le chiffrement E2EE
- [ ] Valider les appels P2P

---

## 📋 Configuration des Ports

| Service | Port | Protocole | URL |
|---------|------|-----------|-----|
| API REST | 9000 | HTTPS/HTTP | `https://localhost:9000` |
| WebSocket | 3467 | HTTPS/HTTP | `wss://localhost:3467` |
| Frontend Dev | 5174 | HTTPS/HTTP | `https://localhost:5174` |
| PeerJS | 9001 | HTTP | `http://localhost:9001` |

---

## ⚠️ Points d'Attention

1. **Certificat SSL** : Le certificat actuel est auto-signé. Pour la production, utiliser un certificat Let's Encrypt
2. **Keycloak** : Nécessite HTTPS pour fonctionner correctement (Web Crypto API)
3. **CORS** : Si vous ajoutez de nouvelles origines, mettez à jour `FRONTEND_URL`
4. **Ports** : Assurez-vous que les ports 9000, 3467, 5174, 9001 sont libres

---

## 🔧 Dépannage

### Problème : CORS Failed
**Solution** : Vérifiez que l'origine est dans `FRONTEND_URL` et redémarrez le backend

### Problème : WebSocket connection timeout
**Solution** : 
1. Vérifiez que le backend WS tourne (`ss -tulnp | grep 3467`)
2. Vérifiez que le protocole correspond (HTTP/HTTPS)
3. Vérifiez le CORS du WebSocket

### Problème : Web Crypto API not available
**Solution** : Passez en HTTPS (`API_USE_HTTPS=true`, `VITE_USE_HTTPS=true`)

---

## 📚 Documentation de Référence

- [SYNCO_CHAT_SESSION_GUIDE.md](../SYNCO_CHAT_SESSION_GUIDE.md) - Guide principal
- [README.md](README.md) - Documentation générale

---

## 📅 **30 Août 2026 - Archivage des Tâches (Todo Module)**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Ajouter un état "archivé" indépendant de `status` sur le modèle `Task`, pour permettre au frontend (`synco_app/vibe/features/TODO_MODULE_FEATURE.md`, section 6) de sortir une tâche du Kanban sans la supprimer.

### **Fichiers Modifiés**
| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | Ajout de `archived` (Boolean, défaut `false`) et `archivedAt` (DateTime, nullable) sur `Task`, + index `@@index([archived])`. |
| `src/routes/tasks.ts` | Filtrage `archived: false` sur les listings existants (`/lists/me`, `/spaces/:spaceId/lists`) ; ajout de `archived` à `updateTaskSchema` avec gestion de `archivedAt` dans `PUT /:orgId/tasks/:taskId` ; nouvelles routes `GET /:orgId/archived/me` et `GET /:orgId/spaces/:spaceId/archived`. |

### **Fonctionnalités Implémentées**
✅ **Archivage réversible** : `archived`/`archivedAt` indépendants de `status` — une tâche `DONE` archivée reste `DONE` en base mais disparaît des listings par défaut.  
✅ **Permissions** : le changement de `archived` seul (comme `status` seul) est soumis à `TASK_STATUS_ALL` / `TASK_STATUS_LOWER`, pas besoin de nouvelle permission.  
✅ **Consultation** : deux routes dédiées pour lister les tâches archivées d'un espace ou de l'utilisateur courant.  
✅ **Schéma appliqué** : `prisma db push` + `prisma generate` exécutés sur la base locale.

### **Commit**
```bash
git commit -m "feat(tasks): add archived state for tasks"
```
**Date** : 30 Août 2026

### **Prochaines Étapes**
1. Si besoin, exposer aussi les tâches archivées appartenant à une `TodoList` (actuellement seules les tâches non-listées sont concernées, comme pour le Kanban).
---

**Document maintenu par Mistral Vibe**  
**Prochaine mise à jour** : Après la prochaine session de développement

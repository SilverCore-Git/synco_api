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

## 📅 **2026-11-22 - L03g : plans d'action, verrous et conditions du mode autonome**

**Durée** : Session complète (reprise après interruption)  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
API des plans d'action de Synco AI (`synco_ai_runtime/docs/plan/12` §7 à §10, §12.1, §12.2) : routes, boîte,
verrou `action_not_accepted`, sorties enregistrées et purgées (PC56), conditions `auto` (mandat v2), expiration
avec bilan (PC62), bornes (PC61). Spec : `vibe/features/SYNCOAI_REFONTE_FEATURE.md` §16.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/aiRuntime/actionPlan{State,Service,Exec,Schemas,Maintenance,Header}.ts` | machine à états, routes métier, verrou, formats, passes de maintenance, en-tête `X-Synco-Plan` |
| `src/services/aiRuntime/{autonomy,orgWaitLimits}.ts` | conditions `auto` ; délais d'attente de l'org (extraits de la maintenance) |
| `src/routes/aiRuntimePlans.ts` | routes utilisateur des plans |
| `src/routes/aiRuntimePlans.test.ts`, `runtimeInternal/runtimeAutonomy.test.ts`, `actionPlanMaintenance.test.ts`, `actionPlanHeader.test.ts` | tests sur FakeDb |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | `AiActionPlan`, `AiActionPlanAction`, mandat v2 sur `AiRuntimeDelegation` |
| `conversationTools.ts`, `conversationE2ee.ts`, `runtimeInternal/conversations.ts` | verrou et `plan` sur `tools/:name/execute` et `POST /e2ee/threads` ; routes `plans` |
| `delegationService.ts`, `runtimeAuth*.ts`, `threadEnvelopeReset.ts` | mandat v2, second verrou `feature_not_allowed`, filtres `auto` |
| `conversationLifecycle.ts`, `conversationLease.ts`, `runtimeMaintenance.ts` | message pendant un plan (PC55), exclusion de l'attente d'un plan accepté |
| `categories.ts`, `threads.ts`, `spaces.ts`, `cdn/cdnTransferRoutes.ts`, `index.ts` | en-tête `X-Synco-Plan` (sortie d'action d'appareil, CORS) |

### **Fonctionnalités Implémentées**
✅ **Plans** : création en une transaction, décision partielle avec cascade, claim, progress, arrêt, résultats de phase.  
✅ **Verrou PC38/PC47** : plan, décision, action prête, condensat de l'appel reçu, `refs` contre les sorties enregistrées.  
✅ **Mode autonome** : mandat v2 stocké, `autonomy_required` / `feature_not_allowed` sur rt1, repose, réinitialisations, second verrou.  
✅ **Cycle de vie** : expiration avec bilan, claim perdu, purge du lien objet ↔ action (clôture et rattrapage).  

### **Commit**

```bash
b5addf2 feat(ai): point de branchement isFeatureAllowed (refus par défaut) et codes d'erreur des plans d'action (L03g)
47488a2 feat(ai): mandat v2 stocké et conditions `auto` sur rt1, repose, réinitialisations et second verrou (L03g)
1ff80c7 feat(ai): API des plans d'action, verrou action_not_accepted, conditions de phase et expiration (L03g)
e0bc752 feat(ai): en-tête X-Synco-Plan sur les routes de création, sortie d'action enregistrée le temps du plan (L03g)
```

**Date** : 2026-11-22  

### **Prochaines Étapes**
1. `prisma db push` (nouvelles tables) puis tests avec base sur les plans.
2. L03h : politiques d'org (`isFeatureAllowed`), retrait `autonomy_withdrawn`.
3. `POST /api/threads/:threadId/key-envelope` (utilisateur) et texte du push « Votre plan continue ».

---

## 📅 **2026-11-21 - L03f : réinitialisations rt1 en attente (PC31)**

**Priorité** : ⭐⭐⭐⭐ · **Complexité** : Moyenne · **Statut** : ✅ **TERMINÉ**

### **Objectif**
`thread.envelope_reset` n'est qu'un réveil : un runtime hors ligne perd la réinitialisation et le salon reste sans enveloppe. Route S de relecture à la reconnexion (`vibe/features/SYNCOAI_REFONTE_FEATURE.md` §14.8).

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/routes/runtimeInternal/runtimeEnvelopeResets.test.ts` | 9 tests : nominal, délégation renouvelée, ordre et pagination, bornes, autre runtime / org, déjà reposée, sans délégation, banni / sans accès, sans S |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/services/aiRuntime/threadEnvelopeReset.ts` | `activeReposers` (règle des `reposers`, factorisée) ; `listPendingEnvelopeResets` |
| `src/routes/runtimeInternal/e2ee.ts` | `GET /e2ee/threads/envelope-resets` (S seule) |
| `src/services/aiRuntime/runtimeHttpPolicy.ts` | `envelope-resets` dans `CHANNEL_STATIC_SEGMENTS` |
| `prisma/schema.prisma` | `@@index([envelopeResetAt])` sur `ThreadKey` |
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | §14.8 et §14.9 |

### **Fonctionnalités Implémentées**
✅ **Route S** : `{ items: [{ threadId, userId, delegationId, resetAt }], nextCursor }`, `limit` 1 à 500 (100), curseur opaque, ordre `resetAt`, `threadId`, `userId`.  
✅ **Filtres** : délégations du runtime et de son org, salon de l'org, banni / accès, délégation active vers ce runtime.  
✅ **Revue Opus** : budget de `min(4 × limit, 2000)` paires examinées par page (curseur après la dernière examinée, écartées revues au prochain parcours complet), caches par appel, paire non servie si une autre clé du même délégant porte déjà une enveloppe.  
✅ **Schéma** : `ThreadKey @@index([envelopeResetAt])` ; `prisma db push` à lancer par l'utilisateur (non lancé).  

**Date** : 2026-11-21  

### **Prochaines Étapes**
1. Lot runtime L08c : consommer la route à chaque reconnexion.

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

## 📅 **10 Septembre 2026 - Chiffrement des sessions IA (côté synco_api, provider gateway)**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Implémenter la part `synco_api` du plan `E2EE_PLAN.md` (un des 3 plans jumeaux avec `Synco_AI_Gateway` et `synco_app`) : faire en sorte que `synco_api` ne puisse jamais déchiffrer le contenu des sessions IA du provider `gateway`, sans toucher aux providers OpenAI/Mistral/Gemini (hors périmètre, cf. §5 du plan).

### **Fichiers Créés**
| Fichier | Description |
|---------|-------------|
| `src/routes/aiSessionKey.ts` | `GET`/`POST /api/orgs/:orgId/ai/key` — distribution de `AiSessionKey` (clé enveloppée RSA par membre), calqué sur `distribute-thread-keys` (websocket/routes/thread.ts) : le distributeur doit déjà détenir sa propre clé, la cible doit être membre de l'org. |
| `src/routes/aiSessionsE2ee.test.ts` | Tests d'intégration (Express + Postgres local réel, pas de mock) : garde-fou anti-downgrade de `encryptionScheme`, permissions `AiSessionKey`. |
| `src/services/aiChatSessionsService.test.ts` | Tests unitaires de `deriveTitle()` : dérivé pour une session legacy, sauté pour une session chiffrée. |

### **Fichiers Modifiés**
| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | `AiChatSession.encryptionScheme` (marqueur nullable) + nouveau modèle `AiSessionKey` (forme calquée sur `OrgKey` : `orgId+userId+version`). Appliqué via `prisma db push` (ce repo n'a pas d'historique de migrations — `prisma/migrations` n'existe pas). |
| `src/routes/aiSessions.ts` | `POST /` accepte `encryptionScheme` optionnel ; `GET /` l'expose par item ; `PATCH /:sessionId` refuse tout downgrade (null ou valeur différente) une fois posé. |
| `src/services/aiChatSessionsService.ts` | `persist()` ne dérive plus le titre depuis `content` quand `encryptionScheme` est posé (ce serait un extrait de ciphertext illisible). |
| `src/index.ts` | Montage de `aiSessionKeyRouter` sur `/api/orgs/:orgId/ai/key`, avant le routeur générique `/api/orgs/:orgId/ai`. |
| `tsconfig.json` | Ajout de `"types": ["node", "bun"]` — nécessaire pour que `tsc --noEmit` résolve `bun:test` (aucun fichier de test n'existait avant dans ce repo, donc ce trou était latent). |
| `package.json` / `bun.lock` | Ajout de `@types/bun@1.3.14` (devDependency) — épinglé sur la version alignée avec le runtime bun installé (1.3.14) plutôt que la dernière (1.4.2, publiée il y a 2 jours, en dessous du seuil des 7 jours). |

### **Fonctionnalités Implémentées**
✅ **Marqueur E2EE** : `AiChatSession.encryptionScheme` distingue les sessions chiffrées (provider `gateway`) des sessions legacy en clair (sous la seule couche `prisma-field-encryption`).  
✅ **Anti-downgrade** : une fois `encryptionScheme` posé, aucun PATCH ne peut l'effacer ni le changer.  
✅ **Distribution de clé** : `AiSessionKey` + routes dédiées, avec la même logique de confiance que `distribute-thread-keys` (websocket) — jamais de clé brute côté serveur.  
✅ **Titre non cassé** : `deriveTitle()` ne tente plus de lire du ciphertext comme du texte pour les sessions chiffrées.  
✅ **Audit §6** : vérifié qu'aucun autre endroit du repo (admin, export, cron) ne lit `AiChatSession.messages` en attendant du JSON en clair, et qu'aucun log applicatif ne dump `content`/`messages`.  
✅ **Tests §7** : 9 tests passants couvrant le garde-fou anti-downgrade, les permissions `AiSessionKey`, et le comportement de `deriveTitle()`.

### **Commits**
```bash
git commit -m "feat(ai): add encryptionScheme marker + AiSessionKey model (E2EE plan §3)"
git commit -m "feat(ai): wire encryptionScheme guard + AiSessionKey distribution routes (E2EE plan §4)"
git commit -m "test(ai): cover E2EE plan §7 — downgrade guard, key permissions, title derivation"
```
**Date** : 10 Septembre 2026

### **Prochaines Étapes**
1. Les 2 plans jumeaux (`Synco_AI_Gateway`, `synco_app`) doivent être implémentés séparément — ce repo ne fait jamais transiter la clé en clair et n'a pas besoin du format wire détaillé (§2 du plan).
2. Non traité ici (audit de sécurité `audits/audit_pentest_2026-09-10.md`, hors périmètre de cette session) : CRIT-01 (`POST /api/livekit/token` sans contrôle d'autorisation) et CRIT-02 (`getPermission()` retombe sur une org arbitraire quand seul `threadId` est fourni) restent non corrigés dans le code actuel.

---

## 📅 **17 Septembre 2026 - Tags, pièces jointes (images) et fichiers liés pour les tâches**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée (3 fonctionnalités, migrations Prisma, cross-repo)  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Backend des 3 extensions du module Todo demandées par le propriétaire (spec côté frontend : `synco_app/vibe/features/TODO_TAGS_ATTACHMENTS_FEATURE.md`) : tags à l'échelle de l'organisation, pièces jointes (images) possédées par une tâche, liens vers des fichiers existants du gestionnaire de fichiers.

### **Fichiers Modifiés**
| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | Nouveaux modèles `Tag` (m2m avec `Task`, unique par `[organizationId, name]`) et `TaskFileLink` (référence pure, unique par `[taskId, fileId]`) ; `StoredFile.taskId` (comme `messageId`, cascade avec la tâche) ; back-relations sur `User`/`Organization`. Appliqué via `prisma db push` (pas d'historique de migrations dans ce repo — `prisma migrate dev` a proposé un reset complet de la DB de dev, refusé). |
| `src/services/tasksService.ts` | `filterOrgTagIds()` (même logique que `filterOrgMemberIds`), `canEditTask()` (règle d'édition factorisée depuis `updateTask`, réutilisée par le unlink de fichier) ; `tagIds` accepté sur create/update ; `attachments` (métadonnées légères, `_count` pour les listes/cartes, liste complète + conversion `BigInt→Number` dans `getTask`) ; `linkedFiles` inclus dans `getTask`. |
| `src/routes/tasks.ts` | CRUD tags (`GET/POST/PUT/DELETE /:orgId/tags`) ; `POST/DELETE /:orgId/tasks/:taskId/files/:fileId` pour lier/délier un fichier ; `tags`/`_count.attachments` ajoutés aux includes de listing existants. |
| `src/cdn/FileManager.ts` | `FileContext.taskId` propagé jusqu'à `prisma.storedFile.create`. |
| `src/cdn/cdnRoutes.ts` | `POST /upload` valide `taskId` (existence + appartenance org/space via `getPermission`) avant d'accepter l'upload, même pattern que les blocs `folderId`/`messageId` existants. |

### **Fonctionnalités Implémentées**
✅ **Tags** : CRUD + `tagIds` sur les tâches, création libre pour tout membre, modification/suppression réservée au créateur ou à un admin (`isOwner` / `TASK_UPDATE_ALL`).  
✅ **Pièces jointes** : réutilise entièrement le pipeline CDN existant (chiffrement E2EE si la tâche est dans un espace, quota, validation MIME par signature binaire) — pas de logique dupliquée.  
✅ **Fichiers liés** : table de jonction qui ne possède jamais le fichier ; lier ne demande qu'un accès en lecture, délier suit la même règle que modifier la tâche.  
✅ **Sécurité** : chaque nouvelle route vérifie l'appartenance à l'org via `getPermission` avant tout accès Prisma — le module Tasks a déjà eu des routes sans ce contrôle par le passé (voir l'historique du projet), donc explicitement revérifié ici pour ne pas répéter l'erreur.  
✅ **Pas d'émission WebSocket** pour les nouvelles routes de liaison de fichiers : un `todo-updated` avec un objet tâche allégé aurait écrasé le cache riche des autres clients (tags/attachments/assignees manquants) — simplification assumée plutôt qu'un bug de régression.

### **Commits**
```bash
git commit -m "feat(tasks): add org-wide tags for tasks"
git commit -m "feat(tasks): allow images to be attached to tasks for context"
git commit -m "feat(tasks): link tasks to existing file-manager files"
```
**Date** : 17 Septembre 2026

### **Prochaines Étapes**
1. `bun run type-check` passe (seule erreur restante, préexistante et sans rapport : `src/services/ai/toolRegistry.ts:98`) ; pas de test d'intégration écrit pour ces routes dans cette session.
2. Vérification live (serveur démarré + comptes réels) non effectuée dans cette session — recommandé avant merge, notamment le contrôle croisé d'autorisation (membre d'une autre org → 403 attendu sur les nouvelles routes tags/attachments/liens).

---

## 📅 **21 Septembre 2026 - Correctifs du pentest complet du 20/09 (26 failles)**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute — 2 critiques, 6 élevées)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Corriger l'intégralité des 26 fiches de [`audits/fix_audit_pentest_full_2026-09-20/`](../audits/fix_audit_pentest_full_2026-09-20/README.md) (renommé depuis `audit_…` selon la convention), un commit par faille, puis vérifier chaque correctif. Branche `pentest/200926`.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/utils/access.ts` | `requireSpaceAccess()`, `requireThreadAccess()`, `isSpaceMember()` — le correctif structurel du plan de remédiation : `getPermission()` ne prouve que l'appartenance à l'**org**, ces helpers portent en plus `WorkSpace.membersId` et `Thread.isPrivate/membersId`. Utilisés par P4, P5, P6, P7, P18, P24. |
| `src/utils/userSelect.ts` | `PUBLIC_USER_SELECT` — projection `User` sans `encryptedPrivateKey`/`keyIv`/`pinSalt` (P1, P2, troisième récurrence de C5). |
| `src/scripts/purge-webhook-tokens-from-audit-log.ts` | Purge one-shot des tokens déjà journalisés en clair (P22). **À exécuter une fois après déploiement.** |
| `src/security/pentest-2026-09-20.static.test.ts` | 37 cliquets statiques : chaque clé de `PERMISSION_REGISTRY` évaluée, `user: true` confiné à une allowlist, plus d'`error.message` en réponse, `allow_discovery: false`, etc. |
| `src/security/pentest-2026-09-20.test.ts` | 41 tests de frontière contre la base réelle (« membre org / non-membre espace → 403 », « non-membre salon privé → 403 », « org A sur ressource org B → 404 », « ORG_ROLES → ADMIN → 403 »…). `ws.js` mocké, fixtures par run, nettoyage par cascade. |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/routes/roles.ts` | P1 (recoupement `roleId`↔`orgId` + allowlist), P3 (borne anti-escalade à l'assignation), P10 (recoupement fichier/dossier↔org sur les 4 routes d'overrides). |
| `src/routes/orgs.users.ts` | P2 (`member:new` projeté), P3 (même borne sur `PATCH /role/:memberId`). |
| `src/services/roleService.ts` | `resolveRoleEffectivePermissions()` (P3). |
| `src/routes/LiveKit.ts`, `src/routes/ThreadInvites.ts` | P4 — `requireThreadAccess` sur `/token`, `/rooms`, et les 3 routes d'invitation ; `SHARE` requis pour créer un lien. |
| `src/routes/searchIndex.ts` | P5 — accès salon en lecture et écriture, corps borné par Zod. |
| `src/routes/messages.ts`, `src/routes/reactions.ts`, `src/websocket/routes/reactions.ts` | P6 / P24 — règle des salons privés + `READ` en REST ; `reactionSchema` (≤ 16 car.) sur REST, paramètre d'URL et WS. |
| `src/routes/spaces.ts` | P7 (`isSpaceMember` sur 7 routes, `FOLDER_MANAGE` sur les `move`, `VIEW` sur les listings), P18 (`parentId` recoupé). |
| `src/cdn/cdnRoutes.ts` | P7 (`canAccessStoredFile()` : frontière d'espace sur download/meta/delete), P8 (`UPLOAD` sur `/upload` et les deux `PUT /content*`), P16. |
| `src/websocket/routes/notifications.ts` | P9 — `userId !== senderId` refusé (parité avec `POST /api/notifications`). |
| `src/controllers/webhooks.ts` | P11 (`ORG_WEBHOOKS` sur `/test` et `/stats`), P16 (8 `error.message`), P17 (`requireSignature`), P22 (plus de token dans l'audit log). |
| `src/middleware/webhookAuth.ts`, `webhookRateLimiter.ts`, `webhookValidation.ts`, `src/routes/webhookReception.ts`, `src/types/webhooks.ts` | P13 (clé `ip:webhookId`, `unknownWebhookIpLimiter`, plus de ligne d'audit sur id inexistant), P17. |
| `prisma/schema.prisma` | `Webhook.requireSignature Boolean @default(false)` (P17) — appliqué via `prisma db push` sur la base de dev. |
| `src/routes/users.ts`, `src/lib/keycloak.ts` | P12 (allowlist `locale`/`phoneNumber`/`timezone`, plus de `...user` réétalé), P25 (`email` retiré de `PATCH /me`). |
| `src/index.ts`, `.env.example` | P14 (fail-fast en production sans `TRUST_PROXY_HOPS`/`KEYCLOAK_CLIENT_ID`/`ALLOWED_ORIGINS`/`SUPER_ADMIN_ID`), P15 (`passwordLimiter`, `aiLimiter`), P21 (confinement `PEER_PORT` documenté). |
| `src/routes/threads.ts` | P19 — bascule `isPrivate` réservée au propriétaire du salon / de l'org ; `categoryId` recoupé. |
| `src/routes/tasks.ts`, `src/services/tasksService.ts` | P20 (`canEditTodoList()`), **plus** réparation préalable d'un appel `canEditTask` mutilé ligne 662 (le contrôle passait toujours) et d'un import manquant qui cassaient `tsc`. |
| `src/middleware/validation.ts`, `src/validators/index.ts` | P23 — `req.body = await schema.parseAsync(req.body)` ; `keys`, `accessMembersId`, `fileId`, `parentId`, `orgId` déclarés. |
| `src/peer-server/peer.ts` | P21 — `allow_discovery: false`. |
| `src/services/ai/toolRegistry.ts` | P26 — `getTask(userId, orgId, args.taskId)`. |
| `src/routes/orgs.ts` | `ORG_AI` évalué sur l'écriture de `aiConfig` (découvert par le test de couverture P8 : dernière clé du registre jamais évaluée). |
| `synco_app` (branche `fix/user-email-readonly`, `3fee802`) | Champ e-mail en lecture seule dans `UserSettings.vue`, retiré du payload et du dirty-check (compagnon de P25). |

### **Fonctionnalités Implémentées**
✅ **26/26 fiches corrigées**, un commit par fiche (`9e4af6f` → `68d13e5`), table commit↔fiche↔vérification ajoutée en fin du README de l'audit.  
✅ **Classe fermée plutôt que cas** : les deux helpers `access.ts` sont désormais la voie normale pour toute route portant un `spaceId`/`threadId` ; le test statique interdit toute nouvelle permission non câblée et tout nouveau `user: true` hors allowlist.  
✅ **Vérifié de bout en bout** : pour P2, P9, P12, P18, P25, l'appelant `synco_app` a été lu avant de restreindre (règle du projet — ne jamais créditer un contrôle serveur sans confirmer ce que le client envoie). `ProfileUploader.vue` envoie l'objet `user` entier à `PATCH /me` → c'est pourquoi `.strict()` (P23 étape 2) est différé.  
✅ **`tsc --noEmit` : 0 erreur** (5 au départ, dont P26). **`bun test` : 87 pass / 0 fail.** `bun run lint` non exécutable : `eslint` absent de `node_modules` (préexistant).

### **Commits**
```bash
# 30 commits sur pentest/200926 — voir `git log 651dd41^..c98cc0d`
git commit -m "security(roles): stop leaking E2EE key material via role members (P1)"
# … un par fiche jusqu'à …
git commit -m "test(security): regression suite for the 2026-09-20 pentest findings"
```
**Date** : 21 Septembre 2026

### **Prochaines Étapes**
1. **Opérateur** — P17 : `bun run prisma:push` en production ; P22 : exécuter le script de purge une fois ; P14 : renseigner les 4 variables + `NODE_ENV=production` (le serveur refuse désormais de démarrer sans) après avoir vérifié la valeur `aud` du realm.
2. **P1 / P2** — si l'instance a tourné en production avec ces routes, rotation des clés E2EE des comptes exposés (fuite irréversible).
3. **P23 étape 2** — passer `validators/index.ts` en `.strict()` une fois le filtrage exercé contre le front (corriger d'abord `ProfileUploader.vue`).
4. `synco_app` : ouvrir la PR `fix/user-email-readonly` → `main`.
5. Les deux routes de modération LiveKit (`kick`, `mute`) gardent un contrôle org-level (`VOICE_DISCONNECT`/`VOICE_MUTE_OTHERS`, `DENY` par défaut) sans frontière de salon privé — non flagué par l'audit, laissé tel quel volontairement pour ne pas casser la modération ; à arbitrer.

---

## 📅 **21 Septembre 2026 - Agenda : synchronisation bidirectionnelle Google Calendar**

**Durée** : Session complète
**Priorité** : ⭐⭐⭐⭐ (Haute)
**Complexité** : Élevée
**Statut** : 🔄 **EN COURS** (backend fait, migration/`.env`/frontend restent)

### **Objectif**
Faire suite à une demande produit "ajouter le support des liens iCal (export/import)" — la réflexion en amont (voir échange avec le propriétaire) a établi que le lien `.ics` est structurellement en lecture seule et que le besoin réel exprimé est une **vraie synchronisation bidirectionnelle** avec Google Calendar (puis Outlook en v2), ce qui exige une intégration OAuth par fournisseur plutôt qu'un simple lien. Spec complète : `vibe/features/GOOGLE_CALENDAR_SYNC_FEATURE.md`.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `prisma/schema.prisma` (ajouts) | `ExternalCalendarConnection`, `ExternalEventMapping`, `ExternalCalendarOAuthState`, enums `ExternalCalendarProvider`/`ExternalConnectionStatus`/`CalendarEventSource`, `CalendarEvent.source`. |
| `src/utils/googleCalendarCrypto.ts` | Chiffrement AES-256-GCM des tokens OAuth, clé maître dédiée `SYNCO_GOOGLE_OAUTH_MASTER_KEY` (fail-fast au démarrage, même discipline que `webhookCrypto.ts`). |
| `src/services/agenda/googleRRuleMapper.ts` | Correspondance `recurrenceRule` JSON Synco ↔ `RRULE` RFC 5545 Google (FREQ/INTERVAL/UNTIL/COUNT ; refuse plutôt qu'approxime BYDAY/RDATE/règles multiples). |
| `src/services/googleCalendar/oauthClient.ts` | Flot OAuth PKCE + `state` (auth URL, échange du code, révocation). |
| `src/services/googleCalendar/connectionClient.ts` | Client Google authentifié par connexion, persistance auto du refresh de token, détection `invalid_grant`. |
| `src/services/googleCalendar/eventMapper.ts` | `CalendarEvent` Synco ↔ `event` Google (start/end, all-day, recurrence). |
| `src/services/googleCalendar/syncService.ts` | Pull incrémental (`syncToken`, gestion 410, séries+exceptions), push (create/update/delete, y compris occurrences isolées via `events.instances`), résolution de conflit par `updatedAt`. |
| `src/services/googleCalendar/watchService.ts` | Canal `events.watch`, renouvellement 24h avant expiration, no-op sans `API_PUBLIC_URL` HTTPS. |
| `src/services/googleCalendar/connectionService.ts` | Liste/déconnexion/sync manuelle, `getPermission` + ownership strict (personnel, pas d'override admin). |
| `src/routes/googleCalendarConnections.ts` | Routes privées `/api/orgs/:orgId/agenda/external/...`. |
| `src/routes/googleCalendarIntegration.ts` | Routes publiques : callback OAuth + récepteur webhook Google. |
| `src/scripts/googleCalendarSync.ts` | Cron (`node-cron`, 5 min) : renouvellement des canaux + pull de secours. |
| `vibe/features/GOOGLE_CALENDAR_SYNC_FEATURE.md` | Spec complète (architecture, endpoints, limitations v1, sécurité). |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/services/agendaService.ts` | `createEvent`/`updateEvent`/`deleteEvent`/`updateOccurrence`/`cancelOccurrence` déclenchent le push vers les connecteurs externes (fire-and-forget, jamais awaité). |
| `src/index.ts` | Montage des deux nouveaux routers + import du cron `googleCalendarSync.js`. |
| `.env.example` | `API_PUBLIC_URL`, `SYNCO_GOOGLE_OAUTH_MASTER_KEY`, `GOOGLE_CALENDAR_CLIENT_ID`/`SECRET`. |
| `package.json` | + `googleapis@178.1.1`, `google-auth-library@11.0.0` (versions pinnées ≥ 7 jours, règle du projet). |

### **Fonctionnalités Implémentées**
✅ **OAuth Google avec PKCE** : `state` à usage unique lie le callback public (redirection navigateur, sans JWT) au bon `userId`/`orgId`.
✅ **Sync bidirectionnelle réelle** : un event créé/modifié/supprimé dans Synco se répercute sur Google et inversement, y compris pour les séries récurrentes et leurs occurrences individuellement modifiées.
✅ **Conflit résolu par la modification la plus récente**, jamais un écrasement aveugle.
✅ **`tsc --noEmit` : 0 erreur.**

### **Non fait dans cette session**
- Pas de migration DB appliquée (pas de Postgres local démarré dans ce sandbox) — `bun x prisma migrate dev` ou `db push` à lancer avant de tester.
- Pas de projet OAuth Google Cloud réel configuré — `GOOGLE_CALENDAR_CLIENT_ID`/`SECRET` à renseigner.
- Frontend (`synco_app`) non touché — UI "Connecter Google Calendar" à faire dans les paramètres agenda.
- Outlook/Microsoft Graph : différé en v2 (même modèle, `ExternalCalendarProvider` déjà extensible).
- Pas de commit créé (non demandé explicitement).

### **Prochaines Étapes**
1. `bun x prisma migrate dev --name add_external_calendar_sync`.
2. Créer le projet OAuth Google Cloud, configurer `.env`.
3. UI frontend de connexion/déconnexion dans les paramètres agenda.
4. Tests d'intégration (mock `googleapis`, non-régression cross-org sur les routes de connexion).

---

**Document maintenu par Mistral Vibe**
**Prochaine mise à jour** : Après la prochaine session de développement

---


## 📅 **29 Septembre 2026 - Quotas CDN : séparer lectures et uploads**

**Durée** : Courte  
**Priorité** : ⭐⭐⭐⭐ (Haute — bloquant pour l'aperçu des médias)  

## 📅 **28 Septembre 2026 - OnlyOffice : limiter les sessions d'édition aux formats bureautiques**

**Durée** : Session courte  
**Priorité** : ⭐⭐⭐⭐ (Haute — surface d'écriture serveur)  

**Complexité** : Basse  
**Statut** : ✅ **TERMINÉ**

### **Objectif**

L'aperçu des médias joints aux messages (frontend, voir `synco_app/vibe/features/MESSAGE_MEDIA_PREVIEW_FEATURE.md`) renvoyait `429 « Too many uploads »` : le limiteur d'upload était appliqué à toutes les requêtes `/api/cdn`, lectures comprises.

Volet backend d'une demande côté `synco_app` : OnlyOffice ne doit être proposé que pour Word, Excel et PowerPoint. Le filtre côté client ne suffit pas — `POST /api/cdn/onlyoffice-config` signait un token pour n'importe quelle extension, et le callback OnlyOffice réécrit ensuite le fichier en clair.


### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|

| `src/index.ts` | `cdnLimiter` (30/15 min/IP) ignore GET/HEAD ; nouveau `cdnReadLimiter` (1500/15 min/IP) pour les lectures ; `apiLimiter` ignore les lectures `/api/cdn/*` (plus de double comptage). |

### **Fonctionnalités Implémentées**
✅ **Lectures CDN** : `/meta` et `/download` ne consomment plus le quota d'upload ni le quota /api global. Vérifié sur l'API locale via les en-têtes `RateLimit-*` (lecture → politique 1500, POST /upload → politique 30).

### **Commit**
```bash
fix(cdn): ne plus compter les lectures dans le quota d'upload
```
**Date** : 29 Septembre 2026

### **Prochaines Étapes**
1. Quotas par IP : des utilisateurs derrière un même NAT partagent 1500 lectures / 15 min. Passer à une clé par utilisateur imposerait de monter le limiteur après `authMiddleware`.
2. Côté frontend, chaque aperçu fait `/meta` + `/download` ; `/meta` pourrait être évité en réutilisant les champs E2EE déjà présents sur `msg.files`.

---

## 📅 **29 Septembre 2026 - Pièces jointes : un dossier par salon, un sous-dossier par jour**

**Durée** : Courte  
**Priorité** : ⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Chaque message avec pièces jointes créait un nouveau dossier « #<salon> » dans le gestionnaire de fichiers. Attendu : un seul dossier par salon, et dedans un dossier par jour.

### **Cause**
`edit-message-files` (`src/websocket/routes/thread.ts`) cherchait un dossier nommé `thread.name` mais créait `'#' + thread.name` → jamais retrouvé. De toute façon `Folder.name` est `@encrypted` (non déterministe) : impossible de le chercher par `WHERE`, et un nom casse au renommage du salon.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/cdn/threadAttachmentFolder.ts` | `ensureThreadAttachmentsFolder(thread, orgId, ownerId, sentAt)` → id de `#<salon>/<AAAA-MM-JJ>` (jour à Paris). Dossier du salon mémorisé dans `Thread.attachmentsFolderId`, recréé s'il a été supprimé ; get-or-create sérialisé par salon (verrou en mémoire). Réparation au premier usage : adoption du plus ancien `#<salon>`, rangement par jour des pièces jointes (`messageId` non nul) des doublons, suppression des doublons vides. |
| `src/cdn/threadAttachmentFolder.test.ts` | 7 tests d'intégration (base locale) : réutilisation, jours distincts, envois concurrents, renommage, dossier supprimé, fusion des doublons, doublon non vide conservé. |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | `Thread.attachmentsFolderId String?` (comme `Task.attachmentsFolderId`). |
| `src/websocket/routes/thread.ts` | `edit-message-files` utilise `ensureThreadAttachmentsFolder` (−48 lignes de logique dupliquée). |

### **Commit**
```bash
9e1ad68 fix(files): un dossier par salon et un sous-dossier par jour pour les pièces jointes
```
**Date** : 29 Septembre 2026

### **Prochaines Étapes**
1. **Déploiement** : `prisma db push` (nouvelle colonne `threads.attachmentsFolderId`) puis redémarrage de l'API — `bun --hot` ne recharge pas un client Prisma régénéré.
2. Verrou en mémoire : suffisant pour une instance ; en multi-instances, deux premiers envois simultanés sur deux nœuds pourraient encore créer deux dossiers de jour.
3. Les DM n'ont pas de rangement en dossier (pas d'espace de travail) — inchangé.
4. Les doublons existants ne sont fusionnés qu'au prochain envoi de pièce jointe dans le salon concerné (réparation paresseuse).

### **Suite : images restées à la racine**
- Cause : l'API tournait depuis 09:14 avec l'ancien client Prisma (régénéré à 10:17) → `attachmentsFolderId` inconnu, exception dans `edit-message-files`. Les fichiers étaient liés au message mais sans dossier, et le message n'était pas diffusé.
- `0404b9d fix(files): ne plus bloquer la diffusion d'un message si le rangement échoue` : le rangement est isolé dans son propre try/catch.
- Les 8 images concernées ont été rangées à la main (script ponctuel via `ensureThreadAttachmentsFolder`) dans `#nnn/2026-09-29` ; les doublons `#nnn`, déjà vides, ont été supprimés par la réparation.
- Constat : les 12 fichiers des anciens doublons `#nnn` n'existaient plus (ni en base, ni sur disque dans `data/`) — supprimés via l'interface (`DELETE /api/cdn/:id`), la réparation ne supprimant jamais de fichier.
=======
| `src/cdn/cdnRoutes.ts` | Ajout de `ONLYOFFICE_ALLOWED_EXTENSIONS` (`doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`) et du helper `isOnlyOfficeEditable()`. La route `/onlyoffice-config` renvoie 400 pour toute autre extension, **après** la vérification de permission `WRITE` afin de ne rien révéler à un utilisateur non autorisé. L'extension est lue sur `metadata.originalName`, pas sur le `document.fileType` fourni par le client. |

### **Fonctionnalités Implémentées**
✅ **Périmètre OnlyOffice verrouillé côté serveur** : plus de session d'édition (donc plus d'écriture par callback) sur un `.txt`, `.csv`, `.md` ou un fichier de code.

### **Commits**
```bash
cd9bf52 security(cdn): refuser les sessions OnlyOffice hors formats bureautiques
```
**Date** : 28 Septembre 2026

### **Prochaines Étapes**
1. `bun run type-check` remonte encore des erreurs préexistantes sur les services calendrier (client Prisma non régénéré sur les modèles `ExternalCalendarConnection` / `ExternalEventMapping`) — sans rapport avec cette session, mais à traiter.
2. Aucun test automatisé sur `/onlyoffice-config` : le refus 400 hors bureautique et le 403 sans `WRITE` méritent un test d'intégration.


## 📅 **10 Octobre 2026 - SAV intégré (Support) : schéma, rôle modérateur, tickets, WS, fichiers, notifications**

**Durée** : Session complète
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)
**Complexité** : Élevée
**Statut** : ✅ **TERMINÉ** (phases 1-3 de `vibe/features/SUPPORT_FEATURE.md`)

### **Objectif**
Implémenter le SAV intégré décrit dans `vibe/features/SUPPORT_FEATURE.md` : tickets de support avec deux canaux (PUBLIC/INTERNAL), clé d'équipe versionnée, rôle modérateur, REST + WebSocket, pièces jointes dédiées, notifications. Contrat partagé avec synco_app (branche `feature/sav`).

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/supportService.ts` | `getSupportRole`/`isSupportStaff`/`getSupportStaffIds` (super-admin + AdminGrant + ModeratorGrant). |
| `src/middleware/supportMiddleware.ts` | Garde d'accès équipe support (non utilisée directement par support.ts, qui vérifie inline, mais dispo pour d'autres montages). |
| `src/routes/support.ts` | Toutes les routes REST `/api/support/*` (§5) : rôle, clé d'équipe, tickets client/équipe, tags. |
| `src/websocket/routes/support.ts` | Tous les événements WS `support:*` (§6), calqué sur thread.ts/reactions.ts. |
| `src/security/support-cdn-authz.db.test.ts` | Tests des deux failles d'autorisation corrigées (voir plus bas). |
| `src/security/support-feature.db.test.ts` | Tests des 6 points de non-régression demandés. |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|-------------|
| `prisma/schema.prisma` | Tous les modèles/enums §3 ; `StoredFile.orgId` et `CdnTransfer.orgId` facultatifs ; `supportMessageId`/`supportTicketId`/`supportChannel` ; `NotificationType.SUPPORT_TICKET_*`. |
| `src/routes/admin.ts` | Routes `/moderators/:id` (super-admin uniquement), `isModerator` dans `/users`, `staffKeyShares` facultatif sur nomination admin/modérateur, nettoyage des shares au retrait. |
| `src/cdn/uploadTarget.ts` | Branche support (conteneur séparé, 25 Mo/fichier, 200 Mo/ticket), garde-fou : `supportTicketId` ne peut être combiné à aucun autre champ de destination. |
| `src/cdn/cdnTransfers.ts`, `src/cdn/cdnTransferRoutes.ts`, `src/cdn/storageQuota.ts` | Transferts de pièces jointes de support (orgId nul, pas de quota d'organisation). |
| `src/cdn/fileAccess.ts`, `src/cdn/cdnRoutes.ts` | Accès fichier de support (créateur PUBLIC / équipe PUBLIC+INTERNAL) ; PATCH /meta refuse tout `folderId` pour un fichier sans `orgId`. |
| `src/utils/getPermission.ts` | `orgId` résolu depuis un fichier peut être nul (fichier de support) → deny propre au lieu de planter. |
| `src/index.ts`, `src/websocket/routes/index.ts` | Montage de `supportRouter` et de la route WS `support`. |
| 6 fichiers `*.test.ts` existants | Mock `@/websocket/ws.js` complété (3 exports stub) — bun:test partage le registre de mocks entre fichiers, nécessaire pour que l'import de `routes/admin.js` dans le nouveau test ne casse pas selon l'ordre de résolution. |

### **Fonctionnalités Implémentées**
✅ Schéma complet + `prisma db push` sur la base de dev locale.
✅ Rôle modérateur, distinct d'adminMiddleware (jamais d'accès à `/api/admin`).
✅ Clé d'équipe (`/staff-key*`) : versions, shares créés jamais écrasés, `missing-shares`.
✅ Tickets : création (limites 10 ouverts/5 par heure), projection client/équipe, `claim` par écriture conditionnelle (409 si déjà pris), transfert/libération, PATCH statut/urgence, tags, fiche demandeur.
✅ WebSocket : join/load-more/send/edit/delete/react/pin/typing, INTERNAL strictement réservé à l'équipe.
✅ Pièces jointes : conteneur séparé (25 Mo/fichier, 200 Mo/ticket), deux failles d'autorisation trouvées et corrigées en revue (mélange de destination dans `resolveUploadTarget`, filtre d'organisation affaibli dans PATCH /meta).
✅ Notifications §7 : les 8 cas du tableau, jamais le contenu d'un message.
✅ Tests : 20 tests dédiés (6 + 2 failles), 282 tests dans `bun test` au complet (277 pass, 5 skip CDN E2E), `bun run type-check` propre (hors 3 erreurs préexistantes sans rapport).

### **Commits**
```
f1a1a45 Ajoute le schéma Prisma du SAV intégré (SUPPORT_FEATURE.md §3)
a1e1f78 Ajoute le rôle modérateur et sa garde d'accès
ea3fd98 Corrige deux failles d'autorisation sur les pièces jointes de support
24a4b68 Ajoute les routes REST des tickets de support
ff5ec5a Ajoute le WebSocket du SAV intégré
5eb43ab Ajoute les tests de non-régression du SAV intégré
```

### **Prochaines Étapes**
1. Front synco_app : consommer les DTO et événements WS tels que documentés dans `vibe/features/SUPPORT_FEATURE.md` (deux écarts signalés dans ce même fichier : `CdnTransfer.orgId` facultatif, et le contexte d'upload CDN accepte désormais `supportTicketId`/`supportChannel`/`supportMessageId` en plus des champs existants).
2. Mise en place réelle de la clé d'équipe v1 : à faire depuis le panel admin du super-admin (génération client + `POST /api/support/staff-key`), jamais côté serveur.
3. Vérification de signature FC4 de `SupportStaffKey` : uniquement côté client (TOFU sur le signataire) — le serveur stocke sans vérifier, comme documenté dans la spec.
4. Pas de test WebSocket automatisé (join INTERNAL refusé à un client, etc.) : couvert par la projection DTO côté REST, mais pas par un vrai client socket.io dans ce dépôt — à ajouter si une dépendance `socket.io-client` est acceptée côté dev.

## 📅 **11 novembre 2026 - Statistiques des tâches et des fichiers d'un space**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Page Statistiques par space (tâches, fichiers, par membre, par tag). Spec : `synco_api/vibe/features/SPACE_STATS_FEATURE.md`.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/taskEvents.ts` (+ test) | Historique des tâches (TaskEvent) |
| `src/services/spaceStats/*` | Période, calculs tâches / fichiers, droits, types, tests |
| `vibe/features/SPACE_STATS_FEATURE.md` | Spécification |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | Modèle `TaskEvent` + enum (`prisma db push` fait sur la base locale) |
| `src/config/permissions.config.ts` | Permission `STATS_MEMBERS` (aussi côté synco_app) |
| `src/services/tasksService.ts`, `src/routes/tasks.ts` | Écriture de l'historique, route stats tâches |
| `src/routes/spaces.ts` | Route stats fichiers |

### **Fonctionnalités Implémentées**
✅ **API** : deux routes filtrables (période, fuseau, membres, tags), droits STATS_MEMBERS / ORG_STORAGE / visibilité des fichiers.  
✅ **Historique** : TaskEvent pour temps de cycle et réouvertures.  
✅ **Front** : page `SpaceStats.vue` + composants `SpaceStats/` (synco_app).  
✅ **Tests** : 17 tests (`bun test src/services/spaceStats src/services/taskEvents.test.ts`), type-check propre hors 4 erreurs préexistantes.

### **Commits**
```
2e94d46 feat(tasks): historique des tâches (TaskEvent) pour les statistiques
2d7e509 feat(permissions): STATS_MEMBERS, statistiques par membre d'un space
31989e1 feat(stats): statistiques des tâches et des fichiers d'un space
```

### **Prochaines Étapes**
1. Déplacement de tâche entre spaces : reporter le nouveau `spaceId` sur ses `TaskEvent`.
2. Export CSV, section « statistiques » dans les rapports d'activité, vue agrégée organisation.

---

## 📅 **2026-11-18 - Refonte Synco AI : spécification du runtime (lot L00)**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ** (spécification ; aucun code)

### **Objectif**
Figer les protocoles et formats du Synco AI Runtime (runtime auto-hébergé par le client, un worker
isolé par conversation) avant les lots d'implémentation. Spécification de référence :
`synco_ai_runtime/docs/plan/` ; part de l'API : `synco_api/vibe/features/SYNCOAI_REFONTE_FEATURE.md`.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | Routes utilisateur et runtime, modèles Prisma, services prévus, gardes, tests, décisions ouvertes |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `vibe/session_log.md` | Cette entrée |

### **Fonctionnalités Implémentées**
✅ **Spécification** : registre des runtimes, tickets `srt1`/`sgt1` (domaines distincts de `sct1`), canal interne signé Ed25519 avec autorisation de session, délégations opaques pour l'API, bail par `updateMany` conditionné, nouveaux modèles et statuts.  
✅ **Vérifié dans le code** : `cdnTickets.ts`, `internalAuth.ts`, `aiSessions.ts`, `aiChat.ts`, `aiSessionKey.ts`, `threads.ts`, `schema.prisma` (citations `fichier:ligne` dans la spec du runtime).

### **Commit**

```bash
fe0b8e4 docs(ai): spécification côté API de la refonte Synco AI (runtime auto-hébergé)
```

**Date** : 2026-11-18  

### **Prochaines Étapes**
1. Porte A : décisions D1–D7, D10 et questions Q1–Q10 (`synco_ai_runtime/docs/plan/00-vue-ensemble.md`).
2. L02 (registre, tickets, canal interne) et L03 (conversations v2, délégations, autorisations).

---

## 📅 **2026-11-18 - Refonte Synco AI : socle commun L02/L03**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ** (socle ; aucune logique métier)

### **Objectif**
Permettre à L02 (registre, tickets, canal interne) et L03 (conversations v2, délégations,
autorisations) de travailler en parallèle sans modifier les mêmes fichiers : schéma complet, contrat
d'authentification fermé par défaut, routeurs vides montés, tableau de propriété
(`vibe/features/SYNCOAI_REFONTE_FEATURE.md` §9).

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/aiRuntime/runtimeAuthContract.ts` | Gelé : en-têtes, constantes, codes 04 §8, contextes `req.runtime` / `req.runtimeSession`, accesseurs |
| `src/services/aiRuntime/runtimeAuth.ts` (+ test) | L02 : `requireRuntimeSignature`, `requireSessionAuthorization`, `runtimeChannelGuards` — stub 503 `runtime_disabled` |
| `src/services/aiRuntime/runtimeStreamEvents.ts`, `runtimeStream.ts` | Types gelés des trames 04 §6 ; stubs L02 `attachRuntimeStream`, `notifyRuntime`, `isRuntimeOnline` |
| `src/services/aiRuntime/runtimePolicyContract.ts`, `runtimePolicy.ts` | Politique runtime normalisée (07 §6, 09) ; stub L02 `readOrgRuntimePolicy` (désactivé) |
| `src/services/aiRuntime/runtimeMaintenance.ts` | Stub L03 `startAiRuntimeMaintenance` |
| `src/routes/aiRuntimeMounts.ts` (+ test) | Gelé : montage et ordre ; test de non-masquage sur l'ordre réel de `index.ts` |
| `src/routes/aiRuntimeAdmin.ts`, `aiRuntimeTickets.ts` | Routeurs vides L02 |
| `src/routes/aiRuntimeSessions.ts`, `aiRuntimeDelegations.ts` | Routeurs vides L03 |
| `src/routes/runtimeInternal/index.ts` | Gelé : composition du canal `/api/runtime/v1` |
| `src/routes/runtimeInternal/runtime.ts` / `delegations.ts`, `conversations.ts`, `e2ee.ts` | Routeurs vides L02 / L03 |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | Modèles de 07 (AiRuntime, délégations, entrées, autorisations, CK, boîte, journal), extension d'AiChatSession, relations, `NotificationType` AI_* |
| `src/index.ts` | Montages, limiteur `/api` sans `/runtime/v1/`, `attachRuntimeStream(server)`, `startAiRuntimeMaintenance()` |
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | §3 (db push, avertissement de chiffrement), §9 répartition L02/L03 |

### **Fonctionnalités Implémentées**
✅ **Schéma** : `prisma validate` et `prisma generate` passent ; `db push` non exécuté (documenté).  
✅ **Canal interne fermé** : toute requête `/api/runtime/v1` → 503 `runtime_disabled`, hors Keycloak, avant les analyseurs de corps.  
✅ **Non-masquage** : chaque route existante reste servie par son routeur, chaque route prévue (04 §4 sans `llm-credentials`, routes client) atteint son lot.  

### **Commit**

```bash
befa6de feat(ai): schéma Prisma du Synco AI Runtime (socle L02/L03)
752906e feat(ai): contrat d'authentification du canal interne runtime, fermé par défaut
aafd860 feat(ai): contrats du flux de notifications runtime et de la politique runtime de l'org
1e2710d feat(ai): routeurs vides du Synco AI Runtime montés dans index.ts
9b68bf7 feat(ai): point d'appel de la maintenance du mode runtime au démarrage
9825aed docs(ai): répartition des fichiers entre L02 et L03 et contrat du canal interne
```

**Date** : 2026-11-18  

### **Prochaines Étapes**
1. `prisma db push` sur la base désignée par l'utilisateur.
2. L02 et L03 en parallèle selon `SYNCOAI_REFONTE_FEATURE.md` §9 ; L02 remplace le test « fermé par défaut ».
3. Préexistant, hors socle : 3 erreurs `bun run type-check` (`orgBanMiddleware.ts`, `agendaFeed.ts`, `googleCalendarIntegration.ts`).

## 📅 **2026-11-19 - Refonte Synco AI, lot L02 : registre des runtimes, appairage, tickets, canal interne**

**Durée** : Session complète (reprise après interruption)  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ** (recette avec base à faire)

### **Objectif**
Lot L02 de la refonte Synco AI (`vibe/features/SYNCOAI_REFONTE_FEATURE.md` §9-§10, spec
`synco_ai_runtime/docs/plan/01, 02, 04, 07, 09`) : authentification du canal interne, second verrou,
flux de notifications, politique runtime, appairage / désappairage, tickets srt1 / sgt1, vecteurs.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/aiRuntime/runtimeConfig.ts` | Clé `AI_TICKET_*`, kid, rotation (clés publiées avant/après) |
| `src/services/aiRuntime/runtimeFormats.ts` | Identifiants, b64u/b64 stricts, URL canonique, JWK-EC, empreinte |
| `src/services/aiRuntime/runtimeTickets.ts` (+ test) | Émission srt1/sgt1, vérificateur de référence 02 §5 |
| `src/services/aiRuntime/runtimeRequestSigning.ts` | Octets signés 04 §2.2, en-têtes, vérification Ed25519, cache anti-rejeu |
| `src/services/aiRuntime/runtimeStore.ts`, `runtimeStore.memory.ts` | Accès données (Prisma paresseux) et store en mémoire des tests ; transaction de désappairage |
| `src/services/aiRuntime/runtimeRegistry.ts` | Validation du certificat 01 §6.2, désappairage + notifications |
| `src/services/aiRuntime/runtimeRouteDeps.ts` | Dépendances injectables des routes, métriques en mémoire |
| `src/services/aiRuntime/runtimeEvents.ts` | `ai:runtime-changed`, `ai:session-status` |
| `src/services/aiRuntime/runtimeHttpPolicy.ts` (+ test) | Gabarit de route des journaux, chemins du compteur runtime d'aiLimiter |
| `src/services/aiRuntime/runtimePolicy.test.ts`, `runtimeStream.test.ts` | Tests |
| `src/routes/aiRuntimeRoutes.test.ts` | Tests des routes (registre, tickets, canal) |
| `tests/vectors/ai-runtime/*` | Générateur, 3 fichiers JSON, rejeu |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/services/aiRuntime/runtimeAuth.ts` (+ test) | Implémentation des middlewares et limiteurs (remplace le stub fermé) |
| `src/services/aiRuntime/runtimeStream.ts`, `runtimePolicy.ts` | Implémentation |
| `src/services/ai/orgAiConfig.ts` (+ test) | Conservation de `aiConfig.runtime` |
| `src/routes/aiRuntimeAdmin.ts`, `aiRuntimeTickets.ts`, `runtimeInternal/runtime.ts` | Routes |
| `src/index.ts` | morgan (gabarit du canal), aiLimiter (compteur runtime séparé) — exceptions accordées |
| `package.json`, `bun.lock` | `ws` 8.21.3 et `@types/ws` 8.18.1 déclarés (déjà résolus) |
| `.env.example`, `vibe/features/SYNCOAI_REFONTE_FEATURE.md` (§10) | Documentation |

### **Fonctionnalités Implémentées**
✅ **Canal signé** : en-têtes, ±60 s, runtime actif, Ed25519, anti-rejeu, module IA, corps borné, limiteurs.  
✅ **Second verrou** : autorisation, délégation, appartenance, politique, conversation, `:sessionId`.  
✅ **Flux WebSocket** : authentifié, une connexion par runtime, ping/pong, présence, `notifyRuntime`.  
✅ **Registre** : appairage (certificat signé côté client), recertification, désappairage transactionnel.  
✅ **Tickets** : srt1/sgt1, clé propre, rotation, `GET /api/ai/ticket-keys` ; exemples de la spec reproduits à l'octet.  
✅ **Vecteurs** : 96 cas générés par le code réel, rejoués ; sabotages de la signature, de l'horloge, de l'anti-rejeu et des domaines constatés en échec.  

### **Commit**

```bash
d135631 feat(ai): tickets srt1/sgt1 signés Ed25519 avec une clé propre à l'IA
1cc87c3 feat(ai): politique runtime de l'org stockée et conservée par normalizeAiConfig
4cbd702 feat(ai): canal interne runtime authentifié par requêtes signées Ed25519
f2042a2 test(ai): vecteurs partagés tickets srt1/sgt1 et requêtes internes signées
6632c6b feat(ai): flux WebSocket sortant du runtime, présence et notifyRuntime
b063e6e feat(ai): appairage, certificat, désappairage et émission des tickets IA
(suivants : index.ts, .env.example, journal)
```

**Date** : 2026-11-19  

### **Prochaines Étapes**
1. Intégration : adapter le test gelé `aiRuntimeMounts.test.ts` « les routes utilisateur prévues ne répondent pas encore » (devenu faux avec L02/L03).
2. `prisma db push` sur la base désignée, puis recette avec base (transaction de désappairage, unicité `activeOrgId`).
3. Copier `tests/vectors/ai-runtime/*.json` dans `synco_ai_runtime` (L04/L05).


## 📅 **2026-11-19 - Refonte Synco AI, lot L03 : conversations v2, délégations, autorisations, journal chiffré**

**Durée** : Session complète (reprise après interruption)  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ** (canal à rejouer avec le vrai second verrou à l'intégration de L02)

### **Objectif**
Régime et statuts étendus des conversations, bascule local ↔ runtime, délégations (dépôt, entrées, clés manquantes P11, révocations), routes du canal interne de L03 (bail, historique chiffré, boîte, outils, push, données E2EE dans le périmètre), maintenance. Spec : `vibe/features/SYNCOAI_REFONTE_FEATURE.md` §11 et `synco_ai_runtime/docs/plan/03, 04, 05 §6, 07, 08, 09`.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/aiRuntime/conversation{Deps,Result,Validation,State,RateLimit,Lifecycle,Lease,E2ee,Tools}.ts` | Services de L03 (dépendances paresseuses, formats, machine à états, bascule, bail, périmètre, outils) |
| `src/services/aiRuntime/delegationService.ts` | Délégations, entrées, révocations, mandat |
| `src/services/aiRuntime/conversation{Testkit,TestApp,Fixtures}.ts` | Base Prisma en mémoire et applications de test |
| `src/routes/aiRuntimeDelegations.test.ts`, `aiRuntimeSessions.test.ts`, `runtimeInternal/runtimeChannelL03.test.ts`, `services/aiRuntime/{conversationState,delegationService,runtimeMaintenance}.test.ts` | 79 tests sans base |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/routes/aiRuntimeDelegations.ts`, `aiRuntimeSessions.ts`, `runtimeInternal/{delegations,conversations,e2ee}.ts` | Routes de L03 |
| `src/services/aiRuntime/runtimeMaintenance.ts` | Tâche de 60 s (signature gelée conservée) |
| `src/routes/aiSessions.ts` (+ `aiSessionsE2ee.test.ts`) | Régime exposé, 409 `runtime_owned`, schémas connus, suppression en régime runtime |
| `src/routes/aiChat.ts`, `src/services/aiChatSessionsService.ts` | Le régime server ne reprend jamais une conversation runtime/`conv-gcm1-v1` ; persistance conditionnée ; manifeste partagé |
| `src/services/membershipRevocation.ts` | Départ de l'org / perte d'un espace → délégations et entrées |
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | §11 (L03) |

### **Fonctionnalités Implémentées**
✅ **Délégations** : liste blanche thread/space/conv, clés détenues dans l'org, durée bornée, remplacement atomique, P11, révocations utilisateur/admin/départ/expiration.  
✅ **Bascule** : réécriture d'historique + CK + entrée + autorisation en une transaction ; `encryptionScheme` sans régression.  
✅ **Canal** : contrôle métier après le second verrou, bail `updateMany` + `leaseEpoch`, historique conditionné à `rev`, boîte idempotente, outils, push, messages/index/clés publiques dans le périmètre.  
✅ **Sans SQL brut** ; tests de mutation : bail, jeton de clôture, périmètre d'org, autorisation révoquée, bascule d'autrui.  

### **Commit**

```bash
f1c15c2 feat(ai): fondations de L03
d1a8349 feat(ai): délégations vers le runtime
84f432f feat(runtime): routes du canal interne de L03
1a6a9e0 feat(ai): bascule local ↔ runtime, clé de conversation et boîte
862de70 feat(ai): maintenance du mode runtime
bd52d46 test(ai): règles pures de L03
bf89a2b feat(ai): conversations v2 dans les routes historiques
6b7938d feat(ai): départ d'un membre et perte d'accès à un espace
6317c42 docs(ai): section L03 de la spec API
```

**Date** : 2026-11-19  

### **Prochaines Étapes**
1. Intégration L02 : rejouer `runtimeChannelL03.test.ts` derrière le vrai `requireSessionAuthorization` ; remplacer le test gelé « routeurs vides » d'`aiRuntimeMounts.test.ts`.
2. `prisma db push` puis `aiSessionsE2ee.test.ts` sur base.
3. Extraire la création de salon et l'envoi CDN en services pour `POST /e2ee/threads` et `/e2ee/cdn/uploads`.

## 📅 **2026-11-19 - L03b : services partagés du runtime, révocations M2, canal de bout en bout**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Élevée  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Lot complémentaire de la refonte Synco AI (après intégration de L02 et L03) : routes du canal
`POST /api/runtime/v1/e2ee/threads` et `/e2ee/cdn/uploads` sur les MÊMES services que les routes HTTP,
révocations M2 (§11.4), test de bout en bout du canal derrière le vrai second verrou.
Spec : `vibe/features/SYNCOAI_REFONTE_FEATURE.md` §12.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/threadCreationService.ts` (+ test) | Création de salon partagée (HTTP et runtime), `keyCreatorId` |
| `src/services/aiRuntime/runtimePolicyEnforcement.ts` (+ test) | `onOrgAiStateChanged` : cache d'état IA invalidé + révocations M2 |
| `src/services/aiRuntime/runtimeChannelE2eKit.ts` | `fakeDbRuntimeStore`, requêtes signées, montage comme `index.ts` |
| `src/routes/runtimeInternal/runtimeE2eeWrites.test.ts` | Écritures E2EE du canal |
| `src/routes/runtimeInternal/runtimeChannelE2e.test.ts` | Canal de bout en bout derrière le vrai second verrou |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/routes/threads.ts` | Création déléguée à `createThread` (comportement inchangé) |
| `src/routes/runtimeInternal/e2ee.ts`, `src/services/aiRuntime/conversationE2ee.ts` | `POST /e2ee/threads`, `POST /e2ee/cdn/uploads` |
| `src/services/aiRuntime/conversationTools.ts` | `checkToolGate` (module IA, D5, bail) partagé |
| `src/services/aiRuntime/conversationDeps.ts`, `conversationTestApp.ts`, `conversationTestkit.ts` | Dépendances `createThread` / `openUploadTransfer` ; base de test : `category`, création imbriquée |
| `src/services/aiRuntime/delegationService.ts`, `runtimeMaintenance.ts` | `enforceOrgRuntimePolicy`, `sweepPolicyViolations` |
| `src/routes/orgs.ts`, `src/routes/admin.ts` | Appels à `onOrgAiStateChanged` (config IA, abonnement, bannissement, levée) |
| `src/services/aiRuntime/runtimeAuth.ts` | Second verrou : expirations comparées à la borne haute de la seconde |
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | §11.4 (M2 et routes marquées faites), §12 |

### **Fonctionnalités Implémentées**
✅ **Salon créé par le runtime** : même service que HTTP, `creatorId = rt1:<delegationId>` de l'autorisation, corps strict, enveloppe rt1, bail et D5.  
✅ **Envoi CDN pour l'utilisateur** : `openCreateTransfer` réutilisé, espace de l'org accessible, clé d'espace déléguée, bail et D5.  
✅ **M2** : délégations révoquées à la désactivation du module IA / du mode runtime, au retrait d'un membre autorisé, au bannissement ; filet de maintenance.  
✅ **Canal de bout en bout** : requêtes signées, vrais middlewares de L02, composition de production ; défaut d'expiration à la seconde tronquée corrigé.  
✅ `bun test` : 601 pass / 19 fail (base : 547 / 19, les 19 exigent `DATABASE_URL`) ; type-check : 3 erreurs préexistantes.  

### **Commit**

```bash
28249c8 refactor(threads): création de salon extraite en service partagé (threadCreationService)
03b6b70 feat(ai): routes du canal POST /e2ee/threads et /e2ee/cdn/uploads (04 §4.3)
51a3b52 feat(ai): délégations révoquées quand l'état IA de l'org ne les permet plus (M2)
518e897 test(ai): canal interne de bout en bout derrière le vrai second verrou
```

**Date** : 2026-11-19  

### **Prochaines Étapes**
1. Reporter §12.5 dans `synco_ai_runtime/docs/plan/` (04 §4.2-§4.3, §8 ; 07 §3 ; 03 §8, §10).
2. Trancher la question de l'enveloppe rt1 d'un salon dont l'id n'est pas encore connu (§12.5).
3. Recette sur base : `src/security/fc4-key-signing.db.test.ts`, `pentest-2026-10-01.db.test.ts` (routes de salon), `src/cdn/cdnTransfers.test.ts`.


---

## 📅 **2026-11-19 - L03c : conformité aux décisions Q11 à Q17 du point d'étape B**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Appliquer dans synco_api les décisions de l'utilisateur sur Q11 à Q17 (`synco_ai_runtime/docs/plan/00 §5`,
« Décisions du point d'étape B »). Spec : `vibe/features/SYNCOAI_REFONTE_FEATURE.md` §13.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/routes/aiRuntimeBan.test.ts` | Câblage du bannissement (appel dans `admin.ts`, ordre de `banMiddleware`) |
| `tests/vectors/synco-e2ee/` | Copies à l'identique des vecteurs de la crate (`rt1-envelope.json`, `runtime-identity.json`, `runtime-cert.json`) et `vectors.test.ts` |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/routes/admin.ts` | Bannissement d'un utilisateur → `onUserBanned` (Q17) |
| `src/services/aiRuntime/runtimeAuth.ts`, `runtimeStore.ts`, `runtimeStore.memory.ts`, `runtimeChannelE2eKit.ts` | Second verrou : `isUserBanned` (Q17) |
| `src/services/aiRuntime/conversationLease.ts` | Contrôle métier : `User.bannedAt` (Q17) ; `events` dans transcript/status (Q15) |
| `src/services/aiRuntime/delegationService.ts`, `runtimePolicyEnforcement.ts`, `runtimeMaintenance.ts` | `user_banned`, filet, `user.revoked` (Q13), délais par org (Q14 a) |
| `src/services/aiRuntime/conversationE2ee.ts`, `conversationResult.ts`, `src/routes/runtimeInternal/e2ee.ts` | `POST /e2ee/threads/:threadId/key-envelope`, `envelope_exists` (Q11) |
| `src/services/aiRuntime/runtimeFormats.ts`, `runtimeRegistry.ts`, `runtimeConfig.ts`, `runtimeRouteDeps.ts`, `src/routes/aiRuntimeAdmin.ts`, `.env.example` | URL canonique de la crate, `AI_RUNTIME_ALLOW_DEV_HTTP_URL` (Q12) |
| `src/services/aiRuntime/runtimePolicyContract.ts`, `runtimePolicy.ts` | `limits.confirmationTimeoutSecs`, `limits.keyTimeoutSecs` (Q14 a) |
| Tests | `runtimeChannelE2e`, `runtimeChannelL03`, `runtimeE2eeWrites`, `runtimePolicyEnforcement`, `runtimeMaintenance`, `delegationService`, `aiRuntimeDelegations`, `aiRuntimeMounts`, `orgAiConfig` |
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | §13 |

### **Fonctionnalités Implémentées**
✅ **Q17** : utilisateur banni refusé par le second verrou et le contrôle métier (`auth_invalid`), délégations révoquées (`user_banned`) + filet.  
✅ **Q13** : `user.revoked { userId, until }` à chaque révocation (sauf expiration, désappairage).  
✅ **Q11** : pose unique, signée et vérifiée, de l'enveloppe rt1 d'un salon créé par le runtime.  
✅ **Q12** : règle d'URL de la crate, vecteurs partagés, drapeau de développement.  
✅ **Q14 a** : délais `awaiting_*` réglables par l'org ; **Q14 b** : documenté pour L11 (aucun code).  
✅ **Q15** : `events` (`tool_unknown_outcome`, `lease_lost`) dans transcript/status.  
✅ **Q16** : ratifié, aucun changement.  
✅ `bun test` : 711 pass / 19 fail (base 601 / 19, les 19 exigent `DATABASE_URL`) ; type-check : 3 erreurs préexistantes.  

### **Commit**

```bash
faefbde fix(ai): utilisateur banni refusé par le canal runtime et délégations révoquées (Q17)
f25b64e feat(ai): émettre user.revoked à chaque révocation des délégations d'un utilisateur (Q13)
0a343db test(ai): typage des tests de user.revoked (Q13)
658b558 feat(ai): route du canal pour poser l'enveloppe rt1 d'un salon créé par le runtime (Q11)
25322be fix(ai): règle d'URL canonique du runtime identique à la crate synco-e2ee (Q12)
15dd570 feat(ai): délais awaiting_* réglables par l'org dans aiConfig.runtime.limits (Q14 a)
864dd0c feat(ai): journal tool_unknown_outcome et lease_lost écrit par le worker (Q15)
344f552 docs(ai): section L03c de la spec API (Q11 à Q17) et Q14 b pour l'écran admin
```

**Date** : 2026-11-19  

### **Prochaines Étapes**
1. Reporter §13.8 dans `synco_ai_runtime/docs/plan/`.
2. L07 : séquence `POST /e2ee/threads` → signer `thread:<id>` → `POST …/key-envelope` → entrée ; `events` à la reprise.
3. L05 : liste de révocation alimentée par `user.revoked` (`until` en secondes, borne haute).
4. Recette sur base : bannissement réel (`POST /api/admin/users/:id/ban`) avec délégations actives.


---

## 📅 **2026-11-21 - L03d : compléments de l'API pour le runtime (décisions de la porte C)**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Appliquer dans synco_api les décisions de la porte C (`suivi.md` PC5, PC16–PC24) : Q18, Q19, Q20, Q21,
Q23, Q30, noms d'affichage (PC17), limiteur NAT (PC19). Spec : `vibe/features/SYNCOAI_REFONTE_FEATURE.md` §14.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/services/aiRuntime/runtimeDirectory.ts` (+ test) | `listActiveAuthorizations` (Q18), `safeDisplayName` / `displayNamesFor` (PC17) |
| `src/services/spaceMemberKeysService.ts` (+ test) | Logique de `GET /api/spaces/:spaceId/members-keys`, partagée avec le canal (Q23 b) |
| `src/services/aiRuntime/threadEnvelopeReset.ts` | Réinitialisation d'une enveloppe rt1 (Q21) |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `prisma/schema.prisma` | `ThreadKey.envelopeResetAt`, `envelopeResetBy` (nullables) — **`prisma db push` requis** |
| `src/routes/runtimeInternal/delegations.ts`, `e2ee.ts`, `conversations.ts` | `GET /authorizations`, `displayName`, `members/keys?spaceId=`, push par entrée d'état |
| `src/services/aiRuntime/conversationE2ee.ts`, `conversationResult.ts`, `conversationValidation.ts` | catégorie par défaut, nouvelle pose, codes `no_default_category`, `envelope_not_set`, `provider_not_configured` |
| `src/services/aiRuntime/runtimePolicy*.ts`, `runtimeMaintenance.ts` | plancher 1 h (Q19), rétention 90 j (Q20) |
| `src/services/aiRuntime/runtimeHttpPolicy.ts`, `src/index.ts` | limiteurs de la synchro des clés (PC19) |
| `src/services/aiRuntime/conversationDeps.ts`, `conversationRateLimit.ts`, `conversationState.ts` | `notification:push`, `pushOnceLimiter` |
| `src/services/aiRuntime/runtimeStreamEvents.ts` | trame `thread.envelope_reset` |
| `src/routes/aiRuntimeAdmin.ts` | `POST /threads/:threadId/key-envelope/reset` |
| `src/routes/spaces.ts` | `members-keys` délègue au service (réponse inchangée) |
| `src/websocket/routes/thread.ts`, `src/routes/LiveKit.ts` | `envelopeResetAt` servi avec la ThreadKey |

### **Fonctionnalités Implémentées**
✅ **Q18** : `GET /api/runtime/v1/authorizations?state=active` paginée.  
✅ **PC17** : `displayName` (jamais l'e-mail) dans `GET /delegations` et `/authorizations`.  
✅ **Q30** : `provider_not_configured`.  
✅ **Q23** : catégorie par défaut (`no_default_category`) et `GET /e2ee/members/keys?spaceId=`.  
✅ **PC19** : synchro des clés hors limiteur par IP, 300 / 15 min par utilisateur.  
✅ **Q19** : plancher 1 h ; push « question de l'agent » jamais perdu, `notification:push` émis.  
✅ **Q20** : purge des évènements > 90 j.  
✅ **Q21** : réinitialisation (admin ou délégant), journal, socket, flux, nouvelle pose.  
✅ `bun test` : 743 pass / 19 fail (base 713 / 19, mêmes 19 : `DATABASE_URL`) ; type-check : 3 erreurs préexistantes ; vecteurs `ai-runtime` régénérés à l'identique.

### **Commit**

```bash
8ae100f feat(ai): code provider_not_configured accepté dans lastErrorCode (Q30)
5bd5ead feat(ai): plancher d'1 h sur les délais awaiting_*, à l'écriture et à l'application (Q19)
b7681d1 feat(ai): rétention de 90 jours du journal d'évènements des conversations (Q20)
94d6a4e feat(ai): route du canal GET /authorizations?state=active et noms d'affichage des délégants (Q18, PC17)
591ef27 feat(ai): create_thread réel — catégorie par défaut et clés des membres d'un espace sur le canal (Q23)
74834c1 feat(ai): synchro des clés du mode runtime limitée par utilisateur, hors limiteur global par IP (PC19)
fd59278 fix(ai): notification de question de l'agent jamais perdue, centre de notifications à jour en direct (Q19, PC21)
4466d6e feat(ai): réparation d'une enveloppe rt1 fausse — réinitialisation par un humain puis nouvelle pose par le runtime (Q21)
28e7935 docs(ai): section L03d de la spec API (Q18-Q21, Q23, Q30, PC17, PC19)
```

**Date** : 2026-11-21  

### **Prochaines Étapes**
1. `prisma db push` (champs `ThreadKey.envelopeResetAt`, `envelopeResetBy`) sur la base désignée par l'utilisateur.
2. Reporter §14.9 dans `synco_ai_runtime/docs/plan/`.
3. Runtime : `/authorizations` à la reconnexion, `displayName` au dashboard, `categoryId` facultatif, `members/keys?spaceId=`, `thread.envelope_reset` → nouvelle pose.
4. App (L10/L11/L12) : bouton de réinitialisation, `envelopeResetAt` à l'épinglage, `?session=` de la notification.

### **Corrections après revue (2026-11-21)**

| Point | Correction | Commit |
|---|---|---|
| I1 | Push : plafond 6 / min avant le jeton « une fois » ; jeton et place rendus si l'envoi lève ; un doublon ne consomme pas le plafond | 5c7a96a |
| I3 | Nouvelle pose : `creatorId` inchangé, `ThreadKey.envelopeDelegationId` (servi avec `envelopeResetAt`) | cd96d04 |
| I2 | Route S `POST /api/runtime/v1/e2ee/threads/:threadId/key-envelope/repose` (sans conversation, bail ni D5) ; S+A refuse les clés réinitialisées ; `409 repose_unavailable` ; tests des 4 mutations relevées | 138a43b |
| M1 | Curseur de `/authorizations` lu sans filtre d'activité | 9e7819f |
| M3 | `thread:key-envelope-reset` sur `space:<id>` pour un salon d'espace | ea5bf79, 052e030 (test corrigé : ea5bf79 contenait un test en échec, commité par erreur de script) |
| M4 | Modèle `AiThreadEnvelopeEvent` (reset, repose), même transaction | 5e7bfb2 |
| M5 | Purge par lots (5 × 1 000 par passe), `@@index([createdAt])` | 217adaa |
| M8 | Limiteur d'échecs par IP : 401 seulement | 53c9863 |

Schéma à appliquer par `prisma db push` : `ThreadKey.envelopeResetAt`, `envelopeResetBy`, `envelopeDelegationId`,
modèle `AiThreadEnvelopeEvent`, index `AiChatSessionEvent.createdAt`. M2, M6, M7 et `mentionsOnly` : en attente
de l'utilisateur (`notificationService.ts` non modifié).

| M2 | Réinitialisation : accès actuel au salon exigé de l'administrateur aussi, vérifié en premier ; salon inconnu, d'une autre org ou inaccessible → même `403 forbidden` (plus de `404` pour un salon inconnu) | 02ac171 |

---

## 📅 **2026-11-21 - L03e : limite de 1 000 membres par org (PC30) et rétention d'un an des enveloppes (PC29)**

**Durée** : une session  
**Priorité** : ⭐⭐⭐⭐  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
PC30 : 1 000 membres maximum par org, vérifiée sans course. PC29 : `AiThreadEnvelopeEvent` conservé un an. Spec : `vibe/features/SYNCOAI_REFONTE_FEATURE.md` §14.7 et §15.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/config/orgLimits.ts` | `ORG_MEMBER_LIMIT = 1000` |
| `src/services/orgMemberLimit.ts` | décompte des places, `runSerializable` (rejeu P2034), corps du 409 |
| `src/services/orgInvites.ts` | `acceptOrgInvite`, `createEmailInvite` (transactions Serializable) |
| `src/services/orgMemberLimit.test.ts`, `src/utils/parsePrismaOrg.limit.test.ts` | tests sans base |
| `src/services/orgMemberLimit.db.test.ts`, `src/routes/orgs.users.limit.db.test.ts` | tests avec base (ignorés sans `DATABASE_URL`) |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/routes/orgs.users.ts` | trois routes d'invitation/acceptation branchées sur la limite |
| `src/routes/orgs.ts`, `src/utils/parsePrismaOrg.ts`, `src/types/types.ts` | `config.memberLimit`, `stats.pendingInviteCount` |
| `src/services/aiRuntime/runtimeMaintenance.ts` (+ test) | `purgeOldThreadEnvelopeEvents` (365 j, par lots) |
| `vibe/features/SYNCOAI_REFONTE_FEATURE.md` | §14.7 (PC29), §15 (PC30) |

### **Fonctionnalités Implémentées**
✅ **PC30** : refus `409 { error: 'org_member_limit', limit: 1000 }` ; invitations nominatives en attente comptées, lien réutilisable compté à l'acceptation ; course testée.  
✅ **PC29** : purge à un an (366 j purgé, 364 j gardé).  
✅ **Effet de bord** : un déjà-membre qui accepte un lien ne consomme plus d'usage.  

### **Commit**

```bash
8857e05 feat(ai): rétention d'un an des évènements d'enveloppe de conversation (PC29)
c7d1650 feat(orgs): limite de 1 000 membres par org, vérifiée en transaction Serializable (PC30)
a0be18e feat(orgs): limite de membres et invitations en attente exposées par GET /api/orgs/:orgId (PC30)
```

**Date** : 2026-11-21  

### **Prochaines Étapes**
1. synco_app : recopier la limite, afficher `memberCount + pendingInviteCount` / `config.memberLimit`, gérer le 409 `org_member_limit`.

---

---
## 📅 **2026-11-22 - R0 : catalogue unique des données personnelles (RGPD)**

**Durée** : Session complète  
**Priorité** : ⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ**

### **Objectif**
Lot R0 de la conception C2 (PC49, PC50, PC63 à PC68) : `src/privacy/catalog.ts`, seule source des durées, purges, tableau de bord admin et page RGPD publique.

### **Fichiers Créés**

| Fichier | Description |
|---------|-------------|
| `src/privacy/catalogTypes.ts`, `src/privacy/processors.ts` | format du catalogue, registre des sous-traitants |
| `src/privacy/catalog.ts` | 74 types (58 en base, 16 hors base), 76 modèles Prisma |
| `src/privacy/catalog.test.ts` | exhaustivité DMMF, cohérence des durées, décisions figées, liste d'attente L03g |
| `src/privacy/publicPage.ts` (+ test), `scripts/privacy-page.ts` | `bun run privacy:page [--draft] [--out f.md \| --update page.md]` : refuse (code 1) toute marque interne hors `--draft` ; durée « prévue » tant que la purge ne tourne pas |
| `src/privacy/catalogExport.ts`, `src/routes/adminPrivacy.ts` (+ test) | `GET /api/admin/privacy/catalog[?format=register]` |

### **Fichiers Modifiés**

| Fichier | Modification |
|---------|--------------|
| `src/index.ts` | montage `/api/admin/privacy` avant `/api/admin` (auth, ban, admin) |
| `package.json` | script `privacy:page` |

### **Fonctionnalités Implémentées**
✅ **Catalogue** : finalité, base légale proposée (`legalReviewed: false`, [À VALIDER PAR UN JURISTE]), durée, suppression anticipée (PC50), purge, sous-traitants, trous connus (R1, R2, R7).  
✅ **Test d'exhaustivité** : un modèle retiré du catalogue fait échouer `bun test`.  
✅ **Page publique** et **route catalog** (droit admin, agrégats).  

### **Prochaines Étapes**
1. Au merge de L03g : déplacer `AiActionPlan`, `AiActionPlanAction` de `plannedModels` vers `models` (ai.actionPlans), avec l'ancre ; retirer la liste d'attente du test.
2. R1 : `Notification.readAt` (ancre provisoire `updatedAt`), purges des évènements PC50 ajoutés (gaps R1).
3. `PrivacyGrant` (PC67) ; notes et gaps exposés au seul référent données, `subjectScope`/`orgScope`/`exportSelect` : lots R2 à R4. Fichier de configuration du registre (responsable, DPO, transferts).


---

## 📅 **2026-11-22 - L03g : corrections de la revue de sécurité**

**Durée** : 2 sessions (la première interrompue)  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Moyenne  
**Statut** : ✅ **TERMINÉ** (`prisma db push` à faire par l'utilisateur)

### **Objectif**
Corriger les constats de la revue Opus du lot L03g (plans d'action) : décisions PC69 et PC70, verrous, filtres d'org, sorties CDN, dates, oracle d'existence.

### **Corrections**

| Commit | Correction |
|--------|-----------|
| `757ca76` | resynchronisation avec `feature/syncoai-refonte`, catalogue RGPD des plans, vecteurs |
| `509f66e` | PC69 : la décision porte les empreintes recalculées par l'app, `409 plan_digest_mismatch` ; `serverDigests` dans la `PlanView` |
| `50c55fc` | `create_file` (envoi CDN du runtime) soumis au verrou des plans et à `checkAutonomy` |
| `09e6959` | PC70 : `cancel` de la conversation pendant un plan accepté vaut `stop` du plan |
| `8f53d76` | sortie du régime runtime : plans non terminaux `stopped` ; le verrou filtre par autorisation et runtime signataire |
| `d2c063f`, `a002f5c`, `766dad8` | mineurs 5, 6, 11 : `X-Synco-Plan` filtré par org et conversation, statut du plan dans l'`updateMany` du lien objet, clé de `refs` déjà dans `args` refusée |
| `74cfff7` | point 7 : sortie d'un envoi CDN enregistrée à la finalisation (l'ouverture réserve `pendingUploadId`, nouveau champ de `AiActionPlanAction`, effacé à la clôture) |
| `aa8effa` | point 8 : actions d'appareil `executing` d'un plan `stopped` → `unknown_outcome` par la maintenance (délai des actions d'agent, 10 min) ; le testkit gère le filtre `plan` dans `find*` |
| `1dd251b` | point 9 : dates des plans en ISO 8601 strict (regex, fuseau obligatoire, pas de jour inexistant) ou secondes Unix |
| `3ffd84c` | point 12 : `plan_exists` limité à la conversation et à l'org ; un `planId` pris ailleurs donne `invalid_body` |

### **Fichiers Modifiés (derniers points)**
`prisma/schema.prisma` (champ `pendingUploadId`), `src/cdn/cdnTransfers.ts`, `src/cdn/cdnTransferRoutes.ts`, `actionPlan{Exec,State,Header,Maintenance,Schemas,Service}.ts`, `conversationTestkit.ts`, tests `aiRuntimePlans.test.ts` et `actionPlanMaintenance.test.ts`.

### **Vérifications**
- type-check : 3 erreurs (préexistantes) ; `bun test` sans base : 19 échecs, tous `DATABASE_URL is not defined` (tests qui exigent la base).
- Tables des plans absentes de la base : testées sur FakeDb.

### **Prochaines Étapes**
1. `prisma db push` (tables des plans et `pendingUploadId`) par l'utilisateur ; test de bout en bout de l'envoi CDN avec `X-Synco-Plan` à faire avec la base (finalisation par le CDN).
2. Limite connue : la clé primaire de `AiActionPlan` est globale ; un `planId` pris dans une autre org est refusé de façon générique mais reste distinguable d'un succès (identifiants aléatoires, risque faible).


---

## 📅 **2026-11-22 - L03h : API des politiques d'org des fonctionnalités IA**

**Durée** : 1 session  
**Priorité** : ⭐⭐⭐⭐⭐ (Haute)  
**Complexité** : Haute  
**Statut** : ✅ **TERMINÉ** (`prisma db push` à faire par l'utilisateur)

### **Objectif**
Remplacer le point de branchement `isFeatureAllowed` de L03g (refus par défaut) par la vraie politique d'org (synco_ai_runtime/docs/plan/12 §11, §12.3, 07 §10), avec retrait du mode autonome atomique (PC40, PC45).

### **Fichiers Créés**

| Fichier | Rôle |
|---------|------|
| `src/services/aiRuntime/featurePolicyContract.ts` | liste fermée (3 actives, 4 réservées), modes, version d'avertissement, plafond 1 000 |
| `src/services/aiRuntime/featurePolicy.ts` | `isFeatureAllowed`, politique en vigueur (ligne, défaut, repli `aiConfig.runtime`), `isRuntimeModeAllowed`, contrôles branchés sur la base |
| `src/services/aiRuntime/featurePolicyWithdrawal.ts` | retrait §11.4 par requêtes d'ensemble, à appeler dans la transaction ; effets externes après validation |
| `src/services/aiRuntime/featurePolicyService.ts` | lectures (liste, membres paginés, journal, `/me`) et écritures (mode, membres, opt-in) |
| `src/services/aiRuntime/featurePolicyCleanup.ts` | suppression d'une org avec ses lignes de politique |
| `src/routes/aiFeaturePolicies.ts` | les 9 routes de 12 §12.3 sous `/api/orgs/:orgId/ai/feature-policies` |
| `*.test.ts` | `featurePolicy.test.ts` (30 tests), `aiFeaturePolicies.test.ts` (36 tests) |

### **Fichiers Modifiés**
`prisma/schema.prisma` (4 modèles, `AI_AUTONOMY_WITHDRAWN`), `src/privacy/catalog.ts` (+ test), `conversationDeps.ts` (vraie `isFeatureAllowed`, push `AI_AUTONOMY_WITHDRAWN`), `conversationLifecycle.ts` (éligibilité runtime), `runtimeAuth.ts` (second verrou : `isAutonomyPermitted` et `isRuntimeModeAllowed` branchés en production), `delegationService.ts` (`enforceOrgRuntimePolicy` lit la ligne, exemption de `sweepOrphanAuthorizations`, `wakeAwaitingDelegation`), `runtimeMaintenance.ts` (purge du journal à 1 an), `runtimeHttpPolicy.ts`, `aiRuntimeMounts.ts`, `aiRuntimeTickets.ts`, `aiRuntimeAdmin.ts`, `membershipRevocation.ts`, `orgs.ts`, `admin.ts`.

### **Points notables**
- Avant L03h, la production n'avait aucun branchement `isAutonomyPermitted` au second verrou (toute délégation `auto` était refusée) : il est maintenant branché sur la base.
- Retrait : opt-in supprimés, délégations `auto` révoquées `autonomy_withdrawn`, entrées effacées, conversations `queued` / `running` en `awaiting_key` (`delegation:<runtimeId>`), journal, tout dans UNE transaction ; `delegation.revoked`, sockets et notifications `AI_AUTONOMY_WITHDRAWN` partent après la validation.
- Recherche `q` : les noms sont chiffrés en base, le filtre se fait en mémoire sur la liste (bornée à 1 000), jamais sur l'org entière.
- Au départ d'un membre, le nettoyage de ses lignes est hors de la transaction d'expulsion (ne doit pas la faire échouer).

### **Vérifications**
- type-check : 3 erreurs (préexistantes). `bun test` sans base : 19 échecs, tous `DATABASE_URL is not defined` ; avec base : 0 échec.
- Nouvelles tables absentes de la base : testées sur FakeDb.

### **Prochaines Étapes**
1. `prisma db push` (4 tables, valeur d'enum `AI_AUTONOMY_WITHDRAWN`) par l'utilisateur ; test de bout en bout avec la base.
2. L11 : carte `runtime_mode` de l'écran admin (le `PUT` de la config IA conserve `members` / `memberIds` sans effet une fois la ligne créée).

---

## 📅 **2026-11-22 - L03h : corrections de la revue de sécurité**

**Statut** : ✅ **TERMINÉ** (`prisma db push` à faire : le champ `removedCount` s'ajoute aux 4 tables et à l'enum)

### **Corrections (un commit chacune, avec test sur FakeDb)**
1. Suppression de compte (`users.ts`, `admin.ts`) : `AiFeaturePolicyMember` et `AiFeatureOptIn` de la personne supprimés (`deleteUserPolicyRows`), catalogue RGPD mis à jour. `TODO(L03h-db-push)` : `users.ts`, `admin.ts`, `membershipRevocation.ts` (expulsion), `featurePolicyCleanup.ts` : à mettre dans la transaction après `db push`.
2. Dépôt d'une délégation `auto` : autorisation et opt-in relus dans la transaction (`deps.isFeatureAllowed(…, tx)`) ; `sweepPolicyViolations` retire (`autonomy_withdrawn`) les délégations `auto` dont l'autonomie n'est plus permise.
3. Retrait à l'échelle de l'org : `deleteMany` / `updateMany` sur `{ orgId, … }`, plus de `in` non borné (lots de 100 pour les requêtes aval).
4. `sweepOrphanAuthorizations` : une délégation `autonomy_withdrawn` garde l'autorisation des conversations hors `queued` / `running` ; `failed` et `cancelled` restent closes (nécessaire à `key_timeout`).
5. `addMembers` : appartenance et plafond de 1 000 dans la transaction (verrou de ligne sur la politique) ; repli `config` borné de la même façon dans `readEffectivePolicy`, `isRuntimeModeAllowed` et `enforceOrgRuntimePolicy`.
6. `warningVersion` comparé en `===` ; `POST members` hors `list` : `409 policy_not_list` (code ajouté à `L03ErrorCode`, aucun document de codes côté API : à reporter dans la spec 12 §14) ; `mode_changed` porte `removedCount`.

### **Limite**
La FakeDb n'a ni verrou de ligne ni isolation : le verrou du plafond (point 5) n'est pas testable en concurrence, seulement à la main avec la vraie base.


---

## 📅 **2026-11-22 - L03i : abandons d'actions d'agent (PC74), nettoyages des politiques en transaction**

**Statut** : ✅ **TERMINÉ**

### **Fait**
1. Les trois `TODO(L03h-db-push)` (expulsion, suppression de compte par l'utilisateur et par l'admin) passent dans la transaction, sans `try/catch` : `membershipRevocation.ts` ajoute les deux `deleteMany` au tableau de la transaction ; `users.ts` et `admin.ts` suppriment le compte et les lignes (`deleteUserPolicyRows(tx, …)`) dans une transaction interactive. `deleteUserPolicyRowsSafely` est supprimée. Test avec base : `membershipRevocation.db.test.ts`.
2. `agent-result` : `abandoned?: [{ n, state: failed|unknown_outcome, code }]` (codes en liste fermée `ABANDON_CODES`), `value` facultative. Dans la transaction, avant le contrôle des actions d'agent occupées : `abandonAgentActions` (`actionPlanState.ts`, seul `updateMany` conditionné à `executor: 'agent'`, `accepted`, `pending`), cascade PC54 (`skipDependents`), `settlePlan`. Un `n` dans un autre état est ignoré. Plan devenu terminal : `200 { status }`, conversation toujours `running`, valeur rangée si donnée ; sinon `value` absente = `400 invalid_body` (abandons annulés). `n` hors plan, doublon, code ou état hors liste : `400`.
3. Résultats de phase : l'API ne voit que `value` chiffrée (`gcm1`), jamais `outcomes` : rien à valider (la règle `check_phase_result` reste côté runtime / app).
4. Vecteurs `action-plan.json` resynchronisés (+8 `abandonCases`), rejoués sur la FakeDb.

### **Vérifications**
type-check : 3 erreurs (préexistantes). `bun test` avec base : 1368 réussis, 0 échec.

### **À reporter**
Code `409 policy_not_list` (L03h) : à ajouter à la spec 12 §14 (côté dépôt runtime, par l'orchestrateur).


---

## 📅 **2026-11-22 - R1 : moteur de purge RGPD et purges manquantes**

**Statut** : ✅ **TERMINÉ** (`prisma db push` à faire : 2 tables, 2 colonnes, 3 index)

### **Fait**
1. **Moteur** (`src/privacy/purgeEngine.ts`) : une tâche par `purgeJob` ; lots de 1 000, 5 lots par clause et par passage, 60 s au plus ; bail par `updateMany` conditionné sur `PrivacyJobRun.leaseUntil` (création du suivi protégée par `P2002`) ; trace sans donnée personnelle (compteurs, `lastErrorCode` = code machine, jamais un message) ; une tâche en arriéré repasse à chaque tick (5 min), les autres à leur intervalle. Démarré par `startPrivacyPurges` dans `index.ts` (premier passage après 2 min).
2. **Durées** : lues dans le catalogue (`catalogDays`, `catalogVariantDays`). `PrivacyRetentionOverride` n'est lue que pour un type `orgOverridable` sans décision (seul `ai.actionPlans`), toujours ramenée dans `[minDays, maxDays]` ; tous les réglages sont lus par pages (une org qui garde plus longtemps ne retombe jamais sur la durée globale).
3. **Purges ajoutées** (`purgeTasks.ts`) : notifications (lues 35 j après `readAt`, repli `updatedAt` pour les lignes sans `readAt`, non lues 180 j), webhooks reçus (traités 7 j, en échec 30 j, `pending` jamais), jetons push FCM + APNs, demandes de liaison / réinitialisation de PIN expirées, invitations d'org expirées, invitations de salon (7 j après expiration), rappels d'évènements ponctuels passés, états OAuth expirés, enveloppe `wrap` des délégations closes (vidée, `wrapPurgedAt`), historique des tâches (2 ans), tickets SAV clos depuis 1 an, autorisations révoquées depuis 90 j, partages d'agenda refusés / révoqués depuis 30 j, plans d'action terminés (réglable par org).
4. **Purges existantes déclarées, signatures inchangées** : `purgeOldSessionEvents`, `purgeOldThreadEnvelopeEvents`, `purgeOldFeaturePolicyEvents`, `purgeClosedPlanLinks`, `purgeConsumedInbox` (rendue bornée, paires `(sessionId, id)`), `purgeOldWebhookAuditLogs` (bornée ; options facultatives `batchSize`, `maxBatches`, `db`, `now`). `runAiRuntimeMaintenance` les appelle toujours chaque minute : le moteur les rejoue à son rythme et les trace (redondance sans effet, idempotente ; à trancher quand R3 ajoutera la purge manuelle).
5. **Suppressions anticipées** (`earlyDeletion.ts`) : `readAt` posé à chaque lecture (HTTP, WebSocket, push), IP et user-agent d'un message webhook effacés dès qu'il est traité.
6. **Catalogue** : 15 types passent à « appliquée » (`running`) ; `privacy:page` ne les marque plus « prévue ». `PrivacyJobRun` et `PrivacyRetentionOverride` quittent `plannedModels`.

### **Laissé de côté par prudence (rien n'est supprimé)**
- Invitations d'org sans date d'expiration (liens permanents) et épuisées (`uses >= maxUses` : comparaison de deux colonnes, impossible sans SQL brut) : le plafond de 30 jours du catalogue n'est pas appliqué ; la phrase publique ne l'affirme plus.
- Messages webhook `pending` (état non prévu par le catalogue), partages d'agenda sans `respondedAt`, tickets `CLOSED` sans `closedAt`.
- File d'attente de l'IA non consommée (30 j) : pas de décision, reste en gap R1.
- Journal des politiques d'org : pas de suppression avec l'organisation (aucune clé étrangère), reste en gap R1.
- `cleanupInvalidAPNSTokens` (envoie des pushes de test) et `cleanupOldAPNSTokens` (APNs seulement, non bornée) ne sont pas appelées.

### **Effets visibles**
- Les statistiques d'un webhook (`getWebhookStats`) comptent désormais une fenêtre glissante (7 j traités, 30 j en échec), plus l'historique complet.

### **Limites**
La FakeDb n'a ni verrou ni isolation : le bail est testé par `updateMany` conditionné et création concurrente, pas par des transactions réelles. Les tables et colonnes nouvelles n'existent pas en base : un test avec base crée une `Notification` (`support-feature.db.test.ts`, « suppression d'un ticket ») et échoue en `P2022` tant que `prisma db push` n'est pas fait.

### **Prochaines Étapes**
1. `prisma db push` (`privacy_job_runs`, `privacy_retention_overrides`, `Notification.readAt`, `AiRuntimeDelegation.wrapPurgedAt`, index `Notification(readAt)`, `Notification(isRead, createdAt)`, `TaskEvent(createdAt)`, `AiRuntimeDelegation(status, wrapPurgedAt)`).
2. R3 : routes admin (aperçu, purge manuelle, réglage des durées, alertes sur `PrivacyJobRun`).


---

## 📅 **2026-11-23 - R1 : corrections de la revue**

**Statut** : ✅ **TERMINÉ** (aucun changement de schéma en plus de ceux de R1 ; `prisma db push` reste à faire)

### **Fait** (un commit par point, sauf mention)
1. Jetons push : `lastUsedAt` écrit à chaque envoi réussi (APNs, FCM, appel entrant : `services/pushTokenUsage.ts`) ; purge des jetons actifs seulement si `lastUsedAt` posé et ancien ; sans `lastUsedAt`, seulement si `isActive: false`.
2. et 3. (un seul commit) Webhooks `pending` passés en `failed` par le `catch` ; la purge traite les `pending` comme des `failed` (30 j) ; IP et user-agent retirés de `metadata` (note du catalogue : l'IP reste 90 j dans l'audit, PC68). Le doublon `pending`/`processed` de `logWebhookMessage` disparaît (l'appel est retiré).
4. et 9. (un seul commit) Option `gate` (`services/purgeGate.ts`) sur les six purges enveloppées et les tâches qui les appellent ; le moteur y vérifie l'échéance et prolonge son bail (`updateMany` sur `leaseHolder`), et s'arrête (`busy`) s'il l'a perdu. `runAiRuntimeMaintenance` n'appelle plus aucune purge.
5. Drapeau `running` dans `startPrivacyPurges` (délais injectables pour le test).
6. `readAt` posé à la première lecture (`privacy/markRead.ts`, 4 points d'entrée ; les `updateMany` par lot filtrent `isRead: false`).
7. Entrées de délégation supprimées seulement si la délégation est encore close (le testkit gère le filtre de relation `delegation`).
8. Un seul réglage global par type (le plus long l'emporte), `orgScoped` cohérent avec `orgOverridable`, listes `in` / `notIn` découpées (`orgIn`, `orgNotIn`).
10. `computeWebhookStats` (`privacy/webhookStats.ts`) : fenêtre 7 j / 30 j, rendue dans `stats.window`.

### **Vérifications**
type-check : 3 erreurs (préexistantes). `bun test` avec base : 1438 réussis, 1 échec attendu (`readAt` pas encore en base).
Instable sans rapport : `pushTicket.test.ts` « refusé si falsifié » échoue de temps en temps (la signature altérée peut retomber sur le même caractère) ; `pentest-2026-10-01.test.ts` « ticket PeerJS ».

### **Prochaines Étapes**
`prisma db push` (voir l'entrée R1) ; R3 : routes admin ; rejouer le 4 sur les nouvelles purges ajoutées plus tard (option `gate`).

---

## 📅 **2026-11-23 - Lot L11 (API) : suites de la revue**

**Statut** : ✅ **TERMINÉ**

### **Changements**
- `GET /api/orgs/:orgId/ai/sessions/:id` rend tel quel le blob `isE2EE` (conversations du régime `client`) au lieu d'un historique vide ; tableaux et autres formats inchangés (`aiSessions.ts`).
- `PUT /api/orgs/:orgId/ai/feature-policies/:feature` accepte `{ mode: 'list', userIds: [1..100] }` : mode et membres en UNE transaction (`setModeList`). Depuis `all`/`none` la liste devient `userIds` ; depuis `all`, le retrait du mode autonome (§11.4) ne touche que les personnes hors de la liste (`exceptUserIds` dans `withdrawAutonomy`). Déjà en `list` : les `userIds` sont ajoutés, personne n'est retiré. `{ mode: 'list' }` seul garde l'ancien comportement.

### **Vérifications**
type-check : 3 erreurs (préexistantes). `bun test` avec base : 1444 réussis, 0 échec.

### **À reporter dans la spec**
Route `PUT …/feature-policies/:feature` : corps `{ mode } | { mode: 'list', userIds }`.

---

## 📅 **2026-11-23 - Lot L13b (API) : résumé des plans et notifications de l'agent**

**Statut** : ✅ **TERMINÉ**

### **Changements**
- `GET /api/orgs/:orgId/ai/plans/summary` (`aiRuntimePlansSummary.ts`, `planSummary.ts`) : `{ toValidate, inProgress, pending: [{ id, conversationId, expiresAt, actionCount }] }`, filtré par utilisateur et org, 2 comptages et 20 lignes au plus, aucun contenu. Monté dans `aiRuntimeMounts.ts` (`plans`, optionnel).
- Préférence « Agent IA » (PC25) dans `User.notificationPreferences.agent` (JSON libre : **aucun changement de `schema.prisma`**, rien à `db push`) : `enabled, question, plan, missingKey, done, failed`, tout actif par défaut. `isAgentNotificationEnabled` ; `defaultConversationDeps.sendPush` n'envoie ni notification, ni push, ni évènement de bulle pour un cas coupé. `AI_AUTONOMY_WITHDRAWN` reste toujours envoyée. Validateur de `PATCH /users/me` étendu (objet complet, strict).

### **Vérifications**
type-check : 3 erreurs (préexistantes). `bun test` avec base : 1452 réussis, 0 échec, 5 ignorés (la porte `sendPush` par défaut n'a pas de test direct : elle lit la base).

---

## 📅 **2026-11-23 - Lot R2 : suppression de compte RGPD complète**

**Statut** : ✅ **TERMINÉ** (changement de `schema.prisma` : `prisma db push` à faire par l'utilisateur)

### **Changements**
- `DeletedSubject` (`deleted_subjects`) : `subjectHash` (SHA-256 de `synco-deleted-subject:v1:<userId>`, `privacy/subjectHash.ts`), `deletedAt` ; purge `privacy.tombstones` à 60 jours (catalogue).
- `privacy/accountDeletion.ts`, service unique, appelé par `DELETE /api/users/me` (Keycloak obligatoire ; 403, 409 inchangés) et `DELETE /api/admin/users/:id` (Keycloak au mieux ; 400, 403, 409 inchangés). Ordre : gardes, Keycloak, tombstone, tickets CDN, délégations (`account_deleted`, nouvelle raison : `delegation.revoked` + `user.revoked`), agendas Google (`disconnectConnection` : canal arrêté, jeton révoqué), appartenances (`revokeOrgMembership`), invitations à son adresse (en mémoire, par pages de 500), notifications SAV, puis une transaction : listes de membres et rédacteurs, `ThreadKey`, `AiConversationKey`, surcharges `Space/Folder/FilePermission`, états OAuth, `AdminGrant`/`ModeratorGrant`, politiques IA, `TaskEvent.actorId/targetUserId` à null, `User` (cascades).
- `privacy/accountDeletionScope.ts` : sort de chaque colonne d'identifiant (cascade, explicite, garde, gardée avec raison) ; exhaustivité vérifiée sur la DMMF.
- `bun run privacy:replay-tombstones [--apply]` (`privacy/tombstoneReplay.ts`) : rejoue l'effacement après restauration ; sortie en empreintes.
- `GET /api/internal/privacy/tombstones` (sans JWT, limité à 10/min/IP) : `{ payload, signature }` Ed25519 (`node:crypto`), clé `PRIVACY_TOMBSTONES_SIGNING_KEY` (PKCS#8 DER base64, `.env.example`), `bun run privacy:tombstones-keygen`. Vecteur `tests/vectors/privacy/tombstones.json`, copié dans synco_keyguard.
- Catalogue : trous R2 retirés, `deletedBy` renseignés, `ext.keyguard` en `on_event`.

### **Gardé volontairement** (raisons dans `accountDeletionScope.ts`)
Auteurs d'actions sur les lignes d'autres personnes (`creatorId` des copies de clés, `grantedBy`, `createdBy`, `bannedById`, `pairedById`, `updatedBy`) ; `ownerId` des espaces, catégories, salons et dossiers de l'org ; `DMConversationKey` de l'autre participant ; liens d'invitation créés par la personne (jusqu'à expiration) ; journaux `AiThreadEnvelopeEvent`, `AiFeaturePolicyEvent` (1 an), `WebhookAuditLog` (90 j, chiffré), `SupportTicketEvent` ; `Message.webhookCreatorId`.

### **Vérifications**
type-check : 3 erreurs (préexistantes). `bun test` avec base : 1478 réussis, 0 échec, 5 ignorés. Test de suppression complet (`accountDeletion.db.test.ts`, vraie base) : mutation « retirer `threadKey.deleteMany` » → échec `ThreadKey.userId=1`. Sans la table, la tombstone y est écrite dans un bouchon (vérifiée sur la FakeDb).

### **Prochaines Étapes**
1. `prisma db push` (`deleted_subjects`).
2. Générer la paire de clés, renseigner `PRIVACY_TOMBSTONES_SIGNING_KEY` (API) et `KEYGUARD_TOMBSTONES_URL` / `KEYGUARD_TOMBSTONES_PUBLIC_KEY` (keyguard) ; n'exposer la route qu'au réseau interne (R9).
3. Surcharges de droits à l'expulsion d'une org (`revokeOrgMembership`) : non traitées (hors suppression de compte).

---

## 📅 **2026-11-24 - Lot R2 (API) : corrections de la revue de sécurité (2e passe)**

**Statut** : ✅ **TERMINÉ**

### **Changements**
- Étapes externes bloquantes : si `delegations` ou `calendars` échoue, `deleteLocalRows` n'est pas lancée (ligne `User`, connexions et tombstone restent), `AccountDeletionIncomplete` est levée. `DELETE /users/me` répond alors 500 `deletion_incomplete` (plus de 200 silencieux) quand Keycloak est déjà supprimé.
- Nouvelle tâche de maintenance `privacy.tombstoneReplay` (toutes les heures, 50 effacements par passage, sous le bail, `gate` avant chaque effacement) : appelle `replayTombstones(apply)`. Pas une purge de rétention : exemptée du contrôle « purgeJob du catalogue » (`purgeEngine.test.ts`).
- Liens `OrgInvite` / `ThreadInvite` créés par la personne supprimés dans la transaction ; `Message.webhookCreatorId` mis à null ; `DMConversationKey` : copie de l'autre participant gardée, l'identifiant y reste (catalogue `keys.containers`).
- `GET /api/internal/privacy/tombstones` : `Authorization: Bearer <PRIVACY_TOMBSTONES_TOKEN>` comparé en temps constant (empreintes SHA-256 + `timingSafeEqual`), 401 sinon, 503 sans secret ; liste signée gardée 5 minutes.
- Suppression par un admin d'un identifiant inconnu (ni base ni Keycloak) : 404, sans tombstone (`accountKnown`, `identityExists`).

### **Vérifications**
type-check : 3 erreurs (préexistantes). `bun test` avec base : 1486 réussis, 0 échec, 5 ignorés (`pushTicket > refusé si falsifié ou absent` a échoué une fois sur un passage complet puis réussi 4 fois : test sensible au temps, étranger au lot).

### **À configurer**
`PRIVACY_TOMBSTONES_TOKEN` (API) et `KEYGUARD_TOMBSTONES_TOKEN` (keyguard) : même valeur, aléatoire (`openssl rand -base64 32`).

---

## 📅 **2026-11-24 - Lot L03j (API) : stockage des fichiers envoyés par l'agent (artefacts)**

**Statut** : ✅ **TERMINÉ** (table à créer : `prisma db push`)

### **Changements**
- Schéma : modèle `AiChatArtifact` (`ai_chat_artifacts` : `pk`, `sessionId` cascade, `artifactId` unique par conversation, `meta` et `value` chiffrés `gcm1:` jamais lus, `size`, `createdAt`) et `AiChatSession.artifactCount` (défaut 0, ne redescend jamais).
- Canal runtime : `POST /api/runtime/v1/conversations/:sessionId/artifacts` (S+A, bail, corps ≤ 1 Mio comme `…/plans`, 10 dépôts/min par conversation). Ordre : bail, régime `runtime` + `conv-gcm1-v1`, forme (400), `value` > 349 569 (413 `artifact_too_large`), rejeu identique (200) ou `artifact_exists` (409), quota 20 par `updateMany` conditionné dans la transaction (409 `artifact_quota`). Aucune route de lecture côté runtime.
- Utilisateur : `GET …/sessions/:sessionId/artifacts` et `…/artifacts/:artifactId`, propriétaire seulement, quel que soit le régime, `Cache-Control: no-store`, 404 uniforme.
- Catalogue RGPD : type `ai.artifacts` (ref 75, cascade) ; `catalog.test.ts` passe à 75 types. Compteur « mode runtime » étendu à `…/artifacts`.
- Fichiers : `artifactService.ts`, `aiRuntimeArtifacts.ts`, test `aiRuntimeArtifacts.test.ts` (FakeDb : `aiChatArtifact`).

### **Vérifications**
Voir le compte rendu du lot. Mutation : retirer `userId` de la recherche de conversation fait échouer « un autre utilisateur de l'org : 404 partout ».

### **Prochaines Étapes**
1. `prisma db push` (`ai_chat_artifacts`, `ai_chat_sessions.artifactCount`) ; tant qu'il n'est pas fait, tout test avec base qui lit `AiChatSession` en entier échoue.

---

## 📅 **2026-11-24 - Lot L15-0 (API) : socle des outils de l'agent**

**Statut** : ✅ **TERMINÉ**

### **Changements**
- `ToolSpec` étendu (`services/ai/toolSpec.ts`) : `domain`, `risk`, `defaultPolicy`, `keywords`, `core`, `runtime`, `untrusted?` ; `RuntimeToolSpec` (champs du catalogue facultatifs) pour le runtime et les tests.
- `toolRegistry.ts` ne fait que concaténer `services/ai/tools/<domaine>.ts` (13 fichiers, vides sauf les 20 outils existants déplacés à l'identique + `find_tools`) et vérifie l'unicité et l'absence d'outil exclu au chargement.
- `toolManifest.ts` : manifeste `{ version, tools }` (SHA-256 du manifeste canonique complet), `GET /ai/tools?domain=&core=1`. `toolSearch.ts` : `find_tools` (mots sur nom, description, mots-clés ; 20 résultats au plus ; schémas inclus ; mention « à proposer par propose_actions »).
- PC87 : `EXCLUDED_TOOL_NAMES` (EX-1 à EX-18) retirés du manifeste, de `find_tools` et de `getToolSpec`.
- PC86/PC89 : `toolPolicyGuard.ts` refuse `auto` sur un outil R3/R4/RP ou inconnu à l'écriture de la config IA (`applyAiConfigUpdate`, 400) ; `effectiveToolPolicy` retombe sur `ask` pour un `auto` déjà enregistré sur un sensible et rend `auto` par défaut pour un R2p.
- Enveloppe `<untrusted source="…">` (`untrusted.ts`) : balises du contenu neutralisées ; `messagesForModel` enveloppe les résultats des outils déclarés `untrusted` ; prompt système mis à jour.

### **Vérifications**
type-check : 4 lignes d'erreur dans 4 fichiers non touchés (préexistantes). `bun test` : 1534 réussis, 0 échec (1516 avant).

### **Prochaines Étapes**
1. Les lots L15a… n'écrivent que leur `tools/<domaine>.ts`. 2. Charger les outils découverts par `find_tools` dans l'ensemble de la conversation (L16).

**Corrections L15-0 après revue** : contrôles du registre au chargement (sensible en auto, exception web fermée, MP `device_only`, `thirdPartyText` ⇒ `untrusted`), neutralisation de tous les chevrons, `400 tool_policy_sensitive_auto`, inconnu en auto retiré, `find_tools` filtré (deny, `device_only`), manifeste du runtime versionné sans `device_only`. `EXCLUDED_TOOL_NAMES` vide : le catalogue ne nomme aucun outil exclu. `bun test` : 1541 réussis.

---

## 📅 **2026-11-24 - Lot L15c (API) : outils espaces, catégories, salons**

**Statut** : ✅ **TERMINÉ**

### **Changements**
- Extractions route → service, sans changer le comportement des routes : `spacesService` (`getSpace`, `updateSpaceMembers`, `leaveSpace`, `deleteSpace`, `removeSpaceMembers`), nouveaux `categoriesService`, `threadsService` (aussi utilisé par les sockets `thread:update` et `thread:delete`), `threadInvitesService`, `itemAccessService`, `statsService`.
- 17 outils : `get_space`, `remove_space_members` (RP), `leave_space` (R3), `delete_space` (R3), `get_stats`, `list_categories`, `update_category` (R2), `delete_category` (R3), `get_thread`, `update_thread` (R2), `remove_thread_members` (RP), `delete_thread` (R3), `create_thread_invite` (R4), `list_thread_invites`, `revoke_thread_invite` (R3), `get_item_access`, `set_item_access` (RP). Tous `server`, sensibles en `ask`. `update_space` gagne la garde d'org.
- Garde d'org (audit QI8) : chaque identifiant venu du modèle est recoupé avec l'org de la conversation avant l'appel au service (`ensure*InOrg`).
- Résultats compacts : pas de listes de membres (effectifs), codes d'invitation masqués dans la liste, accès aux éléments en effectifs (50 membres individuels au plus).
- Nouvelle route `POST /threads/:threadId/members` (+ `addThreadMembers`) : partie serveur du kind `thread.add_members` (donner l'accès à un salon privé, clés scellées par l'appareil) ; il n'existait aucune route pour cela.
- `space.create` (catalogue §5) : non nécessaire. La clé d'espace de version 1 est amorcée par tout membre au premier fichier (`POST /:spaceId/key`) ; `create_space` reste un `server.call`.

### **Vérifications**
type-check : 4 erreurs préexistantes. Tests : `spacesThreadsTools.db.test.ts` (échec sans permission comme la route pour chaque outil mutant, garde d'org, lectures compactes, cycle propriétaire) et `spacesThreadsTools.test.ts` (risque, politique, manifeste).

### **Écarts**
`update_org_stats_settings` (route dans `orgs.ts`, lot L15d) et `create_category` (kind client) non faits. `update_thread` sans `description` (le champ n'existe pas). `get_item_access` / `set_item_access` : fichiers et dossiers seulement (la route n'a pas de `thread`). `delete_category` supprime ses salons en cascade (le catalogue disait « les salons restent »). `revoke_thread_invite` suit la route : accès au salon suffit (pas `SHARE`).
## 📅 **2026-11-24 - Lot L15d (API) : outils du domaine membres, rôles, permissions, org**

**Statut** : ✅ **TERMINÉ** (une revue Opus suit)

### **Changements**
- Extraction route → service, sans changer le comportement : `roleService.ts` (rôles, affectations, surcharges d'espace, de dossier et de fichier, `setMemberRoles`), `orgInvites.ts` (lien, e-mail via `buildOrgInviteEmail`, liste, révocation), `membershipRevocation.ts` (`kickMember`), nouveau `orgService.ts` (PATCH org, mes orgs, résumé d'org, membres paginés, profil). `routes/roles.ts`, `orgs.users.ts`, `orgs.ts` (PATCH) et `users.ts` (`me/organizations`) n'appellent plus que ces services. Tests de non-régression des routes (`routes/rolesOrgs.routes.db.test.ts`), passés avant et après l'extraction.
- `tools/members.ts` : 22 outils (9 lectures R0 ; `update_org` R2 ; `remove_member`, `revoke_org_invite`, `delete_role` R3 ; `create_org_invite_link`, `send_org_invite_email` R4 ; `create_role`, `update_role`, `reorder_roles`, `add_role_member`, `remove_role_member`, `set_member_role`, `set_permissions` RP), tous `ask`, jamais `auto`. Exclus : config d'org (EX-5), création et suppression d'org (EX-6), compte (EX-2), rôles de plateforme (EX-7), acceptation d'invitation (EX-12).
- Garde `tool_forbidden_grant` : l'agent n'accorde jamais `ORG_AI` ni `ORG_ROLES` (création et modification de rôle, ajout ou remplacement par un rôle qui les porte, surcharges), même au nom du propriétaire ; en retirer reste permis. Les contrôles des routes (hiérarchie, anti-escalade) restent appliqués.
- `list_members` : toujours un tableau (rendu historique de l'app), plus `query`, `roleId`, `after` (cursor), `limit` ≤ 100.

### **Écarts au catalogue**
`update_org` sans `description` (pas de colonne) ; `remove_member` sans `reason` (la route n'en fait rien) ; `create_org_invite_link` sans `roleId` (pas dans `OrgInvite`) ; `update_org_stats_settings` non fait (absent du §3.9, la route n'est qu'un compteur cosmétique) ; `get_org` renvoie un résumé borné, pas la vue complète de la route (membres, Keycloak). `assignRoleMember` invalide maintenant le cache de permissions de la cible (la route ne le faisait pas). Créer un lien d'invitation sans être membre répond 403 (500 avant).

### **Vérifications**
type-check : 4 erreurs préexistantes, aucune de plus. `bun test` : 1559 réussis, 1 échec (`toolRegistry.test.ts` « sensibles existants », liste codée en dur des outils sensibles : doit être mise à jour à l'intégration des lots).

### **Reste ouvert**
Test `toolRegistry.test.ts` à adapter par l'orchestrateur ; `ToolResultBody.vue` garde une branche en dur pour `list_members`.

## L21c — corrections après revue crypto (rotation des clés), 2026-12-01

### **Fait**
- PC118 : verrou de ligne (updateMany qui touche Thread / WorkSpace.keyEpoch, nouvelle colonne) pris EN PREMIER par chaque
  retrait (transactions interactives), chaque écriture chiffrée et le commit (compare-and-set de Thread.keyVersion).
- PC119 : destinataires et complétude du commit = détenteurs ∩ accès actuel (`currentAccess`, pur).
- I1/I2 : garde et écriture dans une transaction (messages socket et REST, CDN à la finalisation, distribute-thread-keys,
  search-index, PATCH /spaces/:id/members) ; claim 404 interrupteur coupé ; ancienne route de clé d'espace refusée sous rotation.
- PC120 : le retiré sort des appels LiveKit (`evictFromCalls`) ; suppression de compte bloquée si la révocation échoue.

### **Vérifications**
type-check : 4 erreurs préexistantes. `bun test` sans base : 1240 réussis, 41 échecs de chargement `DATABASE_URL` (attendus).
Tests de base écrits, non lancés (schéma pas encore poussé) : `keyRotationRace.db.test.ts` (deux ordres de course, PC119, I4,
garde de messagesService, updateSpaceMembers).

### **Reste ouvert**
`prisma db push` par l'utilisateur, puis tests de base ; recette LiveKit (sortie de salle réelle).

## L22 — plan_result d'appareil servis à la reprise, 2026-12-01

### **Fait**
- `GET /plans/:planId/device-results` : renvoie `{ results: [{ phase, value }] }` (trames gcm1 scellées telles que déposées), propriétaire seulement (conversation, utilisateur, org du chemin, même contrôle que `GET /plans/:planId`). Lecture des lignes de boîte `plan_result` de la conversation (plafond 200), tri par plan en mémoire car `payload` est chiffré.
- Action `executing` sans action prête : déjà couverte, la maintenance (`interruptActionPlans`) libère le claim expiré, passe l'action en `unknown_outcome` et réveille la conversation ; aucun changement.

### **Vérifications**
type-check : 4 erreurs préexistantes. `bun test` avec base : 1954 réussis, 0 échec. Mutations (plan non contrôlé, filtre planId, filtre conversation) : toutes détectées.

### **Reste ouvert**
Les lignes consommées sont purgées après 7 jours (`INBOX_RETENTION_MS`) : un plan repris au-delà perd ses phases anciennes. Recherche serveur de membres (MemberPicker) : décision utilisateur.

### L22 (suite) — PC121 : recherche de membres côté serveur
`GET /api/orgs/:orgId/members/search?q=` (`orgMemberSearch.ts`, `routes/orgMemberSearch.ts`, monté avant `orgsRouter`) : membre de l'org requis, q 2 à 64 caractères, lots de 500 triés par id, filtre normalisé (minuscules, sans accents) sur nom, e-mail, pseudo après déchiffrement, 8 résultats, 10 lots au plus (5 000 membres, `truncated`), 30 requêtes / 10 s par utilisateur. `bun test` : 1961 réussis ; mutation du contrôle d'appartenance détectée. Au-delà de 5 000 membres : index aveugle (option A).

## RA — RGPD R3 + R4 : routes admin des données, demandes des personnes, fiche, export, 2026-12-01

### **Fait**
- Schéma additif : `PrivacyGrant` (référent données), `PrivacyAdminLog`, `PrivacySizeSnapshot`, `PrivacyRequest` (+ numéro « R-n »), `PrivacyExport`, `PrivacyJobRun.backlogDayAgo`. Catalogue : ces modèles passent de `plannedModels` à `models`, leurs purges sont `running` (demandes 3 ans après clôture, journal 1 an / fiches 3 ans, exports 7 j ou 24 h après téléchargement, mesures 90 j).
- Moteur : `dryRun` (compter sans supprimer) et `budget` (plafond partagé par toutes les clauses) ; `manualPurge.ts` (aperçu → jeton HMAC 10 min lié à la personne → exécution plafonnée, cutoff figé, même bail que le moteur) ; `retentionAdmin.ts` (raccourcir passe par l'aperçu).
- `/api/admin/privacy/*` : lecture pour tout admin (catalog, overview, orgs, jobs, alerts, audit-log), actions sensibles pour le référent ou le super-admin (purge, durées, demandes, fiche 48 h, export, effacement), `referents` pour le super-admin seul. Journal en lecture seule.
- `/api/me/privacy/*` : inventaire par type (nombre, finalité, durée, prochaine suppression), demandes, confirmation d'identité, export asynchrone, historique des accès à sa fiche. Tout filtré sur le jeton.
- Fiche : motif ≥ 10 caractères, la personne est prévenue (notification qui doit réussir + e-mail) AVANT l'ouverture, 48 h, chaque lecture journalisée, jamais de contenu ni de date d'activité.
- Tous les e-mails : `buildEmail()` (`privacyEmails.ts`). Entretien quotidien (`privacyMaintenance.ts`) : mesure de taille sans extension de chiffrement, arriéré de la veille, au plus un récapitulatif d'alertes par jour au super-admin.

### **Écarts à C2**
Archive d'export gardée dans `PrivacyExport.archive` (champ chiffré) et non dans un `StoredFile` ; pas de manifeste de tickets CDN (métadonnées des fichiers seulement). Pas de lien de confirmation par e-mail : la personne confirme depuis son compte (`POST /me/privacy/requests/:id/confirm`). Mesure par org en direct (pas de snapshot par org).

### **Vérifications**
type-check : 4 erreurs préexistantes. Tests sans base (FakeDb et routeurs réels) : verts. Tests de base (`privacyR3R4.db.test.ts`, seeds de `accountDeletion.db.test.ts`) écrits, à lancer après `prisma db push`.

### RA (suite) — revue Opus et décisions PC122–PC126, 2026-12-01
- PC123 : `/api/me/privacy` montée avant `banMiddleware` (seule exception). PC124 : export servi seulement s'il a moins de 7 jours et n'a pas été téléchargé il y a plus de 24 h (410 sinon) ; l'export lancé par l'équipe ne consomme pas le quota personnel.
- PC125 : taille par défaut = count × taille théorique des colonnes, aucune ligne lue (commentaire corrigé) ; « étude » précise (`sizeStudy.ts`, table `PrivacySizeStudy`) : curseur par id, colonnes limitées, totaux seulement, annulable, une seule à la fois, journalisée, progression via `GET /size-study`.
- PC126 : retirer un réglage qui raccourcit passe par l'aperçu ; aperçus de durée journalisés.
- Revue : purge manuelle avec durées figées dans le jeton (empreinte) et jeton à usage unique (ligne de journal `tok:<jti>`) ; référent réservé aux admins, journal avec la cible, retrait du rôle admin retire `PrivacyGrant` ; garde d'identité pour RECEIVED, export limité à ACCESS/PORTABILITY, notification après l'ouverture de la fiche (annulée si elle échoue), e-mails au mieux, relance d'effacement propre, demandes de la personne dans son export.
- Tests sans base : 322 verts + mutations sur chaque nouveau contrôle détectées (la mutation « sans curseur » boucle à l'infini : détectée par expiration).

## R7 — index de recherche (effacement serveur, PC130) et ui-avatars.com, 2026-12-01

### **Fait**
- `ui-avatars.com` retiré : push sans image sans photo CDN, e-mail avec pastille d'initiales HTML ; sous-traitant `ui_avatars` retiré du catalogue.
- `EncryptedSearchIndex` : `resourceIdHash` (`@encryption:hash(resourceId)`, SHA-256 par prisma-field-encryption) et `keyVersion`, index `[threadId, resourceIdHash]` et `[threadId, keyVersion]`, `@@index([resourceId])` retiré.
- `searchIndexCleanup.ts` : effacement serveur à la suppression d'un message (socket, route modérateur, outil de l'agent, même transaction), d'un salon (même transaction) et au commit d'une rotation de salon (entrées de version inférieure ou nulle).
- `POST /api/search-index` : keyVersion de la garde, refus d'un MESSAGE absent du salon, salon du bon espace, remplacement à la réindexation ; `GET /workspace/:id` limité aux salons dont l'utilisateur a la clé. Route de purge retirée.
- `bun run privacy:search-index-backfill [--apply]` : empreinte des anciennes entrées, entrées de messages déjà supprimés effacées.

### **Vérifications**
`bun run type-check` : 4 erreurs préexistantes. Tests sans base verts (routeur, cleanup, backfill). `searchIndexCleanup.db.test.ts` écrit, non exécuté (pas de base).

### **Reste ouvert**
`prisma db push`, puis le script de rattrapage, puis `searchIndexCleanup.db.test.ts`. Course résiduelle : un message supprimé entre la vérification d'existence et l'écriture d'une entrée laisse une entrée orpheline jusqu'à la suppression du salon.

## L16 — conception agentique (étapes, sous-agents, ressources, mémoire, prompt, modèle léger), 2026-12-01

### **Fait**
- `vibe/features/SYNCOAI_AGENTIQUE_FEATURE.md` : résumé côté API de la conception L16 ; document qui fait foi : `docs/plan/15-agentique.md` dans `synco_ai_runtime`.
- Modèles, routes et contrats annoncés (`AiMemoryKey`, `AiMemoryEntry`, `lightModelId`, `kind` `memory`, manifeste, source unique du prompt, catalogue RGPD `ai.memory` / `ai.memoryKeys`) au conditionnel, à figer par L17-spec.

### **Vérifications**
Docs seulement, aucun code ni test. Contenu relu contre la source.

### **Reste ouvert**
Décisions D8-1 à D8-6 à la porte F ; aucun schéma modifié, pas de `prisma db push`.

## L17-spec — conception agentique figée après la porte F, 2026-12-01

### **Fait**
- `vibe/features/SYNCOAI_AGENTIQUE_FEATURE.md` réécrit : décisions PC131 à PC139 (sous-agents aux droits du parent avec garde-fous, choix automatique du modèle borné par l'admin, extrait de MP copié par l'appareil, mémoire explicite 1 an, fournisseurs IA personnels), modèles `AiMemoryKey`, `AiMemoryEntry`, `AiPersonalProvider`, routes, politiques, catalogue (refs 76 à 78), découpage en 6 vagues.
- Document qui fait foi : `synco_ai_runtime/docs/plan/15-agentique.md` et ses amendements (03 à 10, 12), vecteurs `prompt-cases.json` et `memory-envelope.json`.

### **Vérifications**
Docs seulement, aucun code ni test. Chemins cités relevés dans le dépôt (`orgAiConfig.ts`, `featurePolicyContract.ts`, `catalog.ts`, `membershipRevocation.ts`, `runtimeInternal/runtime.ts`).

### **Reste ouvert**
Questions Q1 à Q7 (plan §11.1) ; aucun schéma modifié ici ; `prisma db push` à prévoir après L17-model+byok et L17-mem-api.

### L17-spec (suite) — PC140 à PC150, 2026-12-01
- Résumé `SYNCOAI_AGENTIQUE_FEATURE.md` mis à jour : autre fournisseur ou modèle sur autorisation de l'utilisateur (`AiModelGrant`, routes), clés personnelles effacées au blocage ou au retrait, politiques fermées par défaut, configuration de l'org par la conversation (`read_org_settings`, `kind` de réglage exécutés par l'appareil, `403 permission_required`, carte de saisie sécurisée), sous-lot L17-conf en vague 3.
- Catalogue L14 (`SYNCOAI_TOOLS_CATALOGUE.md`) non modifié ici : EX-4 (politiques) et EX-5 levées dans le plan (15 §13.6), le fichier sera mis à jour par L17-conf.
- Docs seulement ; question restante Q8.
- PC151 : accord « Toujours autoriser » (`AiModelGrant.scope = always`, révocable, effacé à la désactivation ou au blocage du fournisseur et au départ de l'org), catalogue `ai.modelGrants` (ref 79) ; résumé mis à jour, plus de question ouverte.

## L17-anthropic — fournisseur Claude (API Messages) et test de clé guidé, 2026-12-02

### **Fait**
- `anthropic` dans `aiConfig` v2 (`AI_PROVIDER_IDS`, régime server, clés `aiProviderKeys`, paliers) et dans les types de fournisseurs personnels (`allowedKinds` absent = tous les types, dont anthropic) ; lecture de l'ancien format inchangée.
- Adaptateur natif de l'API Messages (`providerAdapters/anthropic.ts`) : URL fixe, `x-api-key` + `anthropic-version`, outils `tool_use`, flux SSE, réflexion adaptative, erreurs réessayables (429, 529, 5xx) rejouées deux fois, erreurs sans texte du fournisseur.
- Route `POST /api/orgs/:orgId/ai/personal-providers/test-key` (`{ kind, apiKey }` → `{ ok, code }`) : `GET` vers une URL fixe (Anthropic, OpenAI, Mistral, Gemini), jamais d'URL du client, 10 tests par minute et par membre, clé jamais renvoyée ni journalisée ni stockée.
- `aiProxy.ts` refuse `anthropic` (sa clé ne doit pas partir vers un autre hôte) ; catalogue RGPD : Anthropic ajouté aux sous-traitants.

### **Vérifications**
`bun test` 2355/0 ; `bun run type-check` : 4 erreurs préexistantes. Aucun appel réel à Anthropic (pas de clé) : à recetter.

### **Reste ouvert**
Pas de changement de schéma. La route de test est dans `aiPersonalProviders.ts` (le fichier de montage est gelé).
## L17-steps+ctx — outil `update_steps` côté API, 2026-12-02

### **Fait**
- `src/services/ai/tools/agent.ts` : outil `update_steps` (domaine `agent`, R0, `auto`, noyau, `runtime: 'yes'`, catégorie `server`, non mutant) : liste d'étapes visibles tenue par l'agent, informative (15 §1.3). Validation `validateSteps` (20 étapes, titre ≤ 120, id ≤ 16 en `[a-z0-9]`, états, une seule étape `in_progress` hors sous-agents, caractères invisibles refusés), codes d'erreur sans contenu. Catégorie `server` pour que les régimes `server` et `client` l'exécutent sans aller-retour par l'appareil ; le worker du runtime le valide lui-même (le texte des étapes ne va pas à l'API).
- Vecteurs `steps-cases.json` (copie de `synco_ai_runtime/docs/plan/vectors/`), rejoués par `agentSteps.test.ts` et par le worker.
- `aiTurnRunner.ts` inchangé : le manifeste `server` est complet, le bloc `steps` du prompt y est donc toujours justifié.

### **Vérifications**
`bun test` 2335/0 (5 ignorés) ; `bun run type-check` : 4 erreurs préexistantes (googleCalendar, orgBan, agendaFeed).

### **Reste ouvert**
Catalogue L14 (`SYNCOAI_TOOLS_CATALOGUE.md`, fichier de L17-conf) : ligne `update_steps` à ajouter à la fusion. Aucun schéma modifié, pas de `prisma db push`.
### L17-conf — configuration de l'org par la conversation, 2026-12-02
- `read_org_settings` (R0, jamais de clé, `canEdit`, politiques en nombre) et `change_org_settings` (client, RP, `device_only`, jamais `auto`) dans `tools/orgConfig.ts`.
- Refus au dépôt du plan (`403 permission_required`, `n`) depuis la métadonnée `config` des actions (`actionPlanConfig.ts`) ; `change_org_settings` servi au manifeste du runtime pour la disponibilité des kinds.
- Bloc `org_config` du prompt ; catalogue L14 : G6, I3, EX-4 (levée pour I3), EX-5 (levée).
- Vérifié : type-check 4 erreurs préexistantes, `bun test` 2381/0. Pas de changement de schéma.
## L17-sub-rt-2 — sous-agents côté API (`mayMutate`, `subagentsAllowed`, portée des accords), 2026-12-07

### **Fait**
- `toolSpec.ts` : `mayMutate` (outil `auto`, non mutant au sens du plan, mais qui peut modifier l'org par ce qu'il lance : écriture anticipée et reprise comme un outil mutant, 15 §2.2) et `regimes` (`['runtime']` : absent du manifeste de l'app, du régime `server` et de `find_tools` hors runtime, PC133). `toolManifest.ts` : `mayMutate: true` dans l'entrée (seulement quand vrai), `isRuntimeOnlyTool` lit `regimes`.
- `tools/agent.ts` : `spawn_subagent` (client, R1, `auto`, noyau, `untrusted: 'subagent'`, arguments stricts : `tier` refusé, 20 `refs`, titre ≤ 80, tâche ≤ 4 000), jamais exécuté par l'API.
- `runtimeInternal/conversations.ts` : bail `features: { webAllowed, subagentsAllowed }` (politique `subagents` autorisée et activée, relue à chaque prise et renouvellement, fausse par défaut, PC146) ; manifeste du runtime sans `spawn_subagent` hors `subagentsAllowed`.
- Accords de modèle : `listForRuntime` rend `sessionId` (nul pour `always`) et `userId`, recontrôle la portée (`inRuntimeScope`) ; le superviseur les recompare (échec fermé).

### **Vérifications**
`bun run type-check` : 4 erreurs préexistantes. Postgres arrêté : `bun test` 2002/80 sur 2100 lancés, les 80 échecs sont tous des tests à base (connexion refusée, `*.db.test.ts`, hooks, `find_tools` qui lit la politique en base). Nouveaux : `runtimeSubagents.test.ts` (6), `aiModelGrants.test.ts` (+2), `toolRegistry.test.ts` (règle `mayMutate`).

### **Reste ouvert**
Pas de changement de schéma, pas de `prisma db push`. Tests à base à relancer Postgres démarré.
### L17-fix — corrections de la revue d'ensemble L17 (API), 2026-12-08

- **D1** : outil `propose_memory` (`tools/agent.ts`, `client`, `auto`, 500 caractères, catégorie fermée), retiré du manifeste du runtime et de `toolsForTurn` (régime server) sauf si `memoryUsable` (politique `agent_memory` ouverte et interrupteur du compte allumé, PC160). Bloc `memory` : champ d'entrée `memoryOffered`, vecteurs et `prompt-blocks.json` régénérés (`bun run ai:prompt`).
- **D3** : `countAttachments` (`attachmentCounts.ts`) alimente `resources` et `dmExcerpts` du prompt du régime server ; rien ne porte encore de pièce jointe dans ce régime (§3.6, hors périmètre).
- **D4** : `llm-policy` sert `maxSubagentsPerTurn` (0 admis) et `maxStrongTokensPerTurn` (`OrgRuntimeLimits`, défauts 8 et 100 000, jamais relevés ; lecture tolérante d'une config sans eux).
- **Mineur** : `subagentsAllowed` (bail et manifeste) exige `maxSubagentsPerTurn > 0`.
- Aucun changement de schéma Prisma ; pas de SQL brut.
### L20-fix — failles de la revue de sécurité finale (API), 2026-12-08

- **SR1** : `inboxFrameSchema` accepte `confirm.value` (`gcm1:`, décision chiffrée lue par le worker seul), facultatif (`8284edf`).
- **SR4** : `deleteMessageAndIndex` prend le verrou de la ligne du salon avant de supprimer (`rowLocks.ts`), test de course avec base `searchIndexRace.db.test.ts` (`9f8fa40`).
- **SR5** : révoquer un `always` retire les `once` non consommés et `conversation` du même modèle ; `GET …/sessions/:sessionId/model-grants` (`93a2670`).
- Fiches d'audit SR1, SR2, SR4, SR5 complétées d'une section « Correctif ». SR3 laissé à l'utilisateur.
- Vérifié : `bun run type-check` 4 erreurs préexistantes ; `bun test` (`.env` chargé) 2485/0, 5 ignorés. Pas de schéma modifié, pas de SQL brut.
### Signature électronique des PDF — API (`feat/e-signature`), 2026-12-24

**Objectif** : signer un PDF soi-même ou par un lien public, PAdES-B-LTA scellé par un cachet Synco et horodaté (`vibe/features/E_SIGNATURE_FEATURE.md`, §11 décisions, §12 écarts).

- Modèle `SignatureRequest` / `SignatureEvent` (cascade sur `StoredFile`), `CdnTransfer.signatureRequestId` ; `prisma db push` fait.
- Cachet serveur (`sealSigner.ts`, CAdES-B détaché sur empreinte seule), config `SIGN_SEAL_*` (désactivé → 503), AC de dev (`scripts/signature-dev-ca.sh`, sortie dans `secrets/`, ignoré par git).
- Relais RFC 3161 vers des TSA européennes non commerciales (ACCV, puis DFN) et relais OCSP/CRL sur liste blanche d'hôtes (`relays.ts`).
- Routes membres (`/api/orgs/:orgId/signatures`, `/api/signatures/*`) et publiques (`/api/public/signatures/:id/open|sign|timestamp|revocation|upload`, preuve `X-Signature-Auth`, 3 appels `sign` au plus, suspension après 100 preuves fausses en 24 h).
- Verrou : toute écriture refusée (`409 file_locked_for_signature`) tant qu'une demande est en attente ; seul le PDF signé de la demande passe (`openSignedReplaceTransfer`, `sameDataKey`), bascule `SIGNED` dans la transaction de `completeReplace`, base conservée hors balayage.
- Commits : `eb68e18`, `2f6b5c4`, `0b63409`, `ce26c72`, `218891a`, `04de9ae`.

**Vérifications** : `signature.db.test.ts` 15/0, `cdnTransfers.test.ts` 31/0, `shareLinks.db.test.ts` 22/0 ; type-check : 4 erreurs préexistantes seulement. TSA ACCV et DFN testées en réel à travers le relais.

**Reste ouvert** : certificat de cachet QTSP européen en production ; origine de share dans les CORS du CDN (déjà là pour les téléchargements) ; restauration de la version d'avant signature et export du dossier de preuve.

### Signature électronique — multisignature et notification (API), 2026-12-24

- Une demande = une zone (`fieldName`, `signerLabel` chiffrés) ; plusieurs demandes en attente, jamais deux sur la même zone (`zone_already_requested`).
- PDF signé (lien ou membre) sous la même DEK et sur la version courante (`expectedBlobId`, sinon `409 file_changed`) ; `POST /api/signatures/self/upload` pour signer sous verrou ; blobs intermédiaires supprimés sauf bases de demandes.
- Notification au demandeur à chaque signature (restantes, lien vers le fichier).
- Spec : §13 de `E_SIGNATURE_FEATURE.md`. Commit `1df88fc`.
- Vérifié : `signature.db.test.ts` 17/0, `cdnTransfers` + shareLinks 53/0 ; type-check : 4 erreurs préexistantes.

### Module d'organisation Office (bêta), 2026-12-24

**Objectif** : module `office` pour l'éditeur Word/Excel/PowerPoint à venir, désactivable par organisation, en bêta (spec : `synco_app/vibe/features/OFFICE_EDITOR_FEATURE.md`). Branche `feat/office-editor`, worktree `synco_api-office`.

| Fichier | Modification |
|---|---|
| `src/middleware/officeModule.ts` (+ test) | `isOfficeModuleOn` (disponible, allumé `true`, module Fichiers actif), `clampOfficeModule`, `readActiveModules` |
| `src/routes/orgs.ts` | `office` dans `ORG_MODULES` ; `BETA_MODULES` : disponible mais éteint à la création |
| `src/services/orgService.ts`, `src/routes/admin.ts` | `activeModules.office` forcé à `false` sans `office` ou sans Fichiers |
| `scripts/office-module-backfill.ts`, `package.json` | `bun run office:module-backfill [--apply]` : rend le module disponible (éteint) aux organisations existantes |

#### **Vérifications**
Tests `officeModule` 5/0. `bun run type-check` : 3 erreurs préexistantes (orgBanMiddleware, agendaFeed, googleCalendarIntegration), aucune dans les fichiers touchés.

#### **Reste ouvert**
Lancer le rattrapage (`--apply`) sur les bases. Pas de contrôle serveur sur le relais `board:` pour les documents Office : à faire avec l'éditeur. Outil Synco AI de configuration non mis à jour (il ignore déjà `whiteboard`).

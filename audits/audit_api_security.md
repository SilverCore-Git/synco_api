# 🔒 Audit de Sécurité — Backend `synco_api`

> **Date** : 16 Juillet 2026
> **Scope** : Tout le code source dans `synco_api/src/`, `prisma/schema.prisma`, `.env`, `.gitignore`
> **Auditeur** : Antigravity AI Security Audit

---

## Résumé Exécutif

L'API Synco est globalement bien structurée avec des bonnes pratiques déjà en place (Helmet, CORS, rate limiting, JWT Keycloak, Zod validation, chiffrement Prisma). Cependant, l'audit révèle **8 vulnérabilités critiques/hautes** et **14 vulnérabilités moyennes/basses** qui nécessitent une attention immédiate.

| Sévérité | Nombre |
|----------|--------|
| 🔴 CRITIQUE | 3 |
| 🟠 HAUTE | 5 |
| 🟡 MOYENNE | 8 |
| 🔵 BASSE | 6 |

---

## 🔴 Vulnérabilités CRITIQUES

### CRIT-01 · Secrets et certificats SSL commités dans Git

**Fichiers** : [.env](file:///home/moi/Documents/GitHub/synco_api/.env), `certs/server.key`, `certs/server.crt`

> [!CAUTION]
> Le fichier `.env` contient des secrets en production et `.gitignore` l'exclut, **mais les certificats SSL sont commités dans Git** (`certs/server.key`, `certs/server.crt`). De plus, le `.env` semble avoir été commité historiquement car il contient des valeurs réelles (mots de passe DB, clés Keycloak, clés de chiffrement).

**Secrets exposés dans `.env`** :
- `DATABASE_URL` avec mot de passe PostgreSQL
- `PRISMA_FIELD_ENCRYPTION_KEY` (clé de chiffrement base de données)
- `SYNCO_WEBHOOK_MASTER_KEY`
- `KEYCLOAK_ADMIN_CLIENT_SECRET`
- `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET`
- `FM_ENCRYPT_KEY` (clé de chiffrement des fichiers CDN)

**Impact** : Compromission totale de l'infrastructure si le repo est accédé.

**Remédiation** :
1. Supprimer immédiatement `certs/server.key` et `certs/server.crt` de l'historique Git (`git filter-branch` ou `BFG Repo-Cleaner`)
2. Régénérer **TOUS** les secrets (DB password, encryption keys, Keycloak secret, LiveKit keys)
3. Ajouter `certs/*.key` et `certs/*.crt` au `.gitignore`
4. Utiliser un gestionnaire de secrets (Vault, AWS Secrets Manager, etc.)

---

### CRIT-02 · Absence de vérification d'autorisation sur les messages (IDOR)

**Fichier** : [messages.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/messages.ts#L14-L59)

```typescript
// GET /api/messages/threads/:threadId — N'importe quel utilisateur authentifié peut lire les messages
router.get('/threads/:threadId', async (req, res) => {
  const threadId = String(req.params.threadId);
  // ❌ AUCUNE vérification que l'utilisateur est membre du thread !
  const messages = await prisma.message.findMany({ where: { threadId } });
});
```

**Aussi affecté** :
- `GET /api/messages/message/:messageId` — Lecture de n'importe quel message par ID (L114-139)
- `PATCH /api/messages/message/:messageId` — **N'importe quel utilisateur peut modifier n'importe quel message** (L142-185). Le `senderId` n'est pas vérifié.

**Impact** : Un utilisateur authentifié peut lire et modifier tous les messages de la plateforme.

**Remédiation** : Ajouter un appel à `getPermission()` ou vérifier l'appartenance au thread avant toute opération.

---

### CRIT-03 · Suppression de thread sans vérification d'autorisation

**Fichier** : [threads.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/threads.ts#L277-L291)

```typescript
// DELETE /api/threads/:threadId — AUCUNE vérification de permission !
router.delete('/:threadId', async (req, res) => {
  const threadId = String(req.params.threadId);
  await prisma.thread.delete({ where: { id: threadId } }); // N'importe qui peut supprimer n'importe quel thread
});
```

**Aussi affecté** :
- `PATCH /api/threads/:threadId` — Modification de thread sans vérification de permission (L240-274)
- `GET /api/threads/org/:orgId` — Lecture des threads org sans vérifier l'appartenance (L10-32)

**Impact** : Destruction de données par tout utilisateur authentifié.

**Remédiation** : Ajouter `getPermission(userId, { threadId })` et vérifier `canDelete`.

---

## 🟠 Vulnérabilités HAUTES

### HIGH-01 · Injection dans le header Content-Disposition (Header Injection)

**Fichier** : [cdnRoutes.ts](file:///home/moi/Documents/GitHub/synco_api/src/cdn/cdnRoutes.ts#L94)

```typescript
res.setHeader('Content-Disposition', `attachment; filename="${originalName}"`);
```

Le `originalName` provient de la base de données (le nom de fichier original envoyé par l'utilisateur). Si le nom contient des caractères spéciaux comme `"`, `\n`, `\r`, cela permet une **injection de header HTTP**.

**Remédiation** :
```typescript
const safeName = originalName.replace(/[^\w\s\-_.]/g, '_');
res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
```

---

### HIGH-02 · Mise à jour de statistiques org sans autorisation

**Fichier** : [orgs.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/orgs.ts#L238-L272)

```typescript
// PATCH /api/orgs/:orgId/stats — AUCUNE vérification de permission
router.patch('/:orgId/stats', validateRequest(validators.updateOrgStatsSchema), async (req, res) => {
  const { memberCount, onlineCount } = req.body;
  const org = await prisma.organization.update({ ... }); // Tout utilisateur peut manipuler les stats
});
```

**Aussi affecté** : `PATCH /api/orgs/:orgId/config` (L274-317) — Modification de la config org (maxUsers, maxStorage) sans vérification d'autorisation.

**Impact** : Un attaquant peut augmenter les limites de stockage ou corrompre les statistiques.

---

### HIGH-03 · Téléchargement de fichier sans vérification de propriété

**Fichier** : [cdnRoutes.ts](file:///home/moi/Documents/GitHub/synco_api/src/cdn/cdnRoutes.ts#L79-L115)

```typescript
// GET /cdn/download/:id — Tout utilisateur authentifié peut télécharger n'importe quel fichier
router.get('/download/:id', async (req, res) => {
  const fileId = String(req.params.id);
  const { decryptedStream } = await fileManager.getDownloadStream(fileId);
  // ❌ Aucune vérification que l'utilisateur a accès au fichier
});
```

**Impact** : IDOR — un utilisateur peut télécharger les fichiers d'autres organisations.

---

### HIGH-04 · Taille d'upload excessive (10 Go)

**Fichier** : [cdnRoutes.ts](file:///home/moi/Documents/GitHub/synco_api/src/cdn/cdnRoutes.ts#L14-L20)

```typescript
const upload = multer({
  limits: {
    fileSize: 10 * 1024 * 1024 * 1024, // 10GB max
    files: 10
  }
});
```

**Impact** : Un utilisateur peut envoyer 10 fichiers de 10 Go = 100 Go par requête, épuisant le stockage et la bande passante du serveur. C'est un vecteur de DoS très puissant.

**Remédiation** : Réduire à une taille raisonnable (50 Mo-500 Mo) et ajouter un quota par utilisateur/organisation.

---

### HIGH-05 · Mise à jour de clé publique E2EE sans restriction

**Fichier** : [users.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/users.ts#L198-L214)

```typescript
// POST /api/users/me/update-attr — Aucune validation du body
router.post('/me/update-attr', async (req, res) => {
  const { attributs } = req.body;
  await updateUserSettings(userId, attributs); // Passe directement à Keycloak !
});
```

Le endpoint accepte un objet `attributs` arbitraire et le transmet directement à l'API admin Keycloak. Un attaquant pourrait potentiellement modifier des attributs Keycloak sensibles.

De plus, à la ligne 211 :
```typescript
res.status(500).json({ error: err }); // ❌ Fuite de l'erreur brute
```

---

## 🟡 Vulnérabilités MOYENNES

### MED-01 · Pas de validation de type MIME sur l'upload

**Fichier** : [cdnRoutes.ts](file:///home/moi/Documents/GitHub/synco_api/src/cdn/cdnRoutes.ts#L25-L77)

Le type MIME est pris directement de `req.file.mimetype` (fourni par le client) sans vérification côté serveur. Un attaquant peut uploader un fichier exécutable avec un MIME `image/png`.

**Remédiation** : Utiliser une librairie comme `file-type` pour détecter le vrai type MIME à partir du contenu.

---

### MED-02 · WebSocket : pas de rate limiting ni de validation de taille

**Fichier** : [thread.ts (WS)](file:///home/moi/Documents/GitHub/synco_api/src/websocket/routes/thread.ts)

Les handlers WebSocket (`send-message`, `edit-message`, etc.) n'ont **aucun rate limiting**. Le rate limiter Express ne s'applique qu'aux routes HTTP `/api/*`.

Un client malveillant pourrait :
- Envoyer des milliers de messages par seconde
- Spammer des événements `typing` pour DDoS les autres clients
- Envoyer des messages de taille illimitée (aucune validation de longueur du `content`)

**Remédiation** : Implémenter un rate limiter par socket et valider la taille des payloads.

---

### MED-03 · Cache utilisateur sans expiration (memory leak + données stale)

**Fichier** : [thread.ts (WS)](file:///home/moi/Documents/GitHub/synco_api/src/websocket/routes/thread.ts#L7-L29)

```typescript
const globalUserCache = new Map<string, any>(); // ❌ Jamais nettoyé !
```

Ce cache grandit indéfiniment et ne reflète pas les mises à jour de profil (nom, avatar).

**Remédiation** : Utiliser un cache LRU avec TTL (ex: `lru-cache`).

---

### MED-04 · PATCH /api/users/me — Mass Assignment

**Fichier** : [users.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/users.ts#L292-L340)

```typescript
user = await prisma.user.update({
  where: { id: user.id },
  data: { ...user as Object, name, email, avatarUrl, job, description },
});
```

Le spread `...user as Object` inclut **tous** les champs de l'utilisateur dans le `data`, puis les champs du body les écrasent. Si Prisma ne filtre pas correctement, cela pourrait permettre de modifier des champs non autorisés (`publicKey`, `encryptedPrivateKey`, `data`). De plus, **aucune validation Zod** n'est appliquée sur ce endpoint.

---

### MED-05 · Suppression de fichier CDN sans vérification de propriété

**Fichier** : [cdnRoutes.ts](file:///home/moi/Documents/GitHub/synco_api/src/cdn/cdnRoutes.ts#L153-L161)

```typescript
// DELETE /cdn/:id — N'importe qui peut supprimer n'importe quel fichier
router.delete('/:id', async (req, res) => {
  await fileManager.deleteFile(String(req.params.id));
});
```

**Impact** : IDOR — suppression de fichiers d'autres utilisateurs/organisations.

---

### MED-06 · `getPermission` non-awaité dans CDN upload

**Fichier** : [cdnRoutes.ts](file:///home/moi/Documents/GitHub/synco_api/src/cdn/cdnRoutes.ts#L31)

```typescript
const perm = getPermission(ownerId, { orgId, spaceId: workspaceId }); // ❌ Manque await !
```

`getPermission` est une fonction `async` qui retourne une Promise. Sans `await`, `perm` sera toujours truthy (c'est un objet Promise), rendant la vérification de permission **complètement inefficace**.

---

### MED-07 · `getPermission` non-awaité dans WebSocket thread

**Fichier** : [thread.ts (WS)](file:///home/moi/Documents/GitHub/synco_api/src/websocket/routes/thread.ts#L54)

```typescript
const perm = getPermission(userId, { spaceId: thread.workspaceId }); // ❌ Manque await !
```

Même problème que MED-06 — la vérification est bypassée.

---

### MED-08 · Pas de validation sur `PATCH /api/spaces/:spaceId/members`

**Fichier** : [spaces.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/spaces.ts#L591-L655)

Le `membersId` et les `keys` sont acceptés directement du body sans validation Zod. Un attaquant pourrait injecter des IDs arbitraires pour s'ajouter comme membre d'un espace.

---

## 🔵 Vulnérabilités BASSES

### LOW-01 · Usage massif de `any` dans le code TypeScript

**Fichiers affectés** : `authMiddleware.ts`, `auth.ts`, `thread.ts (WS)`, `users.ts`, `orgs.ts`, `tasks.ts`

Le type `req.user` est déclaré comme `any`, ce qui empêche le compilateur de détecter les accès à des propriétés inexistantes. Le fichier `tasks.ts` utilise `Request | any` et `Response | any` comme types de paramètres.

---

### LOW-02 · Erreurs brutes exposées en mode développement

**Fichier** : [auth.ts](file:///home/moi/Documents/GitHub/synco_api/src/middleware/auth.ts#L25)

```typescript
res.status(status).json({
  error: process.env.NODE_ENV === 'development' ? err.message : 'Internal Server Error'
});
```

Si `NODE_ENV` n'est pas explicitement set en production, les messages d'erreur internes seront exposés.

---

### LOW-03 · Fuite d'erreur complète sur update-attr

**Fichier** : [users.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/users.ts#L211)

```typescript
res.status(500).json({ error: err }); // ❌ Sérialise l'objet d'erreur complet
```

Peut exposer des stack traces et des détails internes de Keycloak.

---

### LOW-04 · `BigInt` prototype polluée globalement

**Fichier** : [index.ts](file:///home/moi/Documents/GitHub/synco_api/src/index.ts#L1)

```typescript
(BigInt.prototype as any).toJSON = function () { ... };
```

Pollution du prototype global, potentiellement source de bugs et incompatibilités.

---

### LOW-05 · Pagination non bornée sur WebSocket DM history

**Fichier** : [dm.ts (WS)](file:///home/moi/Documents/GitHub/synco_api/src/websocket/routes/dm.ts#L7)

```typescript
socket.on("join-dm", async ({ recipientId, limit = 40 }) => { ... });
```

Le client peut passer un `limit` arbitraire (ex: 100000) pour charger tous les messages en une seule requête, causant une surcharge mémoire et CPU.

---

### LOW-06 · LiveKit kick sans vérification d'autorisation

**Fichier** : [LiveKit.ts](file:///home/moi/Documents/GitHub/synco_api/src/routes/LiveKit.ts#L71-L87)

```typescript
router.delete('/rooms/:threadId/participants/:identity', async (req, res) => {
  await roomService.removeParticipant(threadId, identity); // Tout utilisateur peut expulser
});
```

---

## 📋 Tableau Récapitulatif des Correctifs Prioritaires

| Priorité | ID | Description | Effort |
|----------|----|-------------|--------|
| 🔴 P0 | CRIT-01 | Rotation des secrets + nettoyage Git | 2-4h |
| 🔴 P0 | CRIT-02 | Ajout d'auth sur toutes les routes messages | 1-2h |
| 🔴 P0 | CRIT-03 | Ajout d'auth sur DELETE/PATCH threads | 30min |
| 🟠 P1 | HIGH-02 | Auth sur PATCH stats/config orgs | 30min |
| 🟠 P1 | HIGH-03 | Vérification propriété sur CDN download | 1h |
| 🟠 P1 | MED-06/07 | Ajouter `await` sur `getPermission` | 10min |
| 🟠 P1 | HIGH-04 | Réduire limite upload + quotas | 1h |
| 🟡 P2 | MED-02 | Rate limiting WebSocket | 2h |
| 🟡 P2 | MED-04 | Validation Zod sur PATCH /me | 30min |
| 🟡 P2 | MED-05 | Auth sur DELETE CDN | 30min |
| 🟡 P2 | HIGH-01 | Sanitizer Content-Disposition | 15min |

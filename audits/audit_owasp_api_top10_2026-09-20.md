# 🔒 Audit de sécurité API — `synco_api`

> **Date** : 20 septembre 2026
> **Référentiel** : OWASP API Security Top 10 (2023)
> **Périmètre** : intégralité de `src/` (routes REST, contrôleurs, middlewares, services, couche WebSocket, CDN/FileManager, webhooks, intégration IA), `prisma/schema.prisma`, `.env` / `.env.example`, `index.ts`
> **Méthode** : revue manuelle exhaustive du code (≈ 23 650 lignes), suivi des chaînes d'autorisation route → middleware → `getPermission` → `resolvePermissions`, analyse des flux de données sortants (REST + `io.emit`)

---

## 1. Synthèse de la posture de sécurité

La base de code est **nettement au-dessus de la moyenne** pour une API de cette taille. Les fondations sont saines et plusieurs campagnes de durcissement antérieures (`audits/`) ont laissé des traces visibles et correctes :

**Points forts confirmés**

- **Aucune injection SQL/NoSQL/commande possible** : 100 % des accès base passent par le query builder Prisma. Zéro occurrence de `$queryRaw`, `$executeRaw`, `exec`, `spawn`, `eval`, `new Function` dans tout `src/`.
- **Aucun *mass assignment* par diffusion d'objet** : zéro occurrence de `data: req.body` ou `...req.body` vers Prisma. Les mises à jour sont écrites champ par champ.
- **Authentification Keycloak correcte** : vérification JWKS, `algorithms: ['RS256']` explicite (pas de confusion d'algorithme), contrôle de l'`issuer`, `clockTolerance` borné, validation de forme du payload, et revalidation périodique des sessions WebSocket avec fenêtre de grâce (`ws.ts:188-211`).
- **Confinement multi-tenant au cœur du moteur de permissions** : `resolvePermissionsFull()` (`src/utils/resolvePermission.ts:84-103`) revérifie systématiquement que la ressource ciblée appartient bien à l'organisation pour laquelle les droits ont été résolus — le contrôle qui ferme la classe entière d'attaques « mon orgId + ton spaceId ».
- **Chiffrement fichiers** AES-256-GCM + HMAC-SHA512, clé 32 octets obligatoire au démarrage, stockage par UUID (pas de traversée de chemin possible), vérification MIME par signature binaire avec `forceDownload` sur type inconnu.
- **SSRF encadré** : `ssrfGuard.ts` valide protocole, plages IP privées (IPv4 + IPv6 + mapped), et **épingle l'IP résolue** pour fermer le TOCTOU de rebinding DNS. Le callback OnlyOffice a son propre *allowlist* d'hôtes et une liaison `document.key` ↔ `fileId` anti-rejeu.
- **Anti-bruteforce PIN v3** robuste (backoff exponentiel plafonné, comparaison à temps constant, alerte e-mail, pas d'oracle de timing pendant le verrou).

**Faiblesse structurelle dominante**

Le défaut récurrent n'est **pas** l'absence de contrôle, c'est la **granularité** du contrôle. Le motif `const perm = await getPermission(userId, { … }); if (!perm) return 403;` est utilisé comme si « `perm` non nul » signifiait « autorisé sur cette ressource ». Or `getPermission()` ne renvoie `null` que si l'appelant **n'est pas membre de l'organisation**. Comme le rôle `MEMBER` a `VIEW`/`READ`/`WRITE` à `ALLOW` par défaut (`permissions.config.ts:98-127`), tout membre d'une organisation franchit ce test sur **n'importe quelle** ressource de cette organisation.

Deux frontières applicatives réelles sont donc contournables, parce qu'elles vivent dans des colonnes (`WorkSpace.membersId`, `Thread.isPrivate` / `Thread.membersId`) que ce test ne consulte jamais :

1. **l'appartenance à un espace de travail** — appliquée sur `GET /api/spaces/:spaceId` mais pas sur ses routes sœurs ;
2. **la confidentialité d'un salon privé** — correctement appliquée côté WebSocket (`join-thread`, `send-message`) mais **absente** des routes REST équivalentes et du minting de token LiveKit.

À cela s'ajoutent **deux fuites de matériel cryptographique E2EE** (`encryptedPrivateKey`, `keyIv`, `pinSalt`) causées par un `include: { user: true }` Prisma non filtré, et **une escalade de privilèges** : la garde anti-escalade présente sur l'*édition* des rôles est absente de leur *assignation*.

**Décompte**

| Sévérité | Nombre |
|----------|--------|
| 🔴 Critique | 2 |
| 🟠 Élevée | 6 |
| 🟡 Moyenne | 9 |
| 🔵 Basse | 9 |

**Couverture OWASP API Top 10**

| # | Catégorie | Verdict |
|---|-----------|---------|
| API1 | Broken Object Level Authorization | ❌ **6 failles** (C1, H2, H3, H4, H5, M2) |
| API2 | Broken Authentication | 🟡 Mécanisme sain ; 2 durcissements de config (M6) |
| API3 | Broken Object Property Level Auth. | ❌ **3 failles** (C1, C2, M4) |
| API4 | Unrestricted Resource Consumption | 🟡 **3 failles** (M5, M7, B4) |
| API5 | Broken Function Level Authorization | ❌ **4 failles** (H1, H6, M3, B3) |
| API6 | Unrestricted Access to Sensitive Business Flows | 🟡 **1 faille** (M1) |
| API7 | Server Side Request Forgery | ✅ Conforme |
| API8 | Security Misconfiguration | 🟡 **2 failles** (M6, B5) |
| API9 | Improper Inventory Management | 🟡 **1 faille** (M8) |
| API10 | Unsafe Consumption of APIs | ✅ Conforme |

---

## 2. Tableau des vulnérabilités

| ID | Sévérité | Fichier:Ligne | Type (OWASP) | Impact |
|----|----------|---------------|--------------|--------|
| **C1** | 🔴 Critique | `src/routes/roles.ts:320-346` | BOLA + BPOA (API1/API3) | Tout membre d'une org obtient `encryptedPrivateKey` + `keyIv` + `pinSalt` + `email` de n'importe quel utilisateur porteur d'un rôle — **y compris dans une autre organisation** (`roleId` non scopé). Compromission du chiffrement E2EE. |
| **C2** | 🔴 Critique | `src/routes/orgs.users.ts:446-471` | BPOA (API3) | À chaque `inviteLink/accept`, le matériel E2EE du nouvel arrivant est **diffusé en WebSocket à tous les membres** de l'org. |
| **H1** | 🟠 Élevée | `src/routes/roles.ts:359-405`<br>`src/routes/orgs.users.ts:531-624` | BFLA (API5) | Un porteur de `ORG_ROLES` s'auto-assigne le rôle système `ADMIN` (toutes permissions `ALLOW`) → prise de contrôle complète de l'organisation. Seul `OWNER` est protégé. |
| **H2** | 🟠 Élevée | `src/routes/LiveKit.ts:23-91`<br>`src/routes/ThreadInvites.ts:21-65` | BOLA (API1) | Tout membre de l'org obtient un token LiveKit pour un **salon vocal privé** dont il n'est pas membre (écoute des communications), et peut en générer un lien d'invitation public valable 30 jours. |
| **H3** | 🟠 Élevée | `src/routes/searchIndex.ts:53-72`<br>`src/routes/searchIndex.ts:96-146` | BOLA (API1) | **Aucun contrôle d'accès**. Tout utilisateur authentifié lit l'index de recherche de n'importe quel salon de la plateforme (cross-tenant) et injecte des entrées dans l'index d'un salon arbitraire. |
| **H4** | 🟠 Élevée | `src/routes/messages.ts:15-71`<br>`src/routes/messages.ts:165-202` | BOLA (API1) | L'historique complet des **salons privés** est lisible par tout membre de l'org via REST, alors que le même accès est correctement refusé en WebSocket. Permission `READ` jamais vérifiée. |
| **H5** | 🟠 Élevée | `src/routes/spaces.ts:162,211,259,353,411,625`<br>`src/cdn/cdnRoutes.ts:255-268` | BOLA (API1) | Lister / déplacer / supprimer / télécharger les fichiers et dossiers de **tout espace de l'org**, y compris ceux dont l'appelant n'est pas membre. |
| **H6** | 🟠 Élevée | `src/cdn/cdnRoutes.ts:70-77` | BFLA (API5) | La permission `UPLOAD` **n'est jamais évaluée** sur la route d'upload. Un rôle `GUEST` (`UPLOAD: DENY`) dépose des fichiers jusqu'au quota de l'organisation. |
| **M1** | 🟡 Moyenne | `src/websocket/routes/notifications.ts:27-99` | Sensitive Business Flow (API6) | Envoi de notifications in-app **et push FCM/APNS** au contenu arbitraire vers n'importe quel `userId` de la plateforme, sans lien organisationnel. Phishing / spam. La route REST équivalente, elle, l'interdit. |
| **M2** | 🟡 Moyenne | `src/routes/roles.ts:532,559,611,637` | BOLA (API1) | `folderId` / `fileId` jamais vérifiés contre `orgId` : un porteur de `ORG_ROLES` lit et **efface** les overrides de permission de fichiers/dossiers d'organisations tierces. |
| **M3** | 🟡 Moyenne | `src/controllers/webhooks.ts:583-655`<br>`src/controllers/webhooks.ts:665-716` | BFLA (API5) | `testWebhook` et `getWebhookStats` n'exigent qu'une simple appartenance à l'org, pas `ORG_WEBHOOKS`. `testWebhook` **publie un vrai message** dans le salon cible du webhook. |
| **M4** | 🟡 Moyenne | `src/routes/users.ts:296-322`<br>`src/lib/keycloak.ts:17-35` | Mass assignment (API3) | Écriture d'attributs Keycloak **arbitraires** sur son propre compte, sans liste blanche de clés. Escalade si le realm mappe un attribut vers un claim/rôle. |
| **M5** | 🟡 Moyenne | `src/middleware/webhookRateLimiter.ts:26-32,148-155` | Resource Consumption (API4) | `keyGenerator` utilise `req.params.webhookId`, **contrôlé par l'attaquant** : chaque ID inventé ouvre son propre compteur. Le garde-fou anti-inflation de `WebhookAuditLog` est inopérant. |
| **M6** | 🟡 Moyenne | `.env`<br>`src/index.ts:63-77`<br>`src/middleware/authMiddleware.ts:90` | Misconfiguration (API8) | `NODE_ENV=development` (erreurs internes exposées + HTTP autorisé par `ssrfGuard`), `KEYCLOAK_CLIENT_ID` absent (**vérification `aud` désactivée**), `TRUST_PROXY_HOPS` absent (rate limiting global derrière proxy). |
| **M7** | 🟡 Moyenne | `src/routes/users.ts:690-760`<br>`src/routes/aiProxy.ts:11` | Resource Consumption (API4) | Aucune limite dédiée sur le changement de mot de passe (bruteforce via ROPC Keycloak) ni sur le proxy IA (facturation de la clé API de l'org). Seul le quota global 300 req/15 min s'applique. |
| **M8** | 🟡 Moyenne | `src/controllers/webhooks.ts` (×8) | Info disclosure (API9) | `message: error.message` renvoyé au client : court-circuite l'assainissement de `handleErrors`, expose messages Prisma/Node internes. |
| **M9** | 🟡 Moyenne | `src/middleware/webhookAuth.ts:74-114` | Broken Authentication (API2) | La signature HMAC n'est vérifiée **que si** le client envoie les en-têtes. Un attaquant en possession du seul token d'URL les omet et contourne intégralement la signature et l'anti-rejeu. |
| **B1** | 🔵 Basse | `src/routes/spaces.ts:463-500` | BOLA (API1) | `parentId` non vérifié : dossier rattachable à un parent d'un autre espace → héritage de permissions inter-espaces via `resolveFolderOverrides`. |
| **B2** | 🔵 Basse | `src/routes/threads.ts:319-374` | BFLA (API5) | `FOLDER_MANAGE` permet de passer `isPrivate: false` sur un salon privé, et de déplacer un salon vers une `categoryId` d'un autre espace. |
| **B3** | 🔵 Basse | `src/routes/tasks.ts:331-372` | BFLA (API5) | Toute liste de tâches de l'org est modifiable/supprimable par tout membre (aucune permission ni propriété vérifiée). |
| **B4** | 🔵 Basse | `src/peer-server/peer.ts:6-12` | Misconfiguration (API8) | Serveur PeerJS exposé **sans authentification** avec `allow_discovery: true` → énumération publique des pairs connectés. |
| **B5** | 🔵 Basse | `src/controllers/webhooks.ts:530-550` | Info disclosure | Ancien et nouveau tokens webhook stockés **en clair** dans `WebhookAuditLog.metadata`. |
| **B6** | 🔵 Basse | `src/middleware/validation.ts:7` | Mass assignment (API3) | `parseAsync` sans réassignation de `req.body` : les champs inconnus survivent (aucun schéma n'est `.strict()`). Inoffensif aujourd'hui, piège pour la prochaine évolution. |
| **B7** | 🔵 Basse | `src/routes/reactions.ts:30,246` | Resource Consumption (API4) | `emoji` non validé (ni longueur, ni format) avant persistance. |
| **B8** | 🔵 Basse | `src/routes/users.ts:526-535` | Data integrity | `PATCH /api/users/me` permet de réécrire `email` en base sans aucune vérification de possession → usurpation d'identité visuelle dans l'org. |
| **B9** | 🔵 Basse | `src/services/ai/toolRegistry.ts:98` | Bug fonctionnel | `getTask(orgId, args.taskId)` appelé avec 2 arguments pour une signature à 3 : l'outil IA `get_task` est cassé (échoue en *fail-closed*, donc sans impact sécurité). |

---

## 3. Détail et correctifs

### 🔴 C1 — Fuite du matériel cryptographique E2EE (BOLA + BPOA)

**Fichier** : `src/routes/roles.ts:320-346`

Deux défauts se cumulent sur la même route.

```ts
router.get('/:orgId/roles/:roleId/members', async (req, res) => {
    const perm = await getPermission(userId, { orgId });   // ← vérifie l'org du CHEMIN
    if (!perm) { res.status(403)…; return; }

    const members = await prisma.memberRole.findMany({
      where: { roleId },                                    // ← ① roleId jamais scopé à orgId
      include: { member: { include: { user: true } } },     // ← ② ligne User complète
    });

    res.json(members.map(mr => ({ …, user: mr.member.user, … })));
});
```

① Le `roleId` n'est jamais confronté à `orgId`. L'appelant prouve son appartenance à **son** organisation, puis interroge le rôle d'**une autre**.

② `include: { user: true }` renvoie la ligne `User` entière. D'après `prisma/schema.prisma:25-28`, elle contient `publicKey`, **`encryptedPrivateKey`**, **`keyIv`** et **`pinSalt`**. Le décorateur `/// @encrypted` ne protège qu'au repos : `prisma-field-encryption` déchiffre de façon transparente, et la réponse HTTP contient donc les valeurs en clair.

**Impact.** Un simple `MEMBER` liste les rôles de son org (`GET /:orgId/roles`, ouvert à tout membre), récupère le `roleId` du rôle `OWNER`, puis appelle cette route et obtient le triplet `encryptedPrivateKey` + `keyIv` + `pinSalt` du propriétaire. Pour un compte hérité (PIN v1/v2, dérivation entièrement côté client), un bruteforce hors-ligne du PIN à 4 chiffres est immédiat : 10 000 candidats. La clé privée RSA récupérée déchiffre alors **toutes** les `ThreadKey`, `WorkspaceKey`, `DMConversationKey` et `AiSessionKey` de la victime, c'est-à-dire l'intégralité de ses contenus E2EE. Les comptes PIN v3 sont protégés par le `wrapSecret` conservé côté serveur, mais la fuite d'`email` et la portée cross-tenant restent entières.

**Correctif** — remplacer intégralement le corps de la route :

```ts
// GET /api/orgs/:orgId/roles/:roleId/members — Liste les membres d'un rôle
router.get('/:orgId/roles/:roleId/members', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const roleId = String(req.params.roleId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    // Le rôle doit appartenir à l'organisation contre laquelle les droits
    // viennent d'être résolus — sans ça l'autorisation porte sur une org
    // et l'effet sur une autre (cf. audit C1).
    const role = await prisma.role.findFirst({
      where: { id: roleId, orgId },
      select: { id: true },
    });
    if (!role) {
      res.status(404).json({ error: 'Rôle introuvable' });
      return;
    }

    const members = await prisma.memberRole.findMany({
      where: { roleId, member: { organizationId: orgId } },
      include: {
        member: {
          include: {
            // Liste blanche stricte : encryptedPrivateKey / keyIv / pinSalt
            // ne doivent jamais quitter le serveur pour un autre que leur
            // propriétaire (cf. audit C1).
            user: {
              select: {
                id: true,
                name: true,
                pseudo: true,
                avatarUrl: true,
                job: true,
                publicKey: true,
              },
            },
          },
        },
      },
    });

    res.json(members.map(mr => ({
      id: mr.id,
      memberId: mr.memberId,
      user: mr.member.user,
      assignedAt: mr.assignedAt,
    })));

  } catch (error) {
    console.error('GET Role Members Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});
```

**Durcissement recommandé (défense en profondeur).** Ces quatre colonnes n'ont aucune raison d'être sélectionnables par défaut. Centraliser une projection réutilisable et interdire `user: true` par revue de code :

```ts
// src/utils/userSelect.ts
/** Projection publique d'un User. Ne jamais renvoyer encryptedPrivateKey,
 *  keyIv ni pinSalt à quelqu'un d'autre que leur propriétaire. */
export const PUBLIC_USER_SELECT = {
  id: true, name: true, pseudo: true, avatarUrl: true,
  job: true, description: true, publicKey: true, createdAt: true,
} as const;
```

---

### 🔴 C2 — Diffusion WebSocket du matériel E2EE à toute l'organisation

**Fichier** : `src/routes/orgs.users.ts:446-471`

```ts
const [member, …] = await prisma.$transaction([
  prisma.orgMember.create({
    data: { organizationId: invite.organizationId, userId: user.id, role: 'MEMBER' },
    include: { user: true }          // ← ligne User complète
  }),
  …
]);

io.to(`org:${invite.organizationId}`).emit('member:new', { member });  // ← diffusée à tous
```

Même primitive que C1, canal différent : à **chaque** acceptation de lien d'invitation, `encryptedPrivateKey`, `keyIv`, `pinSalt` et `email` du nouvel arrivant sont poussés en temps réel vers chaque socket abonné à la room `org:<id>`. Aucune action offensive n'est requise : il suffit d'être connecté et d'écouter. Un attaquant déjà membre peut même provoquer l'événement en invitant une cible.

**Correctif** :

```ts
const [member, _resInvite, _updateThreads, _updateCategories] = await prisma.$transaction([
  prisma.orgMember.create({
    data: {
      organizationId: invite.organizationId,
      userId: user.id,
      role: 'MEMBER'
    },
    include: {
      // Cet objet part en broadcast WebSocket à toute l'organisation :
      // liste blanche obligatoire, jamais la ligne User complète (audit C2).
      user: {
        select: {
          id: true,
          name: true,
          pseudo: true,
          avatarUrl: true,
          job: true,
          publicKey: true,
        },
      },
    }
  }),
  prisma.orgInvite.update({ where: { code }, data: { uses: { increment: 1 } } }),
  prisma.thread.updateMany({
    where: { organizationId: invite.organizationId, workspaceId: null, isPrivate: false },
    data: { membersId: { push: user.id } }
  }),
  prisma.category.updateMany({
    where: { organizationId: invite.organizationId, workspaceId: null },
    data: { membersId: { push: user.id } }
  })
]);
```

> Vérifier ensuite côté `synco_app` que le handler `member:new` ne lisait aucun des champs retirés.

---

### 🟠 H1 — Escalade de privilèges : `ORG_ROLES` → `ADMIN`

**Fichiers** : `src/routes/roles.ts:359-405` · `src/routes/orgs.users.ts:531-624`

La création et l'édition de rôles sont **correctement** bornées (`roles.ts:89-99` et `182-192`) : on ne peut pas accorder une permission qu'on ne détient pas. Mais cette borne est absente de l'**assignation** :

```ts
// roles.ts:404-407 — seul OWNER est protégé
if (role.isSystem && role.name === 'OWNER' && perm.role !== 'OWNER') {
  res.status(403).json({ error: 'Seul le propriétaire peut assigner le rôle OWNER' });
  return;
}
await prisma.memberRole.upsert({ … });   // ← ADMIN passe librement
```

Or `SYSTEM_ROLE_DEFAULTS.ADMIN` vaut `ALLOW` sur **toutes** les permissions (`permissions.config.ts:94-96`). Un rôle personnalisé créé avec la seule permission `ORG_ROLES` — le cas d'usage légitime « gestionnaire des rôles », que la borne anti-escalade autorise explicitement — peut donc s'assigner `ADMIN` à lui-même et obtenir tout le reste : `ORG_GENERAL`, `ORG_STORAGE`, `SPACE_DELETE`, `CONTENT_DELETE`, `ORG_WEBHOOKS`, `ORG_AI` (et donc la clé API IA de l'organisation). La même faille existe sur `PATCH /api/orgs/users/:orgId/role/:memberId`, qui accepte un tableau `roleIds` arbitraire avec la même unique protection `OWNER`.

**Correctif — `src/routes/roles.ts`**, dans `POST /:orgId/roles/:roleId/members`, remplacer le bloc de protection :

```ts
    // Protéger l'assignation du rôle OWNER
    if (role.isSystem && role.name === 'OWNER' && perm.role !== 'OWNER') {
      res.status(403).json({ error: 'Seul le propriétaire peut assigner le rôle OWNER' });
      return;
    }

    // Même borne anti-escalade qu'à la création/édition d'un rôle (cf. H1) :
    // assigner un rôle, c'est accorder ses permissions. Sans ce contrôle,
    // ORG_ROLES seul suffit à s'octroyer ADMIN (toutes permissions ALLOW)
    // et donc à prendre le contrôle complet de l'organisation.
    if (!perm.isOwner) {
      const grantedByRole = await resolveRoleEffectivePermissions(role.id, role.name);
      const escalating = PERMISSION_KEYS.filter(
        k => grantedByRole[k] === 'ALLOW' && !perm.permissions[k]
      );
      if (escalating.length > 0) {
        res.status(403).json({
          error: 'Vous ne pouvez pas assigner un rôle accordant des permissions que vous ne possédez pas',
          permissions: escalating,
        });
        return;
      }
    }
```

Helper à ajouter en haut de `src/routes/roles.ts` :

```ts
/**
 * Permissions effectives accordées par un rôle : lignes RolePermission en base,
 * complétées par les defaults système pour les clés absentes. Utilisé pour
 * empêcher qu'assigner un rôle ne devienne un chemin d'escalade (cf. audit H1).
 */
async function resolveRoleEffectivePermissions(
  roleId: string,
  roleName: string
): Promise<Record<string, PermissionValue>> {
  const dbPerms = await prisma.rolePermission.findMany({ where: { roleId } });
  const systemDefaults = SYSTEM_ROLE_DEFAULTS[roleName];

  const effective: Record<string, PermissionValue> = {};
  for (const key of PERMISSION_KEYS) {
    const dbPerm = dbPerms.find(p => p.permission === key);
    if (dbPerm && dbPerm.value !== 'INHERIT') {
      effective[key] = dbPerm.value as PermissionValue;
    } else {
      effective[key] = systemDefaults?.[key] ?? 'INHERIT';
    }
  }
  return effective;
}
```

Imports à compléter :

```ts
import {
  PERMISSION_KEYS,
  PERMISSION_REGISTRY,
  SYSTEM_ROLE_DEFAULTS,
  permissionSchema,
  permissionValueSchema,
  type PermissionValue,
} from '@/config/permissions.config.js';
```

**Correctif — `src/routes/orgs.users.ts`**, dans `PATCH /:orgId/role/:memberId`, juste après la validation `newRoles.length !== roleIds.length` :

```ts
    // Même borne que POST /roles/:roleId/members (audit H1) : un porteur de
    // ORG_ROLES ne peut pas s'octroyer (ni octroyer) un rôle plus puissant
    // que le sien en le remplaçant en bloc via cette route.
    if (!perm.isOwner) {
      for (const role of newRoles) {
        const granted = await resolveRoleEffectivePermissions(role.id, role.name);
        const escalating = PERMISSION_KEYS.filter(
          k => granted[k] === 'ALLOW' && !perm.permissions[k]
        );
        if (escalating.length > 0) {
          res.status(403).json({
            error: `Le rôle "${role.name}" accorde des permissions que vous ne possédez pas`,
            permissions: escalating,
          });
          return;
        }
      }
    }
```

> Exporter `resolveRoleEffectivePermissions` depuis un module partagé (par ex. `src/services/roleService.ts`) plutôt que de le dupliquer.

---

### 🟠 H2 — Salons vocaux privés accessibles à tout membre de l'organisation

**Fichiers** : `src/routes/LiveKit.ts:23-91` · `src/routes/ThreadInvites.ts:21-65`

```ts
const perm = await getPermission(userId, { threadId });
if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de ce salon." });
```

Le message d'erreur annonce un contrôle d'appartenance au salon, le code n'en fait aucun : `getPermission` résout l'`orgId` du salon puis vérifie l'appartenance à l'**organisation**. `Thread.isPrivate` et `Thread.membersId` ne sont jamais consultés. Le token LiveKit est ensuite émis avec `roomJoin: true` et `canSubscribe: true` sur `room: threadId`.

L'incohérence est flagrante : le handler WebSocket `join-thread` (`src/websocket/routes/thread.ts:233-238`) applique, lui, le bon contrôle. La voie REST le contourne.

Effet aggravant : le média LiveKit n'est chiffré de bout en bout que si une `ThreadKey` existe pour l'appelant. Un non-membre n'en a pas, donc `e2eeKey: null` — mais **pour un salon sans E2EE**, il écoute l'audio en clair. Et `POST /api/threads/:threadId/invites` applique exactement la même garde insuffisante, ce qui lui permet de fabriquer un lien public valable jusqu'à 30 jours donnant `canPublish: true` à des personnes extérieures à l'organisation.

**Correctif — `src/routes/LiveKit.ts`**, dans `POST /token`, après la résolution de `perm` :

```ts
        const perm = await getPermission(userId, { threadId });
        if (!perm)
        {
            return res.status(403).json({ error: "Vous n'êtes pas membre de ce salon." });
        }

        const thread = await prisma.thread.findUnique({ where: { id: threadId } });
        if (!thread) {
            return res.status(404).json({ error: "Salon introuvable." });
        }

        // L'appartenance à l'organisation ne suffit pas pour un salon privé :
        // getPermission ne regarde ni isPrivate ni membersId. Même contrôle que
        // le handler WebSocket join-thread, qui l'appliquait déjà (audit H2).
        if (thread.isPrivate && !thread.membersId.includes(userId)) {
            return res.status(403).json({ error: "Accès refusé à ce salon privé." });
        }

        const userProfile = await getUserProfile(userId);
        …
```

et supprimer plus bas le `findUnique` devenu redondant :

```ts
        // WRITE mirrors the text-channel permission model […]
        const canPublish = !!perm.permissions['WRITE']
            && !(thread.isReadOnly
                && thread.ownerId !== userId
                && !thread.writersId.includes(userId)
                && !perm.permissions['FOLDER_MANAGE']);
```

**Correctif — `src/routes/ThreadInvites.ts`**, dans `POST /:threadId/invites` :

```ts
        const thread = await prisma.thread.findUnique({ where: { id: threadId } });
        if (!thread || thread.type !== 'vocal') {
            return res.status(400).json({ error: 'Salon introuvable ou ce n\'est pas un salon vocal.' });
        }

        // Un lien d'invitation donne un accès publiant à des tiers hors
        // organisation, pendant 30 jours au maximum : il doit être réservé aux
        // membres effectifs du salon, et à ceux qui peuvent le gérer (audit H2).
        if (thread.isPrivate && !thread.membersId.includes(userId)) {
            return res.status(403).json({ error: 'Accès refusé à ce salon privé.' });
        }
        if (thread.ownerId !== userId && !perm.permissions['SHARE']) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de partager ce salon." });
        }
```

---

### 🟠 H3 — Index de recherche chiffré : aucun contrôle d'accès

**Fichier** : `src/routes/searchIndex.ts:53-72` et `96-146`

```ts
router.get('/thread/:threadId', async (req, res) => {
    const threadId = String(req.params.threadId);
    const userId = req.user?.sub;
    if (!userId) { res.status(401)…; return; }

    const indexes = await prisma.encryptedSearchIndex.findMany({ where: { threadId } });
    return res.json(indexes);          // ← aucune autorisation, aucun scope
});
```

La seule condition est « être authentifié ». Aucune vérification d'organisation, d'espace ni de salon. N'importe quel utilisateur de la plateforme énumère les index de n'importe quel salon, **toutes organisations confondues**. Le contraste avec la route sœur `/workspace/:workspaceId` (lignes 18-30), qui vérifie correctement `membersId: { has: userId }`, confirme l'oubli.

Le même `POST /` n'exige une appartenance que si `workspaceId` est fourni : passer uniquement `threadId` permet d'écrire des entrées dans l'index d'un salon arbitraire (empoisonnement de recherche).

**Correctif** — ajouter un helper puis l'appliquer aux deux routes :

```ts
/**
 * Accès à un salon : membre de l'organisation porteuse ET, si le salon est
 * privé, membre explicite du salon. Aligné sur le handler WebSocket
 * join-thread, seul endroit qui appliquait la règle complète (audit H3).
 */
async function canAccessThread(userId: string, threadId: string): Promise<boolean> {
  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    select: { isPrivate: true, membersId: true },
  });
  if (!thread) return false;

  const perm = await getPermission(userId, { threadId });
  if (!perm) return false;

  if (thread.isPrivate && !thread.membersId.includes(userId)) return false;

  return true;
}
```

```ts
// Récupérer les index d'un Thread
router.get('/thread/:threadId', async (req: Request, res: Response) => {
  try {
    const threadId = String(req.params.threadId);
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!(await canAccessThread(userId, threadId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { threadId },
    });

    return res.json(indexes);
  } catch (error) {
    console.error('[SearchIndex] Error fetching thread indexes:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});
```

Dans `POST /` (`searchIndex.ts:111-126`), ajouter la branche manquante :

```ts
    if (workspaceId) {
      const workspace = await prisma.workSpace.findFirst({
        where: { id: workspaceId, membersId: { has: userId } },
      });
      if (!workspace) {
        res.status(403).json({ error: 'Forbidden or Workspace not found' });
        return;
      }
    }

    // threadId n'était contrôlé nulle part : un index pouvait être écrit dans
    // le salon de n'importe quelle organisation (audit H3).
    if (threadId && !(await canAccessThread(userId, threadId))) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
```

Imports à ajouter en tête de fichier :

```ts
import getPermission from '@/utils/getPermission.js';
```

---

### 🟠 H4 — Historique des salons privés lisible en REST

**Fichier** : `src/routes/messages.ts:15-71` et `165-202`

`POST /api/messages` applique **correctement** la règle (lignes 101-106) :

```ts
      // A private thread requires explicit membership: org membership alone
      // is not enough to access it.
      if (thread.isPrivate && !thread.membersId.includes(senderId)) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
```

`GET /threads/:threadId` et `GET /message/:messageId`, sur le même routeur, ne l'appliquent pas. `getPermission(userId, { threadId })` ne consulte pas `isPrivate`, et la permission `READ` n'est jamais testée non plus (un rôle personnalisé avec `READ: DENY` lit malgré tout).

Le contenu est chiffré E2EE, mais l'exposition reste réelle : existence et volumétrie du salon, `senderId` de chaque message, horodatages, fil de réponses, réactions, pièces jointes associées — soit l'intégralité des métadonnées d'un salon supposé privé, plus le ciphertext pour une cryptanalyse ultérieure.

**Correctif** — dans `GET /threads/:threadId` :

```ts
    const thread = await prisma.thread.findUnique({
      where: { id: threadId },
      select: { isPrivate: true, membersId: true },
    });
    if (!thread) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }

    const perm = await getPermission(userId, { threadId });
    if (!perm) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // Mêmes règles que POST /api/messages et que le handler WebSocket
    // join-thread : l'appartenance à l'organisation ne donne accès ni à un
    // salon privé, ni au contenu si READ est refusé (audit H4).
    if (thread.isPrivate && !thread.membersId.includes(userId)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    if (!perm.permissions['READ']) {
      res.status(403).json({ error: 'Forbidden: read permission required' });
      return;
    }
```

et dans `GET /message/:messageId`, après la récupération du message :

```ts
    const thread = await prisma.thread.findUnique({
      where: { id: message.threadId },
      select: { isPrivate: true, membersId: true },
    });

    const perm = await getPermission(userId, { threadId: message.threadId });
    if (!perm || !perm.permissions['READ']) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    if (thread?.isPrivate && !thread.membersId.includes(userId)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
```

---

### 🟠 H5 — Fichiers et dossiers accessibles hors des espaces dont on est membre

**Fichiers** : `src/routes/spaces.ts:162, 211, 259, 353, 411, 625` · `src/cdn/cdnRoutes.ts:255-268`

`GET /api/spaces/:spaceId` (ligne 123) délimite correctement l'accès :

```ts
    const workspace = await prisma.workSpace.findFirst({
      where: { id: spaceId, membersId: { has: userId } },   // ← frontière réelle
      …
    });
```

Six routes sœurs du même fichier ne le font pas, et se contentent de `if (!perm)` :

| Route | Ligne | Conséquence |
|---|---|---|
| `GET /:spaceId/files` | 162 | Liste tous les fichiers et dossiers d'un espace tiers |
| `GET /:spaceId/folders` | 625 | Idem, racine |
| `GET /:spaceId/files/:fileId/messages` | 259 | Messages liés au fichier, salons privés inclus |
| `PATCH /:spaceId/files/move` | 353 | Déplace des fichiers d'un espace tiers |
| `PATCH /:spaceId/folders/move` | 411 | Idem pour les dossiers |
| `DELETE /:spaceId/files/:fileId` | 211 | Supprime (seul `CONTENT_DELETE` org-level est requis) |

`GET /cdn/download/:id` (`cdnRoutes.ts:255`) prolonge la chaîne : `getPermission(userId, { fileId, spaceId, orgId })` résout des droits org-level, donc un `MEMBER` (`READ: ALLOW` par défaut) télécharge le blob. Le contenu est déchiffrable s'il possède la `WorkspaceKey` — ce qui n'est pas le cas pour un espace dont il n'est pas membre — mais les **noms de fichiers, tailles, arborescence et dates** fuient intégralement, et les mutations (déplacement, suppression) aboutissent bel et bien.

**Correctif** — helper partagé, à placer en haut de `src/routes/spaces.ts` :

```ts
/**
 * Appartenance effective à un espace. getPermission() ne valide que
 * l'appartenance à l'ORGANISATION : WorkSpace.membersId est une frontière
 * distincte, appliquée par GET /:spaceId mais oubliée par ses routes sœurs
 * (audit H5). Le propriétaire de l'org garde un accès transverse.
 */
async function isSpaceMember(
  userId: string,
  spaceId: string,
  perm: { isOwner: boolean }
): Promise<boolean> {
  if (perm.isOwner) return true;
  const space = await prisma.workSpace.findFirst({
    where: { id: spaceId, membersId: { has: userId } },
    select: { id: true },
  });
  return !!space;
}
```

À appliquer sur les six routes, immédiatement après le `if (!perm)`. Exemple sur `GET /:spaceId/files` :

```ts
    const perm = await getPermission(userId, { spaceId });

    if (!perm)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    if (!(await isSpaceMember(userId, spaceId, perm))) {
      res.status(403).json({ error: 'Unauthorized: vous n\'êtes pas membre de cet espace' });
      return;
    }

    if (!perm.permissions['VIEW']) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }
```

Pour les deux routes de déplacement (`files/move`, `folders/move`), ajouter en plus la permission manquante — aucune n'est aujourd'hui exigée :

```ts
    if (!perm.permissions['FOLDER_MANAGE']) {
      res.status(403).json({ error: 'Unauthorized: permission FOLDER_MANAGE requise' });
      return;
    }
```

**Correctif — `src/cdn/cdnRoutes.ts`**, dans `GET /download/:id` et `GET /meta/:id`, remplacer le test de permission :

```ts
        const perm = await getPermission(userId, {
            fileId,
            spaceId: metadata.workspaceId || undefined,
            orgId: metadata.orgId || undefined
        });

        // READ au niveau org ne suffit pas : un fichier rangé dans un espace
        // n'est lisible que par les membres de cet espace (audit H5).
        let allowed = metadata.ownerId === userId;
        if (!allowed && perm?.permissions['READ']) {
            allowed = metadata.workspaceId
                ? perm.isOwner || !!(await prisma.workSpace.findFirst({
                    where: { id: metadata.workspaceId, membersId: { has: userId } },
                    select: { id: true },
                  }))
                : true;
        }

        if (!allowed) {
            res.status(403).json({ error: "Forbidden: You do not have access to this file" });
            return;
        }
```

---

### 🟠 H6 — La permission `UPLOAD` n'est jamais évaluée

**Fichier** : `src/cdn/cdnRoutes.ts:70-77`

```ts
router.post('/upload', upload.single('file'), async (req, res) => {
    const ownerId = req.user!.sub;
    const { orgId, workspaceId, … } = req.body;

    const perm = await getPermission(ownerId, { orgId, spaceId: workspaceId });
    if (!perm) {                                  // ← simple appartenance à l'org
        res.status(403).json({ error: "Unauthorized" });
        return;
    }
```

`UPLOAD` est déclarée au registre (`permissions.config.ts:39`), refusée par défaut au rôle `GUEST` (ligne 145), exposée dans l'UI de configuration des rôles… et n'est référencée qu'**une seule fois** dans tout `src/` : `cdnRoutes.ts:562`, sur `POST /disable-e2ee/:id`. La route d'upload principale l'ignore, tout comme `PUT /content/:id` et `PUT /content-e2ee/:id` (qui n'exigent que `WRITE`).

Un `GUEST` — profil prévu pour un intervenant externe en lecture seule — dépose donc des fichiers jusqu'au quota `maxStorage` de l'organisation (500 Mo par requête par défaut), et n'importe quel `DENY` explicite posé par un administrateur sur `UPLOAD` est sans effet.

**Correctif** :

```ts
    const perm = await getPermission(ownerId, { orgId, spaceId: workspaceId });
    if (!perm) {
        res.status(403).json({ error: "Unauthorized" });
        return;
    }

    // La permission UPLOAD existait au registre et dans l'UI des rôles mais
    // n'était évaluée nulle part sur cette route : un GUEST (UPLOAD: DENY)
    // pouvait déposer des fichiers jusqu'au quota de l'org (audit H6).
    if (!perm.permissions['UPLOAD']) {
        res.status(403).json({ error: "Forbidden: permission UPLOAD requise" });
        return;
    }
```

Appliquer la même exigence à `PUT /content/:id` (ligne 396) et `PUT /content-e2ee/:id` (ligne 476), pour les aligner sur `POST /disable-e2ee/:id` qui, lui, teste déjà `WRITE && UPLOAD` :

```ts
        if (metadata.ownerId !== userId && (!perm || !perm.permissions['WRITE'] || !perm.permissions['UPLOAD'])) {
            res.status(403).json({ error: "Interdit : Vous n'avez pas la permission d'éditer ce fichier" });
            return;
        }
```

---

### 🟡 M1 — Notifications et push arbitraires vers n'importe quel utilisateur

**Fichier** : `src/websocket/routes/notifications.ts:27-99`

```ts
socket.on('notification:send', async (payload: any, callback: any) => {
    const validated = SendNotificationSchema.parse(payload);
    if (!socket.data.userId) throw new Error('Unauthorized');

    const senderId = socket.data.userId;
    const { userId, type, title, body, data, metadata } = validated;

    const notification = await prisma.notification.create({ data: { userId, senderId, … } });
    io.to(userId).emit('notification:push', { … });
    sendPushNotification(userId, notification).catch(…);      // ← FCM / APNS
});
```

Le `userId` destinataire provient du payload sans aucune vérification de relation. Tout utilisateur authentifié pousse un titre et un corps arbitraires vers **n'importe quel compte de la plateforme**, jusque dans les notifications système du téléphone via FCM/APNS. C'est un vecteur de phishing crédible (« Synco : votre session a expiré, reconnectez-vous ici ») avec le branding légitime de l'application.

L'équivalent REST, `POST /api/notifications` (`src/routes/notifications.ts:183-189`), interdit explicitement ce cas :

```ts
    if (validated.userId !== senderId) {
      res.status(403).json({ error: 'Cannot send notification to other users' });
      return;
    }
```

Le handler WebSocket est simplement resté en arrière.

**Correctif** :

```ts
        const senderId = socket.data.userId;
        const { userId, type, title, body, data, metadata } = validated;

        // Même règle que POST /api/notifications : on ne notifie que soi-même
        // depuis un client. Les notifications inter-utilisateurs légitimes
        // passent par createAndSendNotification(), côté serveur, après un
        // contrôle métier (assignation de tâche, ajout à un espace, mention).
        // Sans ça, n'importe qui pousse un titre/corps arbitraire — jusque
        // dans les notifications système du téléphone via FCM/APNS (audit M1).
        if (userId !== senderId) {
          callback({ success: false, error: 'Cannot send notification to other users' });
          return;
        }
```

---

### 🟡 M2 — Overrides de permissions cross-organisation

**Fichier** : `src/routes/roles.ts:532, 559, 611, 637`

Les routes d'espace résolvent bien le lien espace ↔ org (via `getPermission(userId, { orgId, spaceId })`, que `resolvePermissionsFull` recoupe). Les routes **dossier** et **fichier**, elles, ne recoupent rien :

```ts
router.put('/:orgId/files/:fileId/permissions', async (req, res) => {
    const perm = await getPermission(userId, { orgId });    // ← fileId absent du target
    …
    await prisma.$transaction(async (tx) => {
      await tx.filePermission.deleteMany({ where: { fileId } });   // ← fileId arbitraire
      await tx.filePermission.createMany({ … });
    });
});
```

Un porteur de `ORG_ROLES` dans **son** organisation efface donc toutes les `FilePermission` / `FolderPermission` d'un fichier ou dossier appartenant à une **autre** organisation, et y écrit les siennes. La lecture (`GET`) fuit de la même façon les `roleId` et `userId` des overrides d'un tenant tiers.

La confidentialité du contenu tient bon — `resolvePermissionsFull` refuserait ensuite le téléchargement, faute d'`OrgMember` dans l'org cible — mais l'**intégrité** et la **disponibilité** du modèle de permissions d'un tenant voisin sont compromises : un `DENY` explicite posé par un administrateur tiers peut être supprimé à distance.

**Correctif** — sur les quatre routes, valider la ressource avant toute écriture. Pour les fichiers :

```ts
    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Seuls les administrateurs peuvent modifier les permissions' });
      return;
    }

    // Le fichier doit appartenir à l'organisation contre laquelle les droits
    // viennent d'être résolus — sinon l'autorisation porte sur une org et
    // l'effet sur une autre (audit M2).
    const file = await prisma.storedFile.findFirst({
      where: { id: fileId, orgId },
      select: { id: true },
    });
    if (!file) {
      res.status(404).json({ error: 'Fichier introuvable dans cette organisation' });
      return;
    }
```

Pour les dossiers, recouper aussi l'espace :

```ts
    const folder = await prisma.folder.findFirst({
      where: { id: folderId, orgId, workspaceId: spaceId },
      select: { id: true },
    });
    if (!folder) {
      res.status(404).json({ error: 'Dossier introuvable dans cet espace' });
      return;
    }
```

---

### 🟡 M3 — `testWebhook` publie un message sans permission `ORG_WEBHOOKS`

**Fichier** : `src/controllers/webhooks.ts:665-716` (et `583-655` pour les statistiques)

```ts
    const isCreator = webhook.creatorId === userId;
    if (!isCreator) {
      const workspaceMember = await prisma.orgMember.findFirst({
        where: { userId, organizationId: webhook.workspace.orgId }
      });
      if (!workspaceMember) { … 403 … }        // ← simple appartenance à l'org
    }
    …
    await receiveWebhook(req, res);            // ← crée un vrai Message + broadcast WS
```

`createWebhook`, `listWebhooks` et `getWebhook` exigent tous `perm.permissions['ORG_WEBHOOKS']`. `testWebhook` et `getWebhookStats` se contentent de l'appartenance à l'organisation. Or `testWebhook` ne simule rien : il appelle `receiveWebhook`, qui crée un `Message` persistant dans le salon cible et le diffuse aux clients connectés. Tout membre peut donc publier, sous l'identité du bot (`webhookName`, `webhookAvatar` arbitraires via le payload), dans le salon par défaut de n'importe quel webhook de l'org — y compris un salon privé dont il n'est pas membre, puisque `receiveWebhook` ne valide que l'appartenance du salon au workspace du webhook.

**Correctif** — aligner les deux contrôleurs sur le reste du fichier :

```ts
    const isCreator = webhook.creatorId === userId;
    if (!isCreator) {
      // Tester un webhook publie un vrai message dans son salon cible : la
      // simple appartenance à l'organisation ne suffit pas, il faut la même
      // permission que pour le créer ou le lire (audit M3).
      const perm = await getPermission(userId, { spaceId: webhook.workspaceId });
      if (!perm || !perm.permissions['ORG_WEBHOOKS']) {
        res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Permission ORG_WEBHOOKS requise'
        });
        return;
      }
    }
```

---

### 🟡 M4 — Attributs Keycloak arbitraires en écriture

**Fichiers** : `src/routes/users.ts:296-322` · `src/lib/keycloak.ts:17-35`

```ts
// users.ts
const attributeSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]));
const parsedAttributes = attributeSchema.safeParse(attributs);
…
await updateUserSettings(userId, parsedAttributes.data);
```

```ts
// keycloak.ts
await client.users.update({ id: userId }, {
    ...user,
    attributes: { ...user.attributes, ...attributes }   // ← clés non contraintes
});
```

Le schéma contraint le *type* des valeurs, jamais l'ensemble des *clés*. L'appelant écrit donc n'importe quel attribut sur son propre compte Keycloak, via le client admin de l'API. Le risque est conditionnel mais direct : si le realm déclare un *protocol mapper* « User Attribute → claim » (motif très courant pour porter un `department`, un `tenant`, un `tier`), ou si une politique d'autorisation Keycloak s'appuie sur un attribut, l'utilisateur se réattribue lui-même la valeur. Le commentaire de `/me/settings` (`users.ts:283-286`) note d'ailleurs que le *User Profile* du realm « supprime silencieusement » les attributs non déclarés — protection réelle mais qui dépend entièrement d'une configuration Keycloak externe au code.

Secondairement, le `...user` réétalé dans `users.update()` renvoie à Keycloak la représentation complète lue juste avant, ce qui peut réécrire des champs gérés ailleurs.

**Correctif** — liste blanche explicite côté API, sans dépendre de la configuration du realm :

```ts
// src/routes/users.ts

// Seuls ces attributs Keycloak sont pilotables par l'utilisateur lui-même.
// Tout le reste (rôles, claims, attributs consommés par une politique
// d'autorisation du realm) doit rester hors de portée d'une requête
// utilisateur — sans cette borne, /me/update-attr est un chemin d'escalade
// dès qu'un protocol mapper expose un attribut dans le token (audit M4).
const ALLOWED_KC_ATTRIBUTES = new Set(['locale', 'phoneNumber', 'timezone']);

const attributeSchema = z
  .record(z.string(), z.union([z.string().max(256), z.array(z.string().max(256)).max(10)]))
  .refine(
    obj => Object.keys(obj).every(k => ALLOWED_KC_ATTRIBUTES.has(k)),
    { message: 'Attribut non autorisé' }
  );
```

et dans `src/lib/keycloak.ts` :

```ts
async function updateUserSettings(userId: string, attributes: Record<string, string | string[]>)
{
    const client = await getAdminClient();
    const user = await client.users.findOne({ id: userId });

    if (!user) throw new Error("Utilisateur non trouvé");

    // Ne fusionner QUE les attributs : réétaler `...user` renvoyait à Keycloak
    // la représentation complète relue juste avant, au risque d'écraser des
    // champs gérés ailleurs (audit M4).
    await client.users.update(
        { id: userId },
        {
            attributes: {
                ...user.attributes,
                ...attributes
            }
        }
    );
}
```

---

### 🟡 M5 — Rate limiting webhook contournable (clé contrôlée par l'attaquant)

**Fichier** : `src/middleware/webhookRateLimiter.ts:26-32` et `148-155`

```ts
export const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: DEFAULT_RATE_LIMIT_PER_MINUTE,
  keyGenerator: (req) => {
    return req.params.webhookId || getClientIp(req) || 'unknown';   // ← contrôlé par l'attaquant
  },
  …
});
```

`req.params.webhookId` est un segment d'URL librement choisi. Chaque identifiant inventé ouvre donc son propre compteur de 100 requêtes/minute. `unknownWebhookLimiter` (`webhookReception.ts:14`), introduit précisément pour empêcher la croissance non bornée de `WebhookAuditLog` sur des identifiants inexistants, partage le même `keyGenerator` et souffre du même contournement — il ne remplit pas son office.

Seul `webhookIPLimiter` (1 000 req/min par IP) subsiste réellement, et il est désactivé dès qu'un webhook est authentifié (`skip: req.webhookAuthenticated === true`). Chaque requête échouée écrit une ligne dans `WebhookAuditLog` (`webhookAuth.ts:47,65,167`) : 1 000 lignes/min/IP, sans purge synchrone.

**Correctif** — clé composite pour l'accumulateur « webhook inconnu », qui retombe sur l'IP dès que l'identifiant n'est pas encore authentifié :

```ts
export function createCustomWebhookLimiter(maxRequests: number, windowMs: number = 60 * 1000) {
  return rateLimit({
    windowMs,
    max: maxRequests,
    // Clé composite IP + webhookId : `webhookId` seul est un segment d'URL
    // librement choisi par l'appelant, donc chaque identifiant inventé
    // ouvrait son propre compteur et annulait la limite (audit M5).
    keyGenerator: (req) => `${getClientIp(req) || 'unknown'}:${req.params.webhookId || '-'}`,
    handler: (_req: Request, res: Response) => { … },
    standardHeaders: true,
    legacyHeaders: false,
  });
}
```

Dans `webhookReception.ts`, ajouter en complément un plafond par IP sur les seules requêtes non authentifiées :

```ts
// Plafond absolu par IP sur les webhooks inconnus/invalides, indépendant du
// webhookId fourni : c'est lui qui borne réellement la croissance de
// WebhookAuditLog (audit M5).
const unknownWebhookIpLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 100,
  keyGenerator: (req) => getClientIp(req) || 'unknown',
  skip: (req) => (req as any).webhookAuthenticated === true,
  standardHeaders: true,
  legacyHeaders: false,
});
```

Par ailleurs, `webhookLimiter` (quota légitime **par** webhook) peut conserver `webhookId` comme clé : pour un webhook réel l'identifiant est fixe, et le plafond par IP ci-dessus couvre le reste.

---

### 🟡 M6 — Configuration de déploiement

**Fichiers** : `.env` · `src/index.ts:63-77` · `src/middleware/authMiddleware.ts:86-90` · `src/websocket/ws.ts:91-92`

Le `.env` présent dans le dépôt de travail pointe vers `localhost` (environnement de développement), mais trois variables dont le code dépend pour sa posture de sécurité y sont **absentes ou dangereuses**. À vérifier impérativement sur le `.env` de production :

| Variable | État constaté | Conséquence si identique en production |
|---|---|---|
| `NODE_ENV` | `development` | `handleErrors` renvoie `err.message` brut au client (`auth.ts:30-31`) **et** `ssrfGuard` autorise `http://` pour les endpoints IA personnalisés (`ssrfGuard.ts:70-73`), ce qui rouvre partiellement la surface SSRF. |
| `KEYCLOAK_CLIENT_ID` | absente | La vérification du claim `aud` est **désactivée** (`authMiddleware.ts:90`, `ws.ts:92`) : tout token signé par le realm est accepté, quel que soit le client pour lequel il a été émis. Un token obtenu via un autre client du realm (y compris un client public tiers) authentifie sur synco_api. |
| `TRUST_PROXY_HOPS` | absente | `req.ip` renvoie l'IP du reverse proxy. Les quotas `apiLimiter` (300/15 min) et `cdnLimiter` (30/15 min) deviennent **globaux à toute la plateforme** : un seul client abusif prive tous les autres du service. |
| `ALLOWED_ORIGINS` | absente | Repli sur `FRONTEND_URL` (`index.ts:120-121`). Acceptable, à confirmer explicite en production. |
| `SUPER_ADMIN_ID` | absente | Repli sur l'UUID codé en dur `eeb15bd4-…` (`admin.ts:7`, `users.ts:15`). Pas un contournement, mais une valeur d'infrastructure qui ne devrait pas vivre dans le code. |

**Correctif — `.env` de production** :

```bash
NODE_ENV=production
KEYCLOAK_CLIENT_ID="<client-id exact attendu dans le claim aud>"
TRUST_PROXY_HOPS=1          # nombre exact de proxys de confiance, jamais `true`
ALLOWED_ORIGINS="https://app.synco.fr"
SUPER_ADMIN_ID="<uuid>"
```

> ⚠️ Activer `KEYCLOAK_CLIENT_ID` **après** avoir confirmé que le realm émet bien cette valeur dans `aud` (via un *audience mapper*) : une valeur erronée verrouille immédiatement tous les utilisateurs. Le commentaire de `keycloak.ts:51-56` documente déjà ce risque.

**Correctif — `src/index.ts`**, refuser le démarrage plutôt que d'avertir :

```ts
if (process.env.NODE_ENV === 'development') {
  console.warn('[API] NODE_ENV=development — les erreurs internes détaillées sont exposées. Ne jamais utiliser en dehors du développement local.');
}

// Derrière un reverse proxy, l'absence de trust proxy fait de req.ip l'IP du
// proxy : les quotas par IP deviennent un quota global partagé par toute la
// plateforme (cf. audit M6). En production on refuse de démarrer sans.
if (process.env.NODE_ENV === 'production' && !process.env.TRUST_PROXY_HOPS) {
  throw new Error('TRUST_PROXY_HOPS must be set in production — see .env.example');
}
```

---

### 🟡 M7 — Absence de quotas sur les flux coûteux ou sensibles

**Fichiers** : `src/routes/users.ts:690-760` · `src/routes/aiProxy.ts:11-126`

Deux flux ne sont couverts que par l'`apiLimiter` global (300 requêtes / 15 min / IP), qui est un quota de confort, pas un contrôle de sécurité :

- **`POST /api/users/me/password`** délègue la vérification du mot de passe courant à Keycloak via un grant ROPC (`verifyUserPassword`). 300 tentatives par fenêtre de 15 minutes, par IP, sans verrouillage applicatif. La détection de bruteforce de Keycloak s'applique côté realm, mais rien ne le garantit dans le code de l'API. À rapprocher du soin apporté à `/me/pin/unlock`, qui dispose lui d'un backoff exponentiel complet.
- **`POST /api/orgs/:orgId/ai/proxy`** relaie vers le fournisseur IA avec la **clé API de l'organisation**. Chaque requête est facturée au tenant. Aucun quota par organisation ni par utilisateur : un membre malveillant, ou un compte compromis, épuise le budget IA de l'organisation.

**Correctif — `src/index.ts`**, limiteurs dédiés montés avant les routeurs concernés :

```ts
// Bruteforce du mot de passe courant : la route délègue la vérification à
// Keycloak (grant ROPC), le quota /api global (300/15min) n'est pas une
// protection (cf. audit M7).
const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Trop de tentatives de changement de mot de passe.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/users/me/password', passwordLimiter);

// Le proxy IA consomme la clé API — et donc le budget — de l'organisation :
// quota par utilisateur authentifié plutôt que par IP.
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user?.sub || req.ip || 'unknown',
  message: { error: 'Trop de requêtes IA, réessayez dans un instant.' },
  standardHeaders: true,
  legacyHeaders: false,
});
```

Le limiteur IA doit être monté **après** `authMiddleware` pour disposer de `req.user` :

```ts
app.use('/api/orgs', authMiddleware, aiLimiter, aiProxyRouter);
```

---

### 🟡 M8 — Fuite de messages d'erreur internes

**Fichier** : `src/controllers/webhooks.ts` — 8 occurrences (`createWebhook`, `listWebhooks`, `getWebhook`, `updateWebhook`, `deleteWebhook`, `regenerateWebhookToken`, `getWebhookStats`, `testWebhook`)

```ts
  } catch (error: any) {
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: error.message              // ← renvoyé tel quel
    });
  }
```

Ces contrôleurs répondent directement au lieu de déléguer à `handleErrors`, et court-circuitent donc l'assainissement conditionné à `NODE_ENV` (`middleware/auth.ts:30-31`). Les messages Prisma exposent des noms de modèles, de colonnes et des contraintes d'unicité ; les erreurs Node peuvent inclure des chemins du système de fichiers.

Le même motif existe, plus discrètement, sur `src/cdn/cdnRoutes.ts` (`error.message` dans `/meta/:id`, `/content/:id`, `/delete`).

**Correctif** — remplacer chaque bloc par :

```ts
  } catch (error: any) {
    console.error('[WebhookController] createWebhook error:', error);
    res.status(500).json({
      success: false,
      error: 'Internal Server Error',
      message: 'An unexpected error occurred'
    });
  }
```

---

### 🟡 M9 — Signature HMAC webhook rendue optionnelle par l'appelant

**Fichier** : `src/middleware/webhookAuth.ts:74-114`

```ts
    const signatureHeader = req.get('X-Synco-Signature');
    const timestampHeader = req.get('X-Synco-Timestamp');

    if (signatureHeader && timestampHeader) {        // ← condition contrôlée par le client
      … vérification HMAC + anti-rejeu …
    }
```

Le `secret` HMAC est généré pour chaque webhook (`generateSecret()`), mais sa vérification est déclenchée par la seule présence des en-têtes. Un attaquant ayant obtenu le token d'URL — qui transite en clair dans l'URL, est journalisé par les proxys et apparaît dans `WebhookAuditLog.metadata` (voir B5) — les omet simplement et contourne intégralement la signature **et** la protection anti-rejeu.

**Correctif** — rendre la signature obligatoire au niveau du webhook, par un drapeau explicite. Ajouter au schéma Prisma :

```prisma
model Webhook {
  // …
  requireSignature Boolean @default(false)
}
```

puis dans `webhookAuth.ts`, après la vérification du token :

```ts
    const signatureHeader = req.get('X-Synco-Signature');
    const timestampHeader = req.get('X-Synco-Timestamp');

    // Sans ce contrôle, la signature n'est vérifiée que si l'appelant veut
    // bien l'envoyer : quiconque possède le token d'URL (qui transite en
    // clair et finit dans les journaux de proxy) l'omet simplement et
    // contourne HMAC et anti-rejeu (audit M9).
    if (webhook.requireSignature && !(signatureHeader && timestampHeader)) {
      await logWebhookRequest(req, webhook, 'failed', 'Signature required');
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'X-Synco-Signature and X-Synco-Timestamp headers are required for this webhook'
      });
    }

    if (signatureHeader && timestampHeader) {
      …
```

Exposer `requireSignature` dans `createWebhookSchema` / `updateWebhookSchema` (`middleware/webhookValidation.ts`) et le mettre à `true` par défaut pour les nouveaux webhooks une fois les intégrations existantes migrées.

---

## 4. Vulnérabilités basses — correctifs condensés

| ID | Correctif |
|----|-----------|
| **B1** | `src/routes/spaces.ts:463` — valider `parentId` avant `prisma.folder.create` : `if (parentId) { const p = await prisma.folder.findFirst({ where: { id: parentId, workspaceId: spaceId }, select: { id: true } }); if (!p) { res.status(400).json({ error: 'Dossier parent invalide pour cet espace' }); return; } }`. Sans ça, un dossier se rattache à un parent d'un autre espace et `resolveFolderOverrides` remonte la chaîne au travers de la frontière. |
| **B2** | `src/routes/threads.ts:339-350` — retirer `isPrivate` des champs modifiables via `FOLDER_MANAGE` (réserver le basculement au propriétaire du salon ou à `OWNER`), et valider `categoryId` : `prisma.category.findFirst({ where: { id: categoryId, OR: [{ workspaceId: thread.workspaceId }, { organizationId: thread.organizationId }] } })`. |
| **B3** | `src/routes/tasks.ts:331,358` — exiger `existingList.creatorId === userId \|\| perm.isOwner \|\| perm.permissions['TASK_UPDATE_ALL']` (resp. `TASK_DELETE_ALL`) plutôt que la seule appartenance. |
| **B4** | `src/peer-server/peer.ts:10` — passer `allow_discovery: false` et brancher un `PeerServer({ … })` derrière une vérification de token (option `generateClientId` + middleware Express), ou confiner le port `PEER_PORT` au réseau interne. |
| **B5** | `src/controllers/webhooks.ts:530-550` — supprimer `oldToken` / `newToken` de `metadata` et `oldValues` / `newValues` de l'entrée d'audit `regenerate_token` ; conserver uniquement l'horodatage et l'auteur. |
| **B6** | `src/middleware/validation.ts:7` — remplacer par `req.body = await schema.parseAsync(req.body);` afin que la sortie Zod (champs inconnus supprimés) devienne le corps effectif, puis ajouter `.strict()` aux schémas de `src/validators/index.ts`. |
| **B7** | `src/routes/reactions.ts:30,246` — valider avec `z.string().min(1).max(16)` (ou une liste blanche d'emoji) avant persistance. |
| **B8** | `src/routes/users.ts:526` — retirer `email` de `updateUserSchema` et de la mise à jour : `getUserProfile()` réécrit de toute façon la colonne depuis Keycloak à chaque appel, la rendant à la fois inutile et trompeuse. |
| **B9** | `src/services/ai/toolRegistry.ts:98` — `execute: async ({ orgId, userId, args }) => getTask(userId, orgId, args.taskId)` (la signature attend trois arguments). |

---

## 5. Plan de remédiation suggéré

**Immédiat (24 h)** — C1, C2. Deux modifications localisées (listes blanches Prisma + scoping du `roleId`), sans impact fonctionnel côté `synco_app` hors vérification des handlers `member:new`.

**Court terme (1 semaine)** — H1, H2, H3, H4, H5, H6. H1 est la plus structurante : elle invalide le modèle de délégation de rôles. H2/H4/H5 relèvent d'un même geste, décrit ci-dessous.

**Moyen terme (1 mois)** — M1 à M9, puis le lot B.

**Correctif structurel recommandé.** Six des huit failles Critique/Élevée découlent d'une seule ambiguïté : `getPermission()` répond « est membre de l'organisation » alors que ses appelants lisent « est autorisé sur cette ressource ». Plutôt que de corriger route par route, introduire deux helpers d'accès explicites et faire de leur usage la règle pour toute route portant un `spaceId` ou un `threadId` :

```ts
// src/utils/access.ts
import { prisma } from '@/lib/prisma.js';
import getPermission, { type PermissionResult } from '@/utils/getPermission.js';

export type AccessResult =
  | { ok: true; perm: PermissionResult }
  | { ok: false; status: number; error: string };

/**
 * Accès à un espace : membre de l'organisation ET membre de l'espace.
 * WorkSpace.membersId est une frontière applicative que getPermission()
 * ne consulte jamais (cf. audit H5).
 */
export async function requireSpaceAccess(userId: string, spaceId: string): Promise<AccessResult> {
  const perm = await getPermission(userId, { spaceId });
  if (!perm) return { ok: false, status: 403, error: 'Unauthorized' };
  if (perm.isOwner) return { ok: true, perm };

  const space = await prisma.workSpace.findFirst({
    where: { id: spaceId, membersId: { has: userId } },
    select: { id: true },
  });
  if (!space) return { ok: false, status: 403, error: "Vous n'êtes pas membre de cet espace" };

  return { ok: true, perm };
}

/**
 * Accès à un salon : membre de l'organisation ET, si le salon est privé,
 * membre explicite du salon (cf. audits H2/H3/H4).
 */
export async function requireThreadAccess(userId: string, threadId: string): Promise<AccessResult> {
  const perm = await getPermission(userId, { threadId });
  if (!perm) return { ok: false, status: 403, error: 'Unauthorized' };

  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    select: { isPrivate: true, membersId: true },
  });
  if (!thread) return { ok: false, status: 404, error: 'Thread not found' };

  if (thread.isPrivate && !thread.membersId.includes(userId) && !perm.isOwner) {
    return { ok: false, status: 403, error: 'Accès refusé à ce salon privé' };
  }

  return { ok: true, perm };
}
```

Une revue systématique des **118 appels** à `getPermission()` dans `src/`, en remplaçant chacun par le helper correspondant au type de ressource, ferme durablement la classe entière — et empêche la régression au prochain ajout de route.

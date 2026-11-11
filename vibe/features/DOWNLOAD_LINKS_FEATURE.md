# Liens de téléchargement — conception

Statut : **implémenté** (§12). Branche `feature/download-links`
(synco_api, synco_app). synco_cdn : aucune modification de code prévue,
seulement de la configuration (§7).

Objectif : un membre d'une organisation crée et gère des liens de
téléchargement vers un fichier ou un dossier du gestionnaire de fichiers.
Les liens sont ouverts sur **`share.synco.one`**, page **anonyme** qui ne
fait que télécharger. Le serveur ne voit jamais le clair, comme pour le
reste des fichiers.

Décisions prises :

- page publique sur `share.synco.one` ;
- la page publique est anonyme : ni organisation, ni créateur, ni nom de
  fichier côté serveur — seulement les fichiers, déchiffrés localement ;
- seul le **propriétaire** du fichier ou du dossier, ou un membre dont le
  **rang est strictement au-dessus** du sien, peut le partager (pas de
  permission dédiée) ;
- trois types de lien (§2) : **public**, **privé par mot de passe**,
  **privé réservé à des utilisateurs Synco** choisis par e-mail ;
- sécurité maximale à chaque étape.

---

## 1. Rappel de l'existant

- Fichier = blob chiffré par morceaux (`chunkedCryptoCore.ts`, AES-GCM, 4 Mio)
  sous une **DEK** propre au fichier.
- La DEK est emballée par une **KEK de conteneur** (clé d'espace
  `WorkspaceKey`, clé de salon, clé de DM) : `StoredFile.encryptedFileKey`,
  format v3 = `v3:<fileUid>:<DEK emballée>:<manifeste scellé par la DEK>`.
  Le manifeste (nom, type, taille) est authentifié par la DEK.
- Téléchargement : `GET /api/cdn/meta/:id` vérifie `canAccessStoredFile`,
  puis signe un **ticket Ed25519** `down` de 15 min (`fid`, `sub`, `size`,
  `mtime`). Le CDN vérifie le ticket seul et sert le blob chiffré. Pas de
  cookies (ticket dans `Authorization`), CORS en liste blanche.
- Révocation CDN par `sub` (tickets émis avant `until`) déjà disponible
  (`POST /internal/v1/revocations`).
- Chaque utilisateur a une paire RSA-OAEP (`User.publicKey`, clé privée
  déverrouillée par PIN) : c'est ainsi que les clés d'espace et de salon
  sont distribuées (`encryptSpaceKeyForMember`).
- `Organization.name` / `logo` : chiffrés au repos par le serveur (pas
  E2EE), donc affichables sur la page publique.
- `User.email` : chiffré au repos, non déterministe, donc impossible de
  chercher dessus en base. Keycloak : `username == email`.

## 2. Les trois types de lien

| Type | URL | Ce qu'il faut pour ouvrir | Contrôle serveur |
|------|-----|---------------------------|------------------|
| **Public** | `share.synco.one/l/<id>#<S>` | L'URL complète | Preuve de connaissance de `S` |
| **Privé, mot de passe** | `share.synco.one/l/<id>#<S>` | L'URL complète **et** le mot de passe | Preuve de `S` + mot de passe, essais limités |
| **Privé, utilisateurs** | `share.synco.one/l/<id>` (aucun secret) | Être connecté avec un des comptes Synco choisis | Compte authentifié ∈ destinataires |

Dans les trois cas, un fichier n'est déchiffrable qu'avec la clé du lien
`KEK_lien`, que le serveur ne connaît pas.

Le lien « utilisateurs » est le plus sûr : une URL transférée, publiée ou
interceptée ne donne rien, et l'accès est lié à un compte (révocable,
traçable, banni avec le compte).

## 3. Cryptographie

### 3.1 Secret du lien et dérivation

Le navigateur du créateur tire `S` (32 octets aléatoires). `linkId` :
16 octets aléatoires en base64url (pas un cuid).

```
P    = mot de passe ? PBKDF2-SHA256(mot de passe, salt, 600 000) : vide
IKM  = S ‖ P
KEK_lien  = HKDF-SHA256(IKM, info = "synco-link-kek-v1|"  + linkId)
AUTH_lien = HKDF-SHA256(IKM, info = "synco-link-auth-v1|" + linkId)
```

- `KEK_lien` emballe les DEK. Ne quitte jamais le navigateur.
- `AUTH_lien` (liens public et mot de passe) prouve au serveur qu'on a le
  lien complet et le mot de passe. Le serveur ne stocke que
  `SHA-256(AUTH_lien)` et compare en temps constant.
- PBKDF2 plutôt qu'Argon2 : natif dans WebCrypto, aucune nouvelle dépendance.
  Les paramètres sont stockés avec le lien : on pourra les augmenter (lire
  les anciens paramètres, écrire les nouveaux).
- Le mot de passe protège aussi contre le serveur : sans lui, on ne
  dérive pas `KEK_lien`, même avec la base et l'URL.

### 3.2 Où vit `S` selon le type

- **Public / mot de passe** : dans le fragment `#`. Les navigateurs ne
  l'envoient jamais au serveur (ni requête, ni `Referer`).
- **Utilisateurs** : jamais dans l'URL. `S` est chiffré pour la clé publique
  RSA-OAEP de chaque destinataire, avec le label OAEP
  `"synco-link-recipient-v1|" + linkId + "|" + userId`. Le label lie le
  chiffré au lien et au destinataire : le serveur ne peut pas le recopier sur
  un autre lien ou pour un autre utilisateur. Stocké dans
  `ShareLinkRecipient.wrappedSecret`.

### 3.3 Ré-emballage des DEK

À la création, le client du créateur (qui détient la KEK du conteneur) :

1. ouvre la DEK de chaque fichier (`openChunkedFileKey`, contrôle du
   manifeste compris) ;
2. la ré-emballe sous `KEK_lien` :
   `l1:` + b64(iv ‖ AES-GCM(KEK_lien, DEK ; aad = "synco-link-dek-v1|" + linkId + "|" + fileUid))`.
   La DEK est liée au lien **et** au fichier : impossible de la transplanter
   sur un autre élément ou un autre lien ;
3. scelle sous `KEK_lien` les métadonnées de l'élément
   (`{ name, mime, size, path }`, `path` = chemin relatif dans le dossier).

Le destinataire vérifie en plus, pour un fichier v3, que le manifeste
(scellé par la DEK) correspond aux métadonnées du lien : le serveur ne peut
pas substituer un fichier à un autre (garantie de `FileSubstitutedError`).

Le blob n'est **pas** rechiffré : même DEK, même fichier sur disque, rien
de dupliqué, aucun coût de quota.

### 3.4 Garder le lien maintenable par l'organisation

`S ‖ P` est aussi stocké **emballé par la KEK du conteneur** (clé d'espace,
version courante) dans `ShareLink.wrappedSecret`. Sert à :

- réafficher et recopier un lien public ou mot de passe ;
- ajouter un destinataire à un lien « utilisateurs » (emballer `S` pour sa
  clé publique) ;
- ré-emballer une DEK après remplacement du contenu, ou un fichier ajouté à
  un dossier partagé (§5).

On stocke `P` (dérivé), jamais le mot de passe. Ce n'est pas une perte de
confidentialité : quiconque a la clé d'espace lit déjà les fichiers. Le
serveur, lui, ne l'a toujours pas. L'API ne renvoie `wrappedSecret` qu'aux
personnes autorisées à gérer le lien (§4.2).

### 3.5 Limites cryptographiques assumées

- Clé publique d'un destinataire servie par le serveur : même modèle de
  confiance que la distribution des clés d'espace aujourd'hui (FC4). On
  affiche l'empreinte de la clé dans la fenêtre de partage pour qui veut
  vérifier.
- E2EE dans le navigateur = confiance dans le JavaScript servi par Synco.
  Atténué par une origine séparée, minimale, à CSP stricte (§8).

## 4. Propriété et autorisations

### 4.1 Créer un lien

Autorisé si **toutes** les conditions suivantes sont vraies :

1. l'organisation a le module Fichiers et n'est pas bannie ;
2. l'élément est un fichier ou un dossier **du gestionnaire de fichiers**
   (espace ou dossier d'organisation). Exclus : pièces jointes de DM, de
   salon, de tâche, de SAV. Elles ont leurs propres frontières (audit QI5) et
   ne doivent pas sortir de leur conversation par un lien ;
3. le créateur est le propriétaire de l'élément ou le dépasse dans la
   hiérarchie (`getMemberRank`), est membre de l'espace (ou propriétaire de
   l'org) et a `READ` (`canAccessStoredFile` / `canAccessFolder`). Être
   membre de l'espace est exigé en plus : le propriétaire d'un fichier garde
   l'accès à son fichier même sorti de l'espace, mais ne peut plus le
   publier ;
4. pour un dossier : seuls les fichiers que le créateur peut lire entrent
   dans le lien (overrides `FilePermission` / `FolderPermission` compris) ;
   l'API revérifie la liste envoyée par le client ;
5. lien « utilisateurs » : chaque destinataire a un compte Synco actif et
   une clé publique (PIN déjà configuré). Sinon, refus explicite pour ce
   destinataire.

Le propriétaire du fichier n'a pas de passe-droit sur le réglage de l'org.

### 4.2 Gérer un lien

- **Créateur** : voir, recopier, modifier (expiration, limite, mot de
  passe = nouveau lien, destinataires), révoquer.
- **Membres au-dessus du créateur** (même règle de rang) : liste et
  révocation, Paramètres → Liens de partage (onglet ouvert par `ORG_STORAGE`).
  L'URL complète n'est visible qu'avec la clé d'espace (le secret est E2EE).
- Changer le mot de passe = régénérer `S` et ré-emballer : l'ancienne URL
  meurt. Pas de « changement » qui laisserait l'ancien secret valable.

### 4.3 Le lien agit avec les droits de son créateur, plafonnés

À **chaque** accès (ouverture, ticket, renouvellement), l'API revérifie :

- lien ni révoqué, ni expiré, limite de téléchargements non atteinte ;
- type de lien toujours autorisé par l'org ;
- créateur toujours membre de l'org, toujours `READ` + `SHARE_LINK` sur
  l'élément et sur chaque fichier servi ;
- fichier toujours dans le dossier partagé (déplacé → plus servi,
  supprimé → cascade) ;
- lien « utilisateurs » : l'utilisateur connecté est destinataire, et son
  compte n'est ni banni ni supprimé.

Un membre exclu, une permission retirée, un type de lien interdit
désactivent les liens concernés sans tâche de nettoyage. Le lien ne donne
jamais plus que ce que son créateur a **aujourd'hui**.

## 5. Modèle de données (Prisma, `db push`)

```prisma
enum ShareLinkMode { PUBLIC PASSWORD USERS }

model ShareLink {
  id            String        @id         // 16 octets aléatoires, base64url
  mode          ShareLinkMode
  orgId         String
  createdById   String
  fileId        String?                    // exactement un des deux
  folderId      String?
  workspaceId   String?                    // conteneur dont la clé emballe wrappedSecret
  keyVersion    Int
  wrappedSecret String        @db.Text     // S ‖ P sous la KEK du conteneur (E2EE)
  authHash      String?                    // SHA-256(AUTH_lien) ; null pour USERS
  kdf           Json?                      // { alg: "pbkdf2-sha256", salt, iter } pour PASSWORD
  expiresAt     DateTime                   // obligatoire
  maxDownloads  Int?
  downloadCount Int           @default(0)
  revokedAt     DateTime?
  lastAccessAt  DateTime?
  createdAt     DateTime      @default(now())
  items         ShareLinkItem[]
  recipients    ShareLinkRecipient[]
  @@index([orgId]) @@index([createdById]) @@index([fileId]) @@index([folderId])
}

model ShareLinkItem {
  id         String     @id @default(uuid())
  linkId     String
  link       ShareLink  @relation(fields: [linkId], references: [id], onDelete: Cascade)
  fileId     String
  file       StoredFile @relation(fields: [fileId], references: [id], onDelete: Cascade)
  wrappedDek String     @db.Text          // "l1:..." sous KEK_lien
  sealedMeta String     @db.Text          // { name, mime, size, path } sous KEK_lien
  stale      Boolean    @default(false)   // DEK remplacée, à ré-emballer
  @@unique([linkId, fileId])
}

model ShareLinkRecipient {
  id            String    @id @default(uuid())
  linkId        String
  link          ShareLink @relation(fields: [linkId], references: [id], onDelete: Cascade)
  userId        String
  user          User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  wrappedSecret String    @db.Text        // S sous la clé publique RSA du destinataire
  keyFingerprint String                   // empreinte de la clé utilisée
  createdAt     DateTime  @default(now())
  @@unique([linkId, userId])
  @@index([userId])
}

model ShareLinkEvent {                    // journal d'accès, pour le créateur et l'admin
  id        String   @id @default(uuid())
  linkId    String                         // pas de cascade : le journal survit à la révocation
  type      String                         // OPEN | DOWNLOAD | AUTH_FAILED | REVOKED…
  itemId    String?
  userId    String?                        // lien USERS
  ipHash    String?                        // HMAC(secret serveur, IP), purgé après 30 j (RGPD)
  createdAt DateTime @default(now())
  @@index([linkId, createdAt])
}
```

### 5.1 Remplacement du contenu d'un fichier

Une modification écrit un nouveau blob et une nouvelle `encryptedFileKey`.
Si la DEK change, l'ancien `wrappedDek` ne déchiffre plus : l'API marque
l'élément `stale` et ne le sert plus. Le client qui fait la modification (il
a la clé d'espace, donc `wrappedSecret` → `S ‖ P`) ré-emballe la nouvelle DEK
pour les liens actifs dans la même opération.

### 5.2 Lien de fichier = toujours la version courante

Pas d'instantané figé (il faudrait garder l'ancien blob hors quota).

### 5.3 Dossier

Instantané des fichiers à la création, récursif. Un fichier envoyé ensuite
dans un dossier partagé est ajouté aux liens actifs par le client qui
l'envoie (même mécanique que §5.1). Un fichier sans ré-emballage n'est
simplement pas visible.

## 6. API

### 6.1 Authentifiées (app.synco.one)

| Méthode | Route | Rôle |
|---------|-------|------|
| `POST` | `/api/orgs/:orgId/links/recipients/lookup` | E-mail → `{ userId, name, avatar, publicKey, fingerprint }` |
| `POST` | `/api/orgs/:orgId/links` | Créer |
| `GET` | `/api/orgs/:orgId/links?fileId=&folderId=&scope=mine\|all` | Lister |
| `GET` | `/api/orgs/:orgId/links/:id` | Détail + journal d'accès |
| `PATCH` | `/api/orgs/:orgId/links/:id` | Expiration, limite, items ré-emballés, destinataires |
| `DELETE` | `/api/orgs/:orgId/links/:id` | Révoquer (+ révocation CDN) |
| `GET` | `/api/links/received` | Liens « utilisateurs » reçus (toutes orgs) |
| `POST` | `/api/links/:id/open` | Destinataire connecté → `wrappedSecret` + items |
| `POST` | `/api/links/:id/items/:itemId/download` | Destinataire connecté → ticket CDN |

Recherche d'un destinataire par e-mail : l'e-mail est chiffré en base de
façon non déterministe, donc synco_api interroge l'API d'administration
Keycloak (`username == email`, recherche exacte), côté serveur. Aucun écran
Keycloak pour l'utilisateur. Contre l'énumération des comptes Synco :
réservé aux détenteurs de `SHARE_LINK`, limité (20 recherches / 10 min par
utilisateur), recherche exacte uniquement (pas de préfixe), journalisé.

Validation zod `.strict()` partout (pas d'assignation de masse, cf. M9).

### 6.2 Publiques (share.synco.one, sans compte)

| Méthode | Route | Rôle |
|---------|-------|------|
| `GET` | `/api/public/links/:id` | `{ mode, kdf }` — rien d'autre |
| `POST` | `/api/public/links/:id/open` | `AUTH_lien` en en-tête → items + expiration |
| `POST` | `/api/public/links/:id/items/:itemId/download` | `AUTH_lien` → ticket CDN + URL |

- `AUTH_lien` dans un en-tête (`X-Link-Auth`), jamais dans l'URL.
- Lien `USERS` : les routes `open`/`download` publiques répondent 404. Seules
  les routes authentifiées le servent.
- **Anonymat** : aucune route publique ne renvoie l'organisation, le
  créateur ou un nom de fichier en clair.
- Aucun autre champ interne exposé : ni `orgId`, ni `createdById`, ni
  `blobId` hors ticket, ni nombre de destinataires.
- Réponse **identique (404)** pour un mauvais `AUTH_lien`, un créateur sans
  droits, un lien expiré : pas d'oracle.

### 6.3 Limitations

- `express-rate-limit` dédié aux routes publiques, par IP **et** par lien.
- Échecs d'`AUTH_lien` (mauvais mot de passe) : 10 par 15 min par lien et
  par IP, puis 429. Au-delà de 100 échecs par lien sur 24 h, le lien est
  **suspendu** et le créateur prévenu (attaque en cours sur une URL qui a
  fuité). Journalisé.
- Plafonds : liens actifs par utilisateur et par org, destinataires par lien.
- `downloadCount` incrémenté à l'émission du ticket, avec dédoublonnage
  (même item, même IP ou même compte, < 15 min) : une reprise ne consomme
  pas plusieurs crédits. Limite d'usage, pas garantie cryptographique.

## 7. CDN

**Pas de changement de code.**

- Ticket `down` normal, `sub = "link:<linkId>"` (27 caractères ≤ 64), émis
  après les contrôles §4.3. 15 min, renouvelé par un nouvel appel
  `/download` qui revérifie tout.
- **Révocation immédiate** : `POST /internal/v1/revocations { sub:
  "link:<id>", until: now }` coupe tous les tickets déjà émis pour ce lien.
  Utilisé à la révocation du lien, au retrait d'un destinataire, au
  bannissement d'un destinataire et à la suspension. Les destinataires
  restants redemandent un ticket sans s'en rendre compte (tickets émis après
  `until` acceptés).
- `size`/`mtime` du ticket : un contenu remplacé en cours de
  téléchargement donne `409 file_changed`, le client recharge l'élément.
- Le CDN ne sert que du chiffré, en `application/octet-stream` : rien ne
  s'exécute dans son origine.

**Configuration** : ajouter `https://share.synco.one` à la liste blanche
CORS du CDN (`SIGHUP`) et de l'API.

Abus de bande passante : quota de sortie par org et par jour, compté à
l'émission des tickets (`size`), visible dans Paramètres → Stockage.

## 8. share.synco.one

Build Vite séparé dans synco_app (point d'entrée dédié, sans Keycloak ni
store d'org), déployé par front-app-hoster.

### 8.1 Pourquoi une origine séparée

La page déchiffre du contenu choisi par un tiers. Sur `app.synco.one`, une
faille de rendu exposerait la session, les clés en IndexedDB et la clé privée
de l'utilisateur. Sur `share.synco.one`, il n'y a rien à voler.

### 8.2 Parcours

- **Public** : liste des fichiers (noms déchiffrés localement), taille,
  date d'expiration, bouton Télécharger. Aucune information sur l'origine.
- **Mot de passe** : champ mot de passe, puis idem.
- **Utilisateurs** : en-tête de l'org et bouton « Ouvrir dans Synco ».
  Il mène à `app.synco.one/shared/<linkId>`, où l'utilisateur est connecté
  et sa clé privée déverrouillée. La clé privée n'entre **jamais** sur
  `share.synco.one`. Le destinataire retrouve aussi ses liens dans
  « Partagés avec moi » et reçoit une notification dans l'app + un e-mail
  (`buildEmail()`) à la création.

### 8.3 Règles de sécurité de la page

- Lire le fragment, puis `history.replaceState` pour le retirer de la barre
  d'adresse.
- `Referrer-Policy: no-referrer`, CSP stricte (`script-src 'self'`,
  `connect-src` API + CDN, `img-src 'self' blob: data:` pour le logo),
  `frame-ancestors 'none'`, aucun tiers, aucun analytics.
- Le logo de l'org est servi en données inertes (image uniquement, jamais
  SVG en ligne). Le nom de l'org est échappé (texte, jamais `v-html`).
- **Aucun rendu en ligne** du contenu partagé : déchiffrement en flux et
  enregistrement (réutiliser `downloadFile.ts` et le worker de chiffrement).
  Le nom de fichier est assaini avant l'enregistrement.
- Dossier : téléchargement fichier par fichier ; archive zip en flux côté
  client plus tard (dépendance ≥ 7 jours).
- Messages d'erreur génériques (« lien invalide ou expiré »).
- Bouton « Signaler un abus ».

### 8.4 Usurpation

Page anonyme : rien à usurper. Mention fixe « contenu non vérifié : n'ouvrez
que des fichiers que vous attendiez ».

## 9. Interface dans l'app (synco_app)

- Gestionnaire de fichiers, menu d'un fichier ou dossier : « Créer un lien ».
  Fenêtre avec le choix du type (Public / Mot de passe / Utilisateurs),
  l'expiration (obligatoire, défaut 7 j, max 90 j), une limite de
  téléchargements facultative.
  Destinataires : champ e-mail avec recherche (pas de rangée de boutons,
  cf. échelle 100 utilisateurs), puce par destinataire avec empreinte de clé.
- Badge « lien actif » sur les éléments partagés.
- Panneau « Liens » d'un élément : liste, copier, modifier, journal
  d'accès, révoquer (ConfirmDelete, jamais `confirm()`).
- Paramètres → « Liens de partage » : mes liens ; tous les liens de l'org
  pour `SHARE_LINK_MANAGE` ; réglages de l'org (types autorisés, durée
  maximale).
- « Partagés avec moi » : liens « utilisateurs » reçus.

## 10. Décisions

Prises : trois types de lien ; page anonyme sur `share.synco.one` ;
partage réservé au propriétaire et aux rangs au-dessus ; destinataires =
n'importe quel compte Synco avec une clé publique ; expiration obligatoire
(1, 7, 30 ou 90 jours) ; journal d'accès sans adresse IP, purgé à 90 jours.

Ouvertes : notification au créateur à chaque téléchargement (aujourd'hui :
seulement à la suspension) ; archive zip d'un dossier.

## 11. Découpage proposé

1. synco_api : modèles, permissions `SHARE_LINK` / `SHARE_LINK_MANAGE`,
   réglages d'org, routes de gestion, contrôles §4, tests d'accès.
2. synco_api : routes publiques et destinataires, limitations, ticket
   `link:`, révocation CDN, journal d'accès.
3. synco_app : crypto du lien (dérivation, emballages DEK et RSA, AAD et
   labels) + tests unitaires (aller-retour, mauvais mot de passe, transplant
   d'une DEK sur un autre lien ou fichier refusé).
4. synco_app : création et gestion des liens, « Partagés avec moi ».
5. synco_app : entrée Vite `share` et page publique.
6. Configuration CORS CDN/API, déploiement de `share.synco.one`.
7. Pentest ciblé : oracle d'existence, énumération par e-mail, contournement
   des droits du créateur, rejeu de ticket après révocation, substitution de
   fichier, brute force du mot de passe, XSS par nom d'org ou de fichier.

## 12. État de l'implémentation

synco_api (`feature/download-links`) :
- modèles `ShareLink`, `ShareLinkItem`, `ShareLinkRecipient`, `ShareLinkEvent`
  (`prisma db push` à appliquer en production) ;
- `src/services/shareLinks/` (droits, service, schémas zod) et
  `src/routes/shareLinks.ts` : `/api/orgs/:orgId/links` (+ `candidates`,
  `can-share`, `recipients/lookup`), `/api/links`, `/api/public/links` ;
- éléments marqués périmés au remplacement du contenu (`cdnTransfers.ts`),
  purge du journal (`cdnMaintenance.ts`), révocation CDN par `sub = link:<id>` ;
- tests : `shareLinks.db.test.ts` (base locale).

synco_app (`feature/download-links`) :
- `src/assets/utils/linkCrypto.ts` (+ tests), `src/services/shareLinks/`,
  moteur de téléchargement sans authentification (`cdnHttp.ts`,
  `chunkedDownloadCore.ts`) ;
- fenêtre « Lien de téléchargement » (fichiers, dossiers), « Partagés avec
  moi » (`/shared`), Paramètres → Liens de partage ;
- page publique : `share/`, `vite.share.config.ts`, `npm run build:share`,
  image Docker `prod-share`, `docker/nginx-share.conf`.

Déploiement :
- `ALLOWED_ORIGINS` de synco_api et liste CORS de synco_cdn : ajouter
  `https://share.synco.one` (CDN : `SIGHUP`) ;
- build de l'app : `VITE_SHARE_URL` ; build de la page : `VITE_API_URL`,
  `VITE_CDN_URL`, `VITE_APP_URL` ;
- synco_cdn : aucun changement de code.

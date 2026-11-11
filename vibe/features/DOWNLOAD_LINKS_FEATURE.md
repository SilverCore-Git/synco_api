# Liens de téléchargement — conception

Statut : **conception, rien n'est codé**. Branche `feature/download-links`
(synco_api, synco_app). synco_cdn : aucune modification de code prévue,
seulement de la configuration (§6).

Objectif : un membre d'une organisation crée un lien vers un fichier ou un
dossier du gestionnaire de fichiers. Une personne **sans compte Synco** ouvre
le lien et télécharge le contenu. Le serveur ne voit jamais le clair, comme
pour le reste des fichiers.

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
  `mtime`). Le CDN vérifie le ticket seul, sert le blob chiffré, sans
  cookies, ticket dans `Authorization`, CORS en liste blanche.
- Révocation CDN par `sub` déjà disponible (`POST /internal/v1/revocations`).
- Permissions : `SHARE` existe déjà au niveau fichier et dossier.

Le destinataire anonyme n'a aucune KEK. Tout le problème est là.

## 2. Principe cryptographique

### 2.1 Le secret vit dans le fragment de l'URL

```
https://share.synco.one/l/<linkId>#<S>
```

- `linkId` : 16 octets aléatoires en base64url (pas un cuid, pas devinable).
- `S` : 32 octets aléatoires en base64url, tirés par le **navigateur du
  créateur**. Le fragment n'est jamais envoyé au serveur (ni dans la requête,
  ni dans le `Referer`). Le serveur ne connaît donc jamais `S`.

### 2.2 Dérivation

```
P    = mot de passe ? PBKDF2-SHA256(mot de passe, salt, 600 000) : vide
IKM  = S ‖ P
KEK_lien  = HKDF-SHA256(IKM, info = "synco-link-kek-v1|"  + linkId)
AUTH_lien = HKDF-SHA256(IKM, info = "synco-link-auth-v1|" + linkId)
```

- `KEK_lien` emballe les DEK. Ne quitte jamais le navigateur.
- `AUTH_lien` prouve au serveur qu'on connaît le lien complet (et le mot de
  passe). Le serveur ne stocke que `SHA-256(AUTH_lien)` et compare en temps
  constant.
- PBKDF2 plutôt qu'Argon2 : natif dans WebCrypto, pas de nouvelle
  dépendance WASM. Paramètres stockés avec le lien pour pouvoir les monter
  plus tard (format rétrocompatible : on lit les anciens paramètres).

Conséquences :

| Fuite | Effet |
|-------|-------|
| `linkId` seul (journaux nginx, historique de chemin) | Rien : sans `AUTH_lien`, l'API répond 404. |
| Base de données | DEK emballées sous `KEK_lien` inconnue : rien de lisible. Le vérificateur ne permet pas de retrouver `S` (256 bits). |
| URL complète, lien avec mot de passe | Il faut encore le mot de passe ; l'essai en ligne est limité par l'API (§5.3). |
| URL complète, lien sans mot de passe | Accès au contenu jusqu'à expiration ou révocation. C'est le contrat d'un lien. |

### 2.3 Ré-emballage des DEK par le créateur

À la création, le client du créateur (qui détient la KEK du conteneur) :

1. ouvre la DEK de chaque fichier (`openChunkedFileKey`, contrôle du
   manifeste compris) ;
2. la ré-emballe sous `KEK_lien` :
   `l1:` + b64(iv ‖ AES-GCM(KEK_lien, DEK ; aad = "synco-link-dek-v1|" + linkId + "|" + fileUid))`
   — la DEK est liée au lien **et** au fichier : impossible de la
   transplanter sur un autre élément ou un autre lien ;
3. scelle sous `KEK_lien` les métadonnées de l'élément
   (`{ name, mime, size, path }`, `path` = chemin relatif dans le dossier
   partagé). Nécessaire pour les fichiers antérieurs au v3 (sans manifeste)
   et pour les noms de sous-dossiers.

Le destinataire vérifie en plus, pour un fichier v3, que le manifeste
(scellé par la DEK, renvoyé par le serveur) correspond aux métadonnées du
lien : le serveur ne peut pas substituer un fichier à un autre
(même garantie que `FileSubstitutedError`).

Le blob n'est **pas** rechiffré : même DEK, même fichier sur disque, aucun
coût de stockage ni de quota.

### 2.4 Conserver le lien côté organisation

`S` est aussi stocké **emballé par la KEK du conteneur** (clé d'espace,
version courante) dans `ShareLink.wrappedSecret`. Sert à :

- réafficher / recopier le lien plus tard ;
- maintenir le lien (nouvelle DEK après remplacement du contenu, nouveau
  fichier dans un dossier partagé, §4.3) depuis n'importe quel client qui a
  la clé d'espace.

Ce n'est pas une perte de confidentialité : quiconque a la clé d'espace lit
déjà les fichiers. Le serveur, lui, ne l'a toujours pas. L'API ne renvoie
`wrappedSecret` qu'aux personnes autorisées à gérer le lien (§3.2).

Mot de passe : jamais stocké. Un lien protégé ne peut être maintenu que si
le mot de passe est ressaisi — ou on stocke `P` emballé avec `S`
(à trancher, §8).

## 3. Propriété et autorisations

### 3.1 Créer un lien

Autorisé si **toutes** les conditions suivantes sont vraies :

1. l'organisation autorise les liens publics (réglage org, désactivé par
   défaut ou activé — §8) ;
2. l'élément est un fichier ou dossier **du gestionnaire de fichiers**
   (espace ou dossier d'organisation). Exclus en v1 : pièces jointes de DM,
   de salon, de tâche, de SAV — elles ont leurs propres frontières (audit QI5)
   et ne doivent pas sortir de leur conversation par un lien ;
3. le créateur a `READ` (via `canAccessStoredFile` / `canAccessFolder`, donc
   conteneur compris) **et** la permission de partage public (§8 : nouvelle
   clé `PUBLIC_LINK` ou `SHARE`) sur l'élément ;
4. pour un dossier : seuls les fichiers que le créateur peut lire entrent
   dans le lien (overrides `FilePermission` / `FolderPermission` compris).

Le propriétaire du fichier n'a pas de passe-droit sur le réglage org : un
admin qui interdit les liens les interdit à tous.

### 3.2 Gérer un lien

- **Créateur** : voir, recopier, modifier (expiration, limite), révoquer.
- **Admin de l'organisation** (nouvelle permission org `PUBLIC_LINK_MANAGE`
  ou `ORG_MANAGE`) : liste de tous les liens de l'org, révocation. Il ne voit
  pas l'URL complète s'il n'a pas la clé d'espace (le secret est E2EE).
- Révocation = `revokedAt` + révocation CDN du `sub` du lien (§6) : les
  tickets déjà émis meurent immédiatement, pas au bout de 15 min.

### 3.3 Le lien agit avec les droits de son créateur, plafonnés

À **chaque** accès public, l'API revérifie :

- lien ni révoqué, ni expiré, limite de téléchargements non atteinte ;
- réglage org toujours actif ;
- créateur toujours membre de l'org, et a toujours `READ` + partage public
  sur l'élément (et sur chaque fichier servi) ;
- fichier toujours dans le dossier partagé (déplacé hors du dossier → plus
  servi ; supprimé → cascade).

Ainsi un membre exclu, un espace dont il sort, une permission retirée
désactivent ses liens sans tâche de nettoyage. Pas d'élévation possible :
le lien ne donne jamais plus que ce que son créateur a aujourd'hui.

Rotation de la clé d'espace (départ d'un membre) : les DEK ne changent pas,
le lien reste valide. Cohérent avec le point précédent : c'est le contrôle
d'accès au créateur qui fait foi.

## 4. Modèle de données (Prisma, `db push`)

```prisma
model ShareLink {
  id            String    @id          // 16 octets aléatoires, base64url
  orgId         String
  createdById   String
  fileId        String?                // exactement un des deux
  folderId      String?
  // Conteneur dont la clé emballe wrappedSecret
  workspaceId   String?
  keyVersion    Int
  wrappedSecret String    @db.Text     // S sous la KEK du conteneur (E2EE)
  authHash      String                 // SHA-256(AUTH_lien), hex
  kdf           Json?                  // { alg: "pbkdf2-sha256", salt, iter } si mot de passe
  expiresAt     DateTime               // obligatoire
  maxDownloads  Int?
  downloadCount Int       @default(0)
  revokedAt     DateTime?
  lastAccessAt  DateTime?
  createdAt     DateTime  @default(now())
  items         ShareLinkItem[]
  @@index([orgId]) @@index([createdById]) @@index([fileId]) @@index([folderId])
}

model ShareLinkItem {
  id         String    @id @default(uuid())
  linkId     String
  link       ShareLink @relation(fields: [linkId], references: [id], onDelete: Cascade)
  fileId     String
  file       StoredFile @relation(fields: [fileId], references: [id], onDelete: Cascade)
  wrappedDek String    @db.Text        // "l1:..." sous KEK_lien
  sealedMeta String    @db.Text        // { name, mime, size, path } sous KEK_lien
  stale      Boolean   @default(false) // DEK remplacée, à ré-emballer
  @@unique([linkId, fileId])
}
```

Relations Cascade depuis `StoredFile`, `Folder`, `Organization`.

### 4.1 Remplacement du contenu d'un fichier

Une modification écrit un nouveau blob et une nouvelle `encryptedFileKey`.
Si la DEK change, `wrappedDek` ne déchiffre plus : l'API marque l'élément
`stale` et ne le sert plus. Le client qui fait la modification (il a la clé
d'espace, donc `wrappedSecret` → `S`) ré-emballe la nouvelle DEK pour les
liens actifs dans la même opération. Sans mot de passe stocké, un lien
protégé reste `stale` jusqu'à ressaisie (cf. §2.4).

### 4.2 Lien de fichier = toujours la version courante

Pas d'instantané : le lien suit le fichier. (Un instantané figé obligerait
à garder l'ancien blob hors quota — non.)

### 4.3 Dossier : instantané + rattrapage

v1 : instantané des fichiers à la création, récursif. Un fichier ajouté
plus tard n'apparaît pas tant qu'un client ayant la clé ne l'a pas
ré-emballé ; v2 : le client qui envoie un fichier dans un dossier partagé
l'ajoute aux liens actifs (même mécanique que §4.1).

## 5. API

### 5.1 Authentifiées (Keycloak, routes d'organisation)

| Méthode | Route | Rôle |
|---------|-------|------|
| `POST` | `/api/orgs/:orgId/links` | Créer (items, authHash, kdf, wrappedSecret, expiresAt…) |
| `GET` | `/api/orgs/:orgId/links?fileId=&folderId=` | Mes liens / tous (admin) |
| `PATCH` | `/api/orgs/:orgId/links/:id` | Expiration, limite, items ré-emballés |
| `DELETE` | `/api/orgs/:orgId/links/:id` | Révoquer (+ révocation CDN) |

Validation zod `.strict()` (pas d'assignation de masse, cf. M9). L'API
vérifie que les `fileId` reçus sont bien dans le dossier et lisibles par le
créateur : le client ne choisit pas ce que le lien couvre au-delà de ses
droits.

### 5.2 Publiques (sans compte)

| Méthode | Route | Rôle |
|---------|-------|------|
| `GET` | `/api/public/links/:id` | `{ kdf }` seulement (sel, itérations) |
| `POST` | `/api/public/links/:id/open` | `AUTH_lien` en en-tête → items (wrappedDek, sealedMeta, iv, fileUid, manifeste, taille) + expiration |
| `POST` | `/api/public/links/:id/items/:itemId/download` | `AUTH_lien` → ticket CDN `down` + URL ; compte le téléchargement |

- `AUTH_lien` dans un en-tête (`X-Link-Auth`), jamais dans l'URL.
- Réponse **identique (404)** pour : lien inconnu, révoqué, expiré, mauvais
  `AUTH_lien`, créateur sans droits. Pas d'oracle.
- `GET /:id` sur un lien inconnu renvoie un faux `kdf` déterministe
  (`HMAC(secret serveur, id)`) pour ne pas révéler l'existence d'un lien.
- Aucun champ interne exposé : ni `orgId`, ni `createdById`, ni `blobId`
  hors ticket, ni nom d'organisation (§8 : afficher « partagé par X » ?).

### 5.3 Limitations

- `express-rate-limit` dédié aux routes publiques, par IP **et** par lien.
- Échecs d'`AUTH_lien` (mauvais mot de passe) : 10 / 15 min par lien et par
  IP, puis 429. Journalisé.
- Plafond de création : N liens actifs par utilisateur, M par org.
- `downloadCount` incrémenté à l'émission du ticket, avec une fenêtre de
  dédoublonnage (même item, même IP, < 15 min) : une reprise ou un
  téléchargement par plages parallèles ne consomme pas plusieurs crédits.
  C'est approximatif par nature (le CDN ne rappelle pas l'API en lecture) :
  `maxDownloads` est une limite d'usage, pas une garantie cryptographique.

## 6. CDN

**Pas de changement de code** :

- ticket `down` normal, `sub = "link:<linkId>"` (≤ 64 caractères), émis
  par l'API après les contrôles §3.3. Durée : 15 min, renouvelé par un
  nouvel appel `/download` (qui revérifie tout) pour les gros fichiers ;
- révocation du lien → `POST /internal/v1/revocations { sub: "link:<id>",
  until: now }` : coupe les tickets en cours ;
- `size`/`mtime` du ticket : un contenu remplacé pendant le téléchargement
  donne `409 file_changed`, le client recharge l'élément (§4.1) ;
- le CDN ne sert que du chiffré, en `application/octet-stream` : aucune
  exécution possible dans son origine.

**Configuration** : ajouter l'origine de la page publique à la liste
blanche CORS du CDN (`SIGHUP`) et de l'API.

Abus de bande passante (un lien diffusé massivement) : quota de sortie par
org et par jour, compté à l'émission des tickets (`size`), visible dans
Paramètres → Stockage. Option ultérieure : demander au CDN un plafond de
débit par `sub` préfixé `link:` (seul vrai changement CDN envisageable).

## 7. Page publique (synco_app)

### 7.1 Origine séparée — recommandé

`share.synco.one` plutôt qu'une route `/l/:id` dans `app.synco.one` :

- la page manipule du contenu **choisi par un tiers** et déchiffré dans le
  navigateur ; sur l'origine de l'app, une faille de rendu exposerait la
  session Keycloak, les clés en IndexedDB, les clés privées ;
- même code (build Vite à part, point d'entrée dédié, pas de Keycloak, pas
  de store d'org), déployé par front-app-hoster.

### 7.2 Règles

- Lire le fragment puis `history.replaceState` pour le retirer de la barre
  d'adresse (limite les fuites par capture d'écran, copie, extension).
- `Referrer-Policy: no-referrer`, CSP stricte (`script-src 'self'`, pas de
  tiers, `connect-src` API + CDN), pas d'analytics.
- **Aucun rendu en ligne** du contenu en v1 : déchiffrement en flux et
  enregistrement (réutiliser `downloadFile.ts` / le worker de chiffrement).
  Plus tard un aperçu d'image en `<img src=blob:>` uniquement, jamais SVG,
  HTML ou PDF en ligne.
- Le nom de fichier vient des métadonnées déchiffrées : l'assainir avant de
  le donner au téléchargement.
- Dossier : liste des fichiers, téléchargement fichier par fichier en v1 ;
  archive zip en flux côté client en v2 (dépendance à choisir, ≥ 7 jours).
- Messages d'erreur génériques (« lien invalide ou expiré »).
- Bouton « Signaler un abus » (§7.3).

### 7.3 Abus

Le serveur ne peut pas analyser le contenu (E2EE) : Synco peut devenir un
hébergeur de fichiers malveillants. Atténuations : créateurs authentifiés et
membres d'une org, expiration obligatoire (défaut 7 j, max 90 j), réglage
org, plafonds, signalement (formulaire → SAV), et révocation par le
super-admin (synco_admin) de tous les liens d'un compte ou d'une org.

### 7.4 Limite inhérente

Le chiffrement de bout en bout dans le navigateur repose sur le JavaScript
servi par Synco : un serveur compromis pourrait servir une page qui exfiltre
le fragment. Même limite que l'app web ; le fait de séparer l'origine et de
garder la page minimale réduit la surface.

## 8. Décisions à prendre

1. **Permission** : nouvelle clé `PUBLIC_LINK` (fichier, dossier, espace,
   org ; par défaut admins seulement) — recommandé, partager hors de l'org
   n'est pas « inviter dans un thread » — ou réutiliser `SHARE`.
2. **Réglage org** : liens publics désactivés par défaut ?
3. **Origine** : `share.synco.one` (recommandé) ou route dans l'app.
4. **Mot de passe** : facultatif (recommandé), ou obligatoire. Et
   stocker `P` emballé pour la maintenance automatique (§2.4) ?
5. **Dossiers en v1** ou fichiers seulement d'abord (recommandé : fichiers
   d'abord, dossiers ensuite).
6. **Affichage** sur la page : nom de l'org / du créateur, ou rien
   (anonymat par défaut).
7. **Notifications** au créateur à chaque téléchargement (e-mail via
   `buildEmail()`) : oui / non / au premier seulement.

## 9. Découpage proposé

1. synco_api : modèle, routes authentifiées, contrôles §3, tests d'accès.
2. synco_api : routes publiques, limitations, ticket `link:`, révocation CDN.
3. synco_app : crypto du lien (dérivation, emballage) + tests unitaires
   (vecteurs aller-retour, AAD liée au lien et au fichier, mauvais mot de
   passe).
4. synco_app : fenêtre « Créer un lien » dans le gestionnaire de fichiers,
   liste et révocation (ConfirmDelete), section dans Paramètres.
5. synco_app : page publique (entrée Vite séparée).
6. Configuration CORS CDN/API, déploiement de l'origine publique.
7. Pentest ciblé : oracle d'existence, contournement des droits du
   créateur, rejeu de ticket après révocation, substitution de fichier.

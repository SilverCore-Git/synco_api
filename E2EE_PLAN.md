# Plan — Chiffrement des sessions IA (synco_api)

> Ce document est un des 3 plans jumeaux (`Synco_AI_Gateway`, `synco_api`, `synco_app`) écrits pour être
> donnés chacun à une session Claude dédiée, travaillant dans un seul repo à la fois, sans accès aux deux
> autres. Le **format binaire/wire (référencé en §2, défini en détail dans le plan `Synco_AI_Gateway`)** est
> partagé entre les 3 repos — ce repo (`synco_api`) n'a PAS besoin de l'implémenter (il ne déchiffre jamais
> rien), mais doit connaître son existence pour ne pas essayer d'interpréter ces champs comme du JSON/texte
> normal.

## 1. Contexte et objectif

Objectif : pour les sessions IA de l'organisation utilisant le provider `gateway` (*"Passerelle Synco AI
(auto-hébergée)"*), `synco_api` — l'API et sa base PostgreSQL — **ne doit jamais pouvoir déchiffrer** le
contenu des messages (texte utilisateur/assistant, résultats de tools, arguments de tools). Seuls le
navigateur de l'utilisateur et la passerelle self-hosted (`Synco_AI_Gateway`, un autre repo) détiennent la
clé de déchiffrement.

**État actuel** (confirmé par exploration du code) :
- `AiChatSession.messages` (`prisma/schema.prisma`) est un unique champ `String @db.Text /// @encrypted`
  contenant `JSON.stringify(StoredMessage[])`. `title` est aussi `/// @encrypted`. Ce chiffrement passe par
  `prisma-field-encryption` (extension Prisma activée dans `src/lib/prisma.ts`), clé `PRISMA_FIELD_ENCRYPTION_KEY`
  — **détenue par `synco_api` lui-même**. C'est du chiffrement *at-rest* classique (protège un dump DB volé),
  pas une garantie que `synco_api` ne peut jamais lire le contenu : au runtime, `synco_api` déchiffre
  parfaitement bien ce champ puisqu'il a la clé. C'est exactement ce qu'on veut changer pour le provider
  `gateway`.
- `pendingToolCall` est `Json?`, **non couvert** par `prisma-field-encryption` (qui ne gère que les colonnes
  `String`).
- Bonne nouvelle structurelle : `messages` est déjà un blob opaque au niveau du schéma (pas de table
  `AiMessage` séparée, pas de colonnes par message) — pas de migration de structure de table nécessaire pour
  ce champ, seulement un changement de *ce qu'on écrit dedans*.

**Hors périmètre, volontairement** : les providers `openai`/`mistral`/`gemini`, orchestrés par
`src/services/ai/aiTurnRunner.ts` + `src/services/ai/providerAdapters/{openai,mistral,gemini}.ts`, restent
**inchangés**. Ce code doit continuer à lire `content`/`toolResult`/`toolCalls[].arguments` en clair pour
construire les requêtes vers les APIs cloud tierces (avec la clé API de l'org) — protéger ces sessions de
`synco_api` lui-même n'a pas de sens puisque le contenu quitte de toute façon le périmètre de confiance Synco
vers OpenAI/Mistral/Google. **Ne touche pas à `aiTurnRunner.ts` ni aux `providerAdapters/*`.**

## 2. Ce que représentent les champs chiffrés — pas besoin de les déchiffrer ici

Après ce changement, pour une session avec `encryptionScheme = "gateway-aes-gcm-v1"` (nouveau champ, voir
§3), les valeurs suivantes dans le JSON de `messages` (une fois `synco_api` lui-même déchiffré sa propre
couche `prisma-field-encryption`) ne sont **plus** du texte/JSON directement exploitable :
- `StoredMessage.content` : au lieu de `string | null`, une chaîne opaque `"gcm1:<base64>"` ou `null`.
- `StoredMessage.toolResult` : au lieu d'un objet JSON, une chaîne opaque `"gcm1:<base64>"`.
- `StoredMessage.toolCalls[].arguments` : au lieu d'un objet JSON, une chaîne opaque `"gcm1:<base64>"`.
- `PendingToolCall.args` (dans la colonne `pendingToolCall`, qui reste `Json?`, pas de migration de type
  nécessaire — seule la valeur de son sous-champ `args` devient une chaîne opaque au lieu d'un objet) : idem.

`synco_api` reçoit et renvoie ces chaînes **telles quelles**, sans jamais essayer de les parser comme du
JSON structuré ni de les interpréter comme du texte. Le format exact (`gcm1:` + AES-256-GCM + AAD liant le
ciphertext à `session_id`/`message_id`/`field_name`) est défini dans `Synco_AI_Gateway/E2EE_PLAN.md` §2 —
consulte-le seulement si tu as besoin de comprendre le format pour écrire des tests de non-régression
(vérifier que `synco_api` ne casse pas la valeur en la faisant transiter), pas pour l'implémenter ici.

## 3. Changements de schéma (`prisma/schema.prisma`)

### 3.1 Nouveau champ marqueur sur `AiChatSession`

```prisma
model AiChatSession {
  id    String @id @default(uuid())
  title String @default("Nouvelle session") /// @encrypted

  messages String @default("[]") @db.Text /// @encrypted
  status          String  @default("idle")
  pendingToolCall Json?

  // NOUVEAU — indique si le contenu des champs sensibles (content/toolResult/arguments, et
  // le title) est chiffré avec le schéma gateway-aes-gcm-v1 décrit dans Synco_AI_Gateway/E2EE_PLAN.md.
  // null/absent = session legacy, contenu en clair sous la couche prisma-field-encryption habituelle.
  encryptionScheme String? @default(null)

  userId String
  orgId  String
  ...
}
```
Ajoute la migration Prisma correspondante (`prisma migrate dev`). C'est le **seul** changement de schéma
strictement nécessaire — `messages` reste `String @encrypted`, `pendingToolCall` reste `Json?` : leur
*contenu* change de nature (texte/JSON → chaînes opaques par endroits), pas leur *type de colonne*.

### 3.2 Nouveau modèle pour la distribution de la clé de session IA

Une clé symétrique partagée par organisation (utilisée par le navigateur ET la passerelle, jamais par
`synco_api`) doit être distribuée à chaque membre de l'org, chiffrée avec la clé publique RSA de ce membre
(enveloppe). **Ce pattern existe déjà dans ce repo** pour `ThreadKey`, `OrgKey`, `WorkspaceKey`
(`prisma/schema.prisma`, cherche ces 3 modèles) — **ouvre-les et copie exactement leur forme** (noms de
champs, `@@unique`, relations `onDelete`, conventions de nommage) plutôt que d'inventer un nouveau style.
Voici un brouillon de départ à adapter, PAS à copier tel quel sans vérifier contre `OrgKey` :

```prisma
model AiSessionKey {
  id           String   @id @default(uuid())
  orgId        String
  userId       String
  encryptedKey String   @db.Text // clé AES-256 brute (32 octets), chiffrée RSA-OAEP pour userId, en base64
  iv           String?           // seulement si le schéma d'enveloppe RSA+AES existant (crypto.ts côté
                                  // synco_app, fonction encryptForPeer) produit un IV séparé — vérifie sa
                                  // signature exacte côté synco_app avant de fixer ce champ
  createdAt    DateTime @default(now())

  // org  Org  @relation(fields: [orgId], references: [id], onDelete: Cascade)  — mirror OrgKey exactement
  // user User @relation(fields: [userId], references: [id], onDelete: Cascade) — idem

  @@unique([orgId, userId])
  @@index([orgId])
}
```
**Avant d'implémenter** : regarde comment `ThreadKey`/`WorkspaceKey` gèrent le cas "partager la clé
existante avec un nouveau membre qui vient de rejoindre" (probablement un endpoint ou un service dédié) —
réutilise exactement ce mécanisme pour `AiSessionKey` plutôt que d'en inventer un nouveau. Si tu ne trouves
pas de mécanisme équivalent pour `ThreadKey`/`WorkspaceKey` (peut-être que ce cas n'est pas géré et reste une
limitation connue), documente-le comme telle dans ce nouveau code aussi — c'est cohérent avec l'existant, pas
une régression que tu introduis.

## 4. Changements de routes

### 4.1 `src/routes/aiSessions.ts` — CRUD sessions

- **`GET /:sessionId` et `PATCH /:sessionId`** : arrêter toute tentative d'interpréter le contenu de
  `messages`/`pendingToolCall` au-delà de la désérialisation JSON de l'enveloppe `StoredMessage[]`/
  `PendingToolCall` elle-même (la *structure* du tableau reste du JSON normal — seuls certains *champs à
  l'intérieur* sont des chaînes opaques, cf. §2). Concrètement : ne rien changer à la sérialisation/
  désérialisation JSON globale, juste s'assurer qu'aucun code ne fait `JSON.parse(message.content)` ou
  équivalent en supposant que c'est structuré.
- **`PATCH /:sessionId`** : accepter le nouveau champ `encryptionScheme` dans le body (envoyé par la
  passerelle ou le frontend lors de la création/premher write d'une session chiffrée), le stocker tel quel
  sur `AiChatSession.encryptionScheme`. Une fois posé à `"gateway-aes-gcm-v1"` sur une session, il ne doit
  plus jamais être effacé/changé par un PATCH ultérieur (empêche un downgrade accidentel/malveillant vers du
  clair) — valide côté serveur que si `encryptionScheme` est déjà non-null en DB, le body ne peut pas le
  mettre à `null` ou le changer.
- **`POST /`** (création) : accepter `encryptionScheme` optionnel à la création.
- **`GET /`** (liste, sans `messages`) : le `title` chiffré reste tel quel dans la réponse (le frontend le
  déchiffrera lui-même côté client, cf. plan `synco_app`) — aucun changement nécessaire ici au-delà
  d'exposer `encryptionScheme` dans chaque item de la liste (pour que le frontend sache s'il doit déchiffrer
  ou non).

### 4.2 `src/services/aiChatSessionsService.ts` — `deriveTitle()`

```ts
function deriveTitle(messages: StoredMessage[]): string | undefined {
    const firstUserMsg = messages.find((m) => m.role === 'user' && m.content);
    if (!firstUserMsg?.content) return undefined;
    return firstUserMsg.content.slice(0, 60);
}
```
Cette fonction lit `content` en clair — **cassée par design** pour une session chiffrée (elle produirait un
titre qui est un extrait de ciphertext base64, illisible). Corrige l'appelant (`persist()`, lignes ~70-73)
pour ne PAS appeler `deriveTitle()` quand la session a `encryptionScheme` non-null — dans ce cas, le titre
est géré exclusivement par le navigateur (voir plan `synco_app`, il fait un PATCH séparé et explicite du
champ `title` après avoir chiffré un titre calculé côté client). Concrètement : le code de persistance doit
garder le `title` existant en DB inchangé si `encryptionScheme` est posé et qu'aucun `title` explicite n'est
fourni dans la requête — ne jamais essayer de le déduire côté serveur dans ce cas.

### 4.3 Nouvel endpoint(s) — distribution de la clé de session IA

Ajoute (probablement dans `aiSessions.ts` ou un nouveau `src/routes/aiSessionKey.ts`, monté sur
`/api/orgs/:orgId/ai/key`) :
- `GET /api/orgs/:orgId/ai/key` → renvoie la ligne `AiSessionKey` du membre appelant (`req.user!.sub`) pour
  cet org — `{ encryptedKey, iv }` ou `404`/`null` si aucune clé n'a encore été provisionnée pour cet org
  (signal au frontend qu'il doit lancer le bootstrap, cf. plan `synco_app`).
- `POST /api/orgs/:orgId/ai/key` → le navigateur envoie `{ encryptedKey, iv }` (déjà chiffré RSA côté
  client, `synco_api` ne voit jamais la clé brute) pour créer/mettre à jour SA PROPRE ligne
  `(orgId, userId=caller)`. Utilisé pour le bootstrap initial (premier membre qui active le provider
  `gateway`) et pour permettre à un membre existant d'écrire une copie chiffrée pour un AUTRE membre — dans
  ce cas le body doit permettre de préciser `targetUserId` (le membre qui reçoit la clé), avec vérification
  que l'appelant a bien les droits de partager (membre de l'org avec accès à la fonctionnalité IA) — mirror
  exactement la logique déjà en place pour `ThreadKey`/`WorkspaceKey` sur ce point précis (voir §3.2).
- Middleware : réutiliser `checkOrgMember` (déjà utilisé dans `aiSessions.ts`, lignes 8-45) + vérifier
  `features.includes('ai')`, exactement comme les routes de sessions existantes.

## 5. Ce qui NE change PAS

- `src/services/ai/aiTurnRunner.ts`, `src/services/ai/providerAdapters/*` : **zéro changement** (hors
  périmètre, cf. §1).
- `src/routes/aiChat.ts` (`/chat`, `/chat/:id/tool-result`, `/tools`, `/tools/:name/execute`) : zéro
  changement pour la route `execute` — elle ne lit que `args` transmis explicitement par l'appelant (le
  gateway a déjà déchiffré avant d'appeler `execute_tool`), jamais l'historique de conversation. Les routes
  `/chat`/`/chat/:id/tool-result` de CE fichier concernent le flux `SERVER_ORCHESTRATED_PROVIDERS`
  (openai/mistral/gemini, cf. §1) — pas le provider `gateway`, qui appelle directement `Synco_AI_Gateway`,
  pas ces routes. Vérifie bien laquelle des deux routes tu modifies : `aiChat.ts` (hors périmètre) vs
  `aiSessions.ts` (dans le périmètre, cf. §4.1).
- `prisma-field-encryption` sur `messages`/`title` : reste actif tel quel, c'est une couche de défense en
  profondeur orthogonale et complémentaire (protège toujours contre un dump DB volé même si quelqu'un a
  compromis `PRISMA_FIELD_ENCRYPTION_KEY` sans avoir la clé de session gateway).

## 6. Audit à faire (pas de code à écrire, juste vérifier)

- Cherche dans le repo tout outil d'administration/export/analytics/backup qui lirait `AiChatSession.messages`
  en s'attendant à du JSON structuré exploitable (export RGPD, dashboard support, cron de nettoyage qui
  inspecterait le contenu, etc.) — un tel outil casserait silencieusement (ou pire, planterait) sur une
  session chiffrée. S'il en existe, il faut soit l'exclure explicitement des sessions `encryptionScheme`
  non-null, soit documenter qu'il ne fonctionnera plus pour ces sessions.
- Vérifie qu'aucun log applicatif (`console.log`/logger) ne dump `messages`/`content` en clair dans les
  routes/services touchés — après ce changement il n'y aura de toute façon plus de clair à logger pour les
  sessions gateway, mais autant nettoyer un éventuel log de debug existant qui logguerait le blob déchiffré
  par la couche Prisma (donc potentiellement encore lisible aujourd'hui).

## 7. Tests à écrire

- Migration Prisma : test que `encryptionScheme` par défaut est `null` pour les sessions existantes/nouvelles
  sans valeur explicite (comportement legacy inchangé).
- Route `PATCH /:sessionId` : test qu'un downgrade de `encryptionScheme` (non-null → null ou → une autre
  valeur) est rejeté une fois posé.
- Route `POST/GET /ai/key` : test des permissions (non-membre de l'org → 403/404), test qu'un membre ne peut
  lire QUE sa propre ligne via `GET` (jamais celle d'un autre membre).
- `deriveTitle()` : test que la fonction n'est pas appelée (ou que son résultat est ignoré) quand
  `encryptionScheme` est non-null et qu'aucun `title` explicite n'est fourni.

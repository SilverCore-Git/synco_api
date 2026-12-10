# Refonte Synco AI — Synco AI Runtime (côté synco_api)

> **Formats et protocoles** : la référence est `synco_ai_runtime/docs/plan/` (dépôt public, branche
> `feature/syncoai-refonte`). Ce document ne les recopie pas : il décrit ce qui change **dans
> synco_api** (routes, modèles, services, gardes, tests). En cas d'écart, `docs/plan/` fait foi.
> Plan de projet : `.claude/prompts/syncoai_refonte/` (lots L02, L03, L04 pour l'API).

## 1. Rôle de l'API dans la refonte

Un client peut appairer à son org un **Synco AI Runtime** auto-hébergé (Rust). Une conversation
basculée en « mode runtime » tourne dans un worker du runtime, qui se comporte comme un appareil
temporaire de l'utilisateur limité à l'org. L'API :

- tient le **registre des runtimes** (certificat signé par un admin côté client, l'API ne signe rien) ;
- émet les **tickets** Ed25519 `srt1` (client → runtime) et `sgt1` (→ passerelle) ;
- stocke, **sans pouvoir les lire ni les vérifier**, les délégations de clés (mandat, enveloppe,
  entrées) ;
- crée les **autorisations de session** et applique le second verrou (aucun contenu chiffré servi
  hors autorisation et délégation valides) ;
- authentifie le runtime par **requêtes signées Ed25519** (canal interne) et lui sert, dans le
  périmètre, conversations chiffrées, outils `server`, données E2EE de l'org, push ;
- ne relaie **pas** le flux de la conversation (le client parle directement au runtime).

Le régime `server` (OpenAI / Mistral / Gemini dans `aiTurnRunner.ts`) reste inchangé (sous réserve
de D7). Le régime `gateway` disparaît côté navigateur (L11) : la passerelle devient un fournisseur
appelé avec un ticket `sgt1`.

## 2. Configuration

| Variable | Rôle |
|---|---|
| `AI_TICKET_PRIVATE_KEY` / `AI_TICKET_PRIVATE_KEY_FILE` | Clé Ed25519 (PEM PKCS#8) des tickets IA, distincte de `CDN_TICKET_PRIVATE_KEY` (`docs/plan/02 §2`) |
| `AI_TICKET_KID` | `kid` courant, `^[a-z0-9-]{1,32}$` |
| `AI_TICKET_PREVIOUS_PUBLIC_KEYS` | (rotation) `kid=clé_b64u,…` publiées à côté de la courante |

Chargées comme `src/cdn/cdnConfig.ts` (validation au démarrage, erreur explicite). À documenter dans
`.env.example`. Le module runtime est désactivé si ces variables manquent (les routes répondent
`503 runtime_disabled`).

## 3. Modèles Prisma

Selon `docs/plan/07-modele-de-donnees.md` : `AiRuntime`, `AiRuntimeDelegation`,
`AiRuntimeDelegationEntry`, `AiSessionAuthorization`, `AiConversationKey`, `AiChatInboxItem`,
`AiChatSessionEvent` ; extension de `AiChatSession` (`regime`, `runtimeId`, `rev`, `leaseHolder`,
`leaseEpoch`, `leaseExpiresAt`, `lastErrorCode`, `awaitingKey`, `statusChangedAt`) ; nouveaux
`NotificationType` (`AI_TURN_DONE`, `AI_AWAITING_CONFIRMATION`, `AI_AWAITING_KEY`,
`AI_AWAITING_USER`, `AI_FAILED`).

- `prisma db push` (pas de migration), à exécuter seulement sur une base désignée par l'utilisateur.
- **Posé par le socle L02-03** (commit `befa6de`), fidèle à 07. Pour l'appliquer :
  `export PATH=$HOME/.bun/bin:$PATH && bunx prisma db push` avec `DATABASE_URL` de la base désignée
  (ajouts de tables, de colonnes à défaut ou nullables, d'index et de valeurs d'enum : aucune perte
  de données attendue ; vérifier le résumé affiché avant de confirmer).
- `AiChatInboxItem` a une clé composite (`@@id([sessionId, id])`) : `prisma-field-encryption` affiche
  au démarrage « could not find a field to use to iterate over rows » ; seules ses migrations
  automatiques de rotation de clé sont désactivées pour ce modèle, le chiffrement de `payload` à
  l'écriture et le déchiffrement à la lecture fonctionnent.
- **Aucun SQL brut** : « un seul actif » par colonne `@unique` nullable (`activeOrgId`, `activeKey`,
  `activeSessionId`) ; bail et écriture d'historique par `updateMany` conditionné (`docs/plan/07 §4`).
- Politique de l'org : `activeModules.aiConfig.runtime` (`docs/plan/07 §6`), normalisée dans
  `src/services/ai/orgAiConfig.ts` (lecture tolérante : absent = désactivé).

## 4. Routes

### 4.1 Utilisateur (Keycloak, sous `authMiddleware`)

| Route | Garde | Lot | Spec |
|---|---|---|---|
| `GET /api/ai/ticket-keys` | **publique** | L02 | 02 §7 |
| `GET /api/orgs/:orgId/ai/runtime` | membre | L02 | runtime de l'org : `runtimeId`, `url`, `fingerprint`, `certificate`, `online`, `lastSeenAt`, politique |
| `POST /api/orgs/:orgId/ai/runtime` | propriétaire ou `ORG_AI` | L02 | dépôt du certificat signé côté client (01 §7) ; `409 runtime_exists` |
| `DELETE /api/orgs/:orgId/ai/runtime` | propriétaire ou `ORG_AI` | L02/L03 | désappairage (01 §9) |
| `POST /api/orgs/:orgId/ai/gateway-ticket` | membre, fournisseur `gateway` activé | L02 | ticket `sgt1` (02 §4) |
| `POST /api/orgs/:orgId/ai/runtime/delegations` | membre autorisé par la politique | L03 | dépôt d'une délégation (03 §7.1) |
| `GET /api/orgs/:orgId/ai/runtime/delegations/current` | membre | L03 | état de sa délégation (id, `exp`, statut, nombre d'entrées) |
| `GET /api/orgs/:orgId/ai/runtime/delegations/current/missing` | membre | L03 | clés manquantes (P11, 03 §7.2) |
| `POST /api/orgs/:orgId/ai/runtime/delegations/:delegationId/entries` | propriétaire de la délégation | L03 | ajout d'entrées |
| `DELETE /api/orgs/:orgId/ai/runtime/delegations/current` | membre | L03 | révocation par l'utilisateur |
| `DELETE /api/orgs/:orgId/ai/runtime/delegations/:delegationId` | propriétaire ou `ORG_AI` | L03 | révocation par un admin |
| `GET /api/orgs/:orgId/ai/runtime/delegations/:delegationId/mandate` | membre | L03 | mandat public pour vérifier les clés `rt1` (03 §10) |
| `GET /api/orgs/:orgId/ai/sessions/:sessionId/key` | propriétaire | L03 | `CK` scellée (03 §6.2) |
| `POST /api/orgs/:orgId/ai/sessions/:sessionId/switch-to-runtime` | propriétaire | L03 | bascule (04 §5) |
| `POST /api/orgs/:orgId/ai/sessions/:sessionId/switch-to-local` | propriétaire | L03 | retour (04 §5, 08 §3) |
| `POST /api/orgs/:orgId/ai/sessions/:sessionId/runtime-ticket` | propriétaire, autorisation active | L02/L03 | ticket `srt1` (02 §3) |
| `POST /api/orgs/:orgId/ai/sessions/:sessionId/inbox` | propriétaire | L03 | dépôt d'un message / décision quand le runtime n'est pas joignable (05 §6.2) |

Routes existantes modifiées (`src/routes/aiSessions.ts`) :

- `GET /` et `GET /:sessionId` renvoient aussi `regime`, `status`, `runtimeId`, `rev`,
  `lastErrorCode`, `awaitingKey` ;
- `PATCH /:sessionId` : garde `encryptionScheme` étendue (`null → *`, `gateway-aes-gcm-v1 →
  conv-gcm1-v1` par la bascule seulement ; jamais de retour) ; en régime `runtime`, refus de
  `messages`, `status`, `pendingToolCall` (`409 runtime_owned`) ;
- `DELETE /:sessionId` en régime `runtime` : révoque d'abord l'autorisation et clôt le bail.

### 4.2 Runtime (canal interne, `/api/runtime/v1`, hors `authMiddleware`)

Liste **fermée** dans `docs/plan/04-canal-interne.md §4` (enregistrement, flux de notifications
WebSocket, délégations, clés de signature des utilisateurs, conversations, bail, historique, boîte de
réception, outils, push, ticket `sgt1`, données E2EE de l'org dans le périmètre). Toute route
ajoutée plus tard (L14/L15) est d'abord ajoutée à ce document.

Vérification de chaque requête (`docs/plan/04 §2.3`, `§3.2`) : en-têtes, fenêtre ±60 s, runtime actif,
signature Ed25519 avec la clé enregistrée, nonce non rejoué, puis autorisation de session (second
verrou) **avant** toute lecture. Modèle à suivre : `src/cdn/internalAuth.ts`, mais **asymétrique**
(clé publique du runtime) et avec domaine, nonce et `x-synco-auth`.

### 4.3 Évènements socket (vers les utilisateurs)

- `ai:runtime-changed` (room de l'org) : appairage, désappairage, présence.
- `ai:session-status` (room de l'utilisateur) : `{ orgId, sessionId, status, lastErrorCode }` quand
  l'API change l'état sans worker (dépôt dans la boîte, annulation, délai dépassé).
- Les évènements existants de création de clé (`thread:created`, clés d'espace) servent à la synchro
  P11 côté client : pas de changement.

## 5. Services et fichiers prévus (indicatifs)

> **Remplacé pour les chemins** par la section « Répartition L02 / L03 » (§9), qui fait foi depuis le
> socle L02-03 : le tableau ci-dessous reste une aide à la lecture des responsabilités.

| Fichier | Contenu | Lot |
|---|---|---|
| `src/aiRuntime/runtimeConfig.ts` | clés et `kid` des tickets IA | L02 |
| `src/aiRuntime/runtimeTickets.ts` (+ test, vecteurs) | `signRuntimeTicket`, `signGatewayTicket` (modèle `cdnTickets.ts`) | L02 |
| `src/aiRuntime/runtimeRequestAuth.ts` (+ test, vecteurs) | vérification des requêtes signées, cache de nonces | L02 |
| `src/aiRuntime/runtimeRegistry.ts`, `src/routes/aiRuntime.ts` | appairage, désappairage, présence | L02 |
| `src/aiRuntime/runtimeStream.ts` | WebSocket `/api/runtime/v1/stream` (`ws`), notifications | L02 |
| `src/aiRuntime/delegations.ts` | dépôt, entrées, clés manquantes, révocations | L03 |
| `src/aiRuntime/sessionAuthorization.ts` | création, second verrou | L03 |
| `src/aiRuntime/conversationLease.ts` | bail, écriture conditionnée de l'historique | L03 |
| `src/routes/runtimeInternal.ts` | routeur `/api/runtime/v1` | L02 (socle) / L03 (routes de conversation) |
| `src/services/membershipRevocation.ts` | révoquer délégations et autorisations au départ de l'org ; retirer les entrées des salons/espaces perdus | L03 |
| tâche périodique (comme `cdnMaintenance.ts`) | expirations, délais d'attente (`docs/plan/08 §2`, `09 §3`), purge de la boîte | L03 |

Les outils `server` exécutés pour le runtime passent par **le même** `toolRegistry` et les mêmes
services que `POST /ai/tools/:name/execute` (`aiChat.ts:254`) : mêmes permissions que l'utilisateur.

## 6. Sécurité (rappels propres à l'API)

- L'API ne signe rien au nom d'un admin ou d'un utilisateur ; elle **n'est pas** une autorité sur les
  clés : sa validation des certificats et délégations est une validation de forme. Ne jamais
  présenter le contrôle du rôle d'admin côté API comme suffisant (le client épingle et fait le défi).
- `creatorId` d'une clé créée par le runtime = `rt1:<delegationId>`, **toujours** dérivé de
  l'autorisation, jamais du corps.
- `kind` d'entrée de délégation en liste blanche (`thread`, `space`, `conv`) ; refus de tout le reste
  (DM, support, `ai`, `org`, compte, identité).
- Aucune route du runtime ne touche aux DM, au support, ni à une autre org.
- Journaux : jamais de corps du canal interne, d'enveloppe, d'entrée, de valeur `gcm1:`, d'argument ou
  de résultat d'outil, de ticket (`docs/plan/04 §7`).

## 7. Tests attendus (invariants)

Repris de `docs/plan/00-vue-ensemble.md §4` pour la part de l'API :

- vecteurs partagés `tickets-runtime.json`, `tickets-gateway.json`, `internal-requests.json`
  (`docs/plan/vectors/README.md §2`), rejoués par `bun test` ;
- ticket CDN présenté comme ticket runtime → refusé ; ticket d'une autre org / d'un autre runtime →
  refusé (L02) ;
- requête interne non signée, rejouée, hors fenêtre → refusée (L02) ;
- non-admin ne peut pas appairer ; membre d'une autre org ne peut pas lire le certificat (L02) ;
- le runtime ne lit rien hors de l'org de la délégation, ni DM, ni autre utilisateur ; autorisation
  expirée ou révoquée → tout bloqué ; deux baux impossibles (`leaseEpoch`) ; un membre ne peut pas
  basculer la conversation d'un autre ; `encryptionScheme` ne régresse pas (L03) ;
- non-régression : anciennes conversations `server`, `gateway` et `client` chargées et continuées comme
  avant (`aiSessionsE2ee.test.ts`, L03).

## 8. Décisions ouvertes qui touchent l'API (porte A)

- **D1** : clés API des fournisseurs pour le runtime. Recommandé : dans la configuration du runtime →
  pas de route `llm-credentials`, `aiProviderKeys` jamais lu pour le mode runtime.
- **D4** : `maxDelegationDays` (recommandé 7 j, admin de 1 h à 30 j).
- **D5** : `toolPolicy` dans `aiConfig.runtime`.
- **D6** : `aiConfig.runtime.limits` (valeurs de `docs/plan/09 §2`).
- **D7** : régime `server` conservé (recommandé).
- **D10** : pas de relais du flux par l'API en v1 (recommandé) ; la boîte de réception et la lecture
  de l'historique couvrent le mode dégradé.
- Questions nouvelles Q1–Q10 : `docs/plan/00-vue-ensemble.md §6` (notamment Q1 : clé par
  conversation au lieu de déléguer `AiSessionKey` ; Q2 : statut d'admin attesté par l'API seule).

## 9. Répartition L02 / L03

Socle commun posé par le lot « L02-03 socle » (branche `syncoai/L02-03-socle`) pour que L02 et L03
travaillent **en parallèle sans jamais modifier les mêmes fichiers**. Règle : un fichier « gelé » ne
bouge plus jusqu'à l'intégration de L02 et L03 ; s'il faut le changer, on s'arrête et on remonte à
l'orchestrateur. Un fichier « L02 » ou « L03 » n'est modifié que par ce lot ; l'autre lot peut
l'**importer** (signatures gelées quand c'est indiqué), jamais l'éditer.

### 9.1 Tableau de propriété

| Fichier | Propriétaire | Contenu / règle |
|---|---|---|
| `prisma/schema.prisma` | **gelé (socle)** | Modèles et extensions de `docs/plan/07` complets. Application : `prisma db push` sur une base désignée par l'utilisateur (non exécuté par le socle). |
| `src/index.ts` | **gelé (socle)** | Appelle `mountAiRuntimeBeforeAuth(app)`, `mountAiRuntimeUserRoutes(app)`, `attachRuntimeStream(server)`, `startAiRuntimeMaintenance()` ; limiteur `/api` sans `/runtime/v1/`. |
| `src/routes/aiRuntimeMounts.ts` | **gelé (socle)** | Préfixes et ordre de montage de toutes les routes de la refonte. |
| `src/routes/aiRuntimeMounts.test.ts` | **gelé (socle)** | Reconstruit l'ordre réel de `index.ts` : aucune route existante masquée, chaque route prévue atteint son lot, canal fermé. |
| `src/routes/runtimeInternal/index.ts` | **gelé (socle)** | Composition du canal : `runtimeChannelGuards` → routeurs des lots → `404 not_found`. |
| `src/services/aiRuntime/runtimeAuthContract.ts` | **gelé (socle)** | En-têtes, constantes, codes d'erreur (04 §8), `RuntimeRequestContext`, `SessionAuthorizationContext`, `getRuntimeContext`, `getSessionAuthorization`, `sendRuntimeError`. |
| `src/services/aiRuntime/runtimeStreamEvents.ts` | **gelé (socle)** | Types des trames du flux de notifications (04 §6). |
| `src/services/aiRuntime/runtimePolicyContract.ts` | **gelé (socle)** | `OrgRuntimePolicy` normalisée (07 §6), défauts de 09. |
| `src/services/aiRuntime/runtimeAuth.ts` | **L02** (signatures gelées) | Implémente `requireRuntimeSignature`, `requireSessionAuthorization` (second verrou 04 §3.2), `runtimeChannelGuards` (limiteurs, module IA, org bannie). Garde `export * from './runtimeAuthContract.js'`. |
| `src/services/aiRuntime/runtimeAuth.test.ts` | **L02** | Le test « fermé par défaut » du socle est à **remplacer** par les tests réels (vecteurs `internal-requests.json`, rejeu, fenêtre, second verrou). |
| `src/services/aiRuntime/runtimeStream.ts` | **L02** (signatures gelées) | `attachRuntimeStream(server)`, `notifyRuntime(runtimeId, event)`, `isRuntimeOnline(runtimeId)`. |
| `src/services/aiRuntime/runtimePolicy.ts` | **L02** (signature gelée) | `readOrgRuntimePolicy(aiConfig)` : forme stockée, lecture tolérante, bornes D4. |
| `src/services/ai/orgAiConfig.ts` (+ test) | **L02** | `normalizeAiConfig` doit conserver la sous-clé `runtime` (aujourd'hui elle serait perdue à l'enregistrement de la config). |
| `src/routes/aiRuntimeAdmin.ts` | **L02** | `GET/POST/DELETE /api/orgs/:orgId/ai/runtime` (désappairage : transaction complète de 01 §9, délégations, autorisations et conversations comprises). |
| `src/routes/aiRuntimeTickets.ts` | **L02** | `POST …/ai/gateway-ticket`, `POST …/ai/sessions/:sessionId/runtime-ticket`, `aiTicketKeysRouter` (`GET /api/ai/ticket-keys`, public). |
| `src/routes/runtimeInternal/runtime.ts` | **L02** | `register`, `unpair`, `stream` (hors mise à niveau), `llm-policy`, `metrics`, `tickets/llm`. |
| Nouveaux fichiers de L02 (`src/services/aiRuntime/runtimeConfig.ts`, `runtimeTickets.ts`, `runtimeRegistry.ts`, tests, vecteurs) | **L02** | Libres, sous `src/services/aiRuntime/`. |
| `.env.example` | **L02** | Variables `AI_TICKET_*` (§2). |
| `src/routes/aiRuntimeSessions.ts` | **L03** | `GET …/sessions/:sessionId/key`, `switch-to-runtime`, `switch-to-local`, `inbox`. |
| `src/routes/aiRuntimeDelegations.ts` | **L03** | `/api/orgs/:orgId/ai/runtime/delegations/…` (déclarer `/current…` avant `/:delegationId…`). |
| `src/routes/runtimeInternal/delegations.ts` | **L03** | `delegations…`, `users/:userId/sign-key`. |
| `src/routes/runtimeInternal/conversations.ts` | **L03** | `conversations…` (bail, historique, statut, boîte, outils, push). |
| `src/routes/runtimeInternal/e2ee.ts` | **L03** | `e2ee/…` (périmètre de la délégation). |
| `src/services/aiRuntime/runtimeMaintenance.ts` | **L03** (signature gelée) | `startAiRuntimeMaintenance()` : expirations, délais d'attente, purge. |
| `src/routes/aiSessions.ts`, `src/routes/aiSessionsE2ee.test.ts` | **L03** | Champs renvoyés, garde `encryptionScheme`, `409 runtime_owned`, suppression en régime runtime. |
| `src/routes/aiChat.ts`, `src/services/aiChatSessionsService.ts` (+ test), `src/services/ai/types.ts`, `src/services/ai/aiTurnRunner.ts` | **L03** | Seul L03 y touche (exécution d'outils partagée avec le canal, régime). L02 réimplémente ses contrôles de config via `orgAiConfig.ts`. |
| `src/services/membershipRevocation.ts` | **L03** | Départ d'un membre : délégations, autorisations, entrées. |
| Nouveaux fichiers de L03 (`src/services/aiRuntime/delegations.ts`, `sessionAuthorization.ts` — création à la bascule —, `conversationLease.ts`, tests) | **L03** | Libres, sous `src/services/aiRuntime/`. |
| `src/websocket/**`, `src/services/notificationService.ts`, `fcmService.ts`, `apnsService.ts`, `src/cdn/**` | **ni l'un ni l'autre** | Importés tels quels. Un besoin de modification remonte à l'orchestrateur. |

### 9.2 Contrat d'authentification du canal (à consommer tel quel)

Importer depuis `@/services/aiRuntime/runtimeAuth.js` :

- `requireRuntimeSignature: RequestHandler` — monté pour tout `/api/runtime/v1` via
  `runtimeChannelGuards: RequestHandler[]` (composition gelée) ; pose `req.runtime`.
- `requireSessionAuthorization: RequestHandler` — à ajouter **au niveau de chaque route S+A**
  (`router.post('/conversations/:sessionId/status', requireSessionAuthorization, handler)`) ; pose
  `req.runtimeSession` ; contrôle `:sessionId` s'il est dans la route.
- `getRuntimeContext(req): RuntimeRequestContext` → `{ runtimeId, orgId, bodyBytes, body }`.
  **Le corps est `body: unknown`** (JSON analysé depuis les octets signés, à valider par la route) ;
  `req.body` n'est pas rempli sur ce canal.
- `getSessionAuthorization(req): SessionAuthorizationContext` →
  `{ authId, userId, orgId, sessionId, runtimeId, delegationId, expiresAt }`, tout issu de la base.
- `sendRuntimeError(res, code)` et `RUNTIME_CHANNEL_ERROR_STATUS` : réponses `{ "error": "<code>" }`.

État socle : les deux middlewares répondent `503 { "error": "runtime_disabled" }`. Tant que L02 n'a pas
intégré, L03 teste ses routes en montant son routeur derrière un garde de test qui pose
`req.runtime` / `req.runtimeSession` (les tests du second verrou lui-même sont ceux de L02 ; les
tests d'accès de bout en bout de L03 se rejouent à l'intégration).

### 9.3 Règles de montage

- Les nouveaux routeurs utilisateur sont montés **après** `aiSessionsRouter`, `aiSessionKeyRouter` et
  `aiChatRouter` : ils ne peuvent pas masquer une route existante ; en contrepartie les gardes
  `router.use()` existantes s'appliquent aussi à eux (appartenance à l'org pour tout `/ai`, plus
  `features` contient `ai` pour `/ai/sessions/…`).
- Entre nouveaux routeurs : préfixe le plus long d'abord (`/ai/sessions/:sessionId`,
  `/ai/runtime/delegations`, `/ai/runtime`, `/ai`). **Aucun `router.use()` qui répond** dans un
  routeur de L02/L03 : gardes au niveau des routes.
- `aiLimiter` (30 / min par utilisateur) couvre toutes les routes utilisateur `/ai/…`, y compris
  celles de la refonte : à revoir par L03 si la synchro P11 (`entries`) le dépasse — c'est un
  changement de `index.ts`, donc à remonter.
- Le canal `/api/runtime/v1` est monté avant `express.urlencoded`/`express.json` et avant
  `authMiddleware` ; le limiteur global `/api` l'ignore : **L02 doit** mettre ses propres limiteurs
  (échecs par IP avant signature, débit par `runtimeId`, 09 §4) dans `runtimeChannelGuards`.
- Journaux : `morgan` journalise le chemin réel (identifiants compris) des requêtes du canal ; 04 §7
  demande le gabarit. À traiter à l'intégration (modification de `index.ts`).

## 10. L02 — implémenté (registre, appairage, tickets, canal interne)

Section propre au lot L02 (branche `syncoai/L02-registre-tickets`). Ce qui suit complète §2, §4.1,
§4.2 et §9.2 sans les modifier.

### 10.1 Configuration (complète §2)

`AI_TICKET_PRIVATE_KEY(_FILE)` + `AI_TICKET_KID` : les deux ou aucune. Aucune → module désactivé
(`503 runtime_disabled` sur le canal, les routes utilisateur de L02 et `GET /api/ai/ticket-keys`) ;
partielle ou invalide → démarrage refusé (validée par `attachRuntimeStream`). Rotation :
`AI_TICKET_NEXT_PUBLIC_KEYS` (clé publiée d'avance) et `AI_TICKET_PREVIOUS_PUBLIC_KEYS` (ancienne clé),
format `kid=clé_b64u,…` ; procédure dans `.env.example`.

### 10.2 Ce que consomment L03, L10, L11

| Export / route | Forme |
|---|---|
| `requireRuntimeSignature`, `requireSessionAuthorization`, `runtimeChannelGuards` (`runtimeAuth.ts`) | Signatures gelées inchangées. `runtimeChannelGuards` = limiteur d'échecs par IP (60 / min) → `requireRuntimeSignature` : en-têtes, horloge, runtime actif (en cache 5 s) AVANT toute lecture du corps ; lectures de corps non authentifiées ≤ 8 simultanées par IP et ≤ 30 s ; signature ; débit par runtime (50 / s, rafale 200) AVANT l'anti-rejeu ; anti-rejeu par runtime sans éviction (plein → `429 rt_rate_limited`) ; module IA + org bannie (`ai_disabled`) ; si `x-synco-auth` est présent, second verrou sur toute route (étape 6). |
| `checkSessionAuthorization(deps, runtime, authId, routeSessionId)` | Second verrou réutilisable hors Express. |
| `createRuntimeChannelAuth(deps)` | Fabrique pour les tests (store en mémoire, horloge). |
| `notifyRuntime`, `isRuntimeOnline` (`runtimeStream.ts`) | Gelées. En plus : `getRuntimePresence`, `disconnectUnpairedRuntime`, `createRuntimeStreamHub`. |
| `readOrgRuntimePolicy(aiConfig)` (`runtimePolicy.ts`) | Gelée. En plus : `isRuntimeAllowedForUser(policy, userId)`, `normalizeStoredRuntimePolicy`, forme stockée documentée en tête du fichier (`members: "all" \| "list"` + `memberIds`). |
| `RuntimeStore` / `prismaRuntimeStore` / `MemoryRuntimeStore` (`runtimeStore*.ts`) | Accès aux données de L02 ; Prisma chargé paresseusement. `unpairRuntime` = transaction de 01 §9. |
| `issueRuntimeTicket`, `issueGatewayTicket`, `verifyAiTicket` (`runtimeTickets.ts`) | Émission ; vérificateur de référence de 02 §5. |
| `socketRuntimeEvents` (`runtimeEvents.ts`) | `ai:runtime-changed` `{ orgId, runtimeId, change, online }`, `ai:session-status` `{ orgId, sessionId, status, lastErrorCode }`. |

Routes et codes (réponses d'erreur `{ "error": "<code>" }`) :

- `GET /api/orgs/:orgId/ai/runtime` (membre) → `{ runtime: null | { runtimeId, url, fingerprint, certificate, certSerial, online, lastSeenAt, registeredAt, pairedAt, pairedById, softwareVersion, signer: { adminId, isAdmin }, workers, metrics }, policy, allowedForMe }` ; `403 forbidden`.
- `POST /api/orgs/:orgId/ai/runtime` (propriétaire ou `ORG_AI`) corps `{ certificate }` (01 §6.2) → `201` (`200` + `recertified: true` si mêmes clés et `serial` plus grand) ; `400 cert_invalid`, `403 forbidden`, `403 ai_disabled`, `409 runtime_exists`, `409 runtime_already_paired`.
- `DELETE /api/orgs/:orgId/ai/runtime` (propriétaire ou `ORG_AI`) → `{ ok, runtimeId, sessions }` ; `404 runtime_not_found`.
- `POST /api/orgs/:orgId/ai/gateway-ticket` → `{ ticket, expiresAt, url }` ; `409 gateway_not_configured`.
- `POST /api/orgs/:orgId/ai/sessions/:sessionId/runtime-ticket` → `{ ticket, expiresAt, url }` ; `403 runtime_not_allowed`, `404 session_not_found`, `409 not_runtime`, `409 runtime_unavailable`, `409 authorization_inactive`.
- `GET /api/ai/ticket-keys` → `{ v: 1, keys }`.
- Canal : `POST /register`, `POST /unpair`, `GET /stream` (426 sans Upgrade), `GET /llm-policy`, `POST /metrics` (`{ workers, queued, version? }`, ≤ 1 / min), `POST /tickets/llm` (S+A, `409 gateway_not_configured`).

### 10.3 Précisions de comportement

- **Refus du flux WebSocket** : poignée de main puis fermeture `4000 + statut HTTP`, raison = code
  (`4401 rt_sig_invalid`, `4404 rt_unknown`…), comme le WebSocket client (05 §7) : sous Bun, une
  réponse HTTP écrite sur la socket d'une mise à niveau `node:http` n'est jamais acheminée.
  Fermetures en cours de connexion : `4409 replaced`, `4408 pong_timeout`, `4401 rt_revoked`,
  `1008 invalid_frame`.
- **Routes S+A (règle pour L03, relecture M2)** : l'identifiant de session se lit **uniquement** dans
  `getSessionAuthorization(req).sessionId`, jamais dans le chemin ni le corps. Le paramètre de chemin,
  s'il existe, s'appelle `:sessionId` ; `requireSessionAuthorization` refuse (`403 out_of_scope`) une
  route dont le paramètre de conversation porte un autre nom (`id`, `conversationId`, `convId`…) ou un
  chemin `/conversations/<x>` sans `:sessionId` (`routeSessionScope`).
- **Réappairage** : seulement même org et mêmes trois clés (`409 runtime_id_conflict` sinon : nouveau
  `runtimeId` obligatoire) ; le désappairage purge toutes les entrées (thread, space, conv) du runtime.
- **Flux** : limiteur d'échecs par adresse client dérivée comme Express (`TRUST_PROXY_HOPS`), fermeture
  `4403 ai_disabled` si le module IA est coupé ou l'org bannie (vérifié à chaque ping).
- **`aiLimiter`** : compteur séparé de 120 / min / utilisateur pour les routes utilisateur du mode
  runtime (`runtimeHttpPolicy.ts`). Le limiteur global `/api` (300 / 15 min / IP) reste inchangé.
- **Journaux** : morgan journalise le gabarit (`/api/runtime/v1/conversations/:id/…`).
- **Vecteurs** : `tests/vectors/ai-runtime/` (générateur `generate.ts`, JSON commités, rejoués par
  `vectors.test.ts`) ; à copier dans `synco_ai_runtime` pour L04/L05.

### 10.4 Risques connus (relecture M3, non corrigés en v1)

- `409 runtime_already_paired` / `runtime_id_conflict` révèle à un admin d'une org quelconque qu'un
  `runtimeId` est (ou a été) appairé ailleurs. Le `runtimeId` n'est pas secret (servi aux membres de
  son org) ; l'information est jugée faible.
- L'appairage ne prouve pas à l'API la possession de la clé `sig` : le défi de possession (01 §5) porte
  sur `kex` et `csk` et c'est le client de l'admin qui le vérifie. Un certificat portant la clé `sig`
  d'un autre runtime ne donne rien sans sa clé privée (aucune requête signée possible), mais il occupe
  l'emplacement « runtime actif » de l'org jusqu'au désappairage par un admin.
- Cache anti-rejeu, présence, métriques et cache de `findRuntime` (5 s) sont propres à l'instance :
  un déploiement multi-instance devra les partager.


## 11. L03 — Conversations v2, délégations, autorisations (réalisé)

> Section propre à L03 (branche `syncoai/L03-conversations-v2`). Formats : `docs/plan/03`, `04`, `05 §6`,
> `07`, `08` font foi ; ici, ce que l'API fait réellement et les écarts.

### 11.1 Fichiers

| Fichier | Contenu |
|---|---|
| `src/services/aiRuntime/conversationValidation.ts` | Formats (00 §3.2), `gcm1:`, historique chiffré (`StoredMessage` dont tout champ de contenu est `gcm1:`), liste blanche des entrées, trames de boîte |
| `src/services/aiRuntime/conversationState.ts` | Règles pures : `encryptionScheme`, bascule, transitions « API au dépôt » (08 §2), PATCH historique, refus du régime server |
| `src/services/aiRuntime/conversationLifecycle.ts` | Bascule, sortie du régime runtime (`exitRuntimeRegime`), boîte, journal + `ai:session-status` |
| `src/services/aiRuntime/conversationLease.ts` | Contrôle métier S+A (`loadAuthorizedConversation`), bail, historique, statut, boîte, conversations en attente |
| `src/services/aiRuntime/conversationE2ee.ts`, `conversationTools.ts` | Données E2EE dans le périmètre ; outils `server` |
| `src/services/aiRuntime/delegationService.ts` | Dépôt, entrées, clés manquantes, révocations, mandat, perte d'accès |
| `src/services/aiRuntime/runtimeMaintenance.ts` | Tâche de 60 s (expirations, délais de 7 j, purge) |
| `src/services/aiRuntime/conversationDeps.ts` | Dépendances paresseuses (Prisma, sockets, push, code de L02) : modules importables sans base |
| `src/services/aiRuntime/conversationTestkit.ts`, `conversationTestApp.ts`, `conversationFixtures.ts` | Base Prisma en mémoire et applications de test (pas des fichiers de test) |
| Routes | `aiRuntimeDelegations.ts`, `aiRuntimeSessions.ts`, `runtimeInternal/{delegations,conversations,e2ee}.ts`, `aiSessions.ts`, `aiChat.ts`, `membershipRevocation.ts` |

### 11.2 Routes utilisateur (réponses)

| Route | Succès | Erreurs (`{ error }`) |
|---|---|---|
| `POST …/ai/runtime/delegations` | 201 `DelegationView` = `{ delegationId, runtimeId, scope, iat, exp, status, runtimeStatus, entryCount }` | `delegation_invalid` 400, `delegation_entry_forbidden` 403, `delegation_not_allowed` 403, `runtime_unavailable` 409, `ai_disabled` 403, `forbidden` 403, `rate_limited` 429 (10/h) |
| `GET …/delegations/current` | 200 `{ delegation: DelegationView \| null }` | `forbidden` |
| `GET …/delegations/current/missing` | 200 `[{ kind, ref, version }]` | `not_found` 404 (pas de délégation active → en créer une) |
| `DELETE …/delegations/current` | 200 `{ revoked: string[] }` | |
| `POST …/delegations/:id/entries` `{ entries }` (≤ 500) | 201 `{ added }` (doublons ignorés) | idem dépôt, `not_found`, `delegation_expired`/`revoked`, `rate_limited` (3 / 15 s) |
| `DELETE …/delegations` (propriétaire ou `ORG_AI`) | 200 `{ revoked: string[] }` (toutes les délégations actives de l'org) | `forbidden` |
| `DELETE …/delegations/:id` (propriétaire ou `ORG_AI`) | 200 `{ revoked: boolean }` | `forbidden`, `not_found` |
| `GET …/delegations/:id/mandate` | 200 `{ delegationId, userId, orgId, runtimeId, scope, iat, exp, wrapHash, signature, certificate }` | `not_found` |
| `GET …/ai/sessions/:id/key` | 200 `{ encryptedKey, version, creatorId, commitment, signature }` | `not_found` |
| `POST …/sessions/:id/switch-to-runtime` | 200 `{ sessionId, regime, status: 'idle', rev, runtimeId, authId, encryptionScheme, expiresAt }` | `invalid_body`, `not_found`, `already_runtime`, `session_busy`, `encryption_scheme_conflict`, `rev_conflict`, `runtime_unavailable`, `delegation_*`, `ai_disabled` |
| `POST …/sessions/:id/switch-to-local` | 200 `{ sessionId, regime: 'client', status: 'idle' }` | `not_found`, `not_runtime` |
| `POST …/sessions/:id/inbox` (trame 05 §6.2 `{ t, … }`) | 201 nouveau / 200 doublon `{ id, status }` | `invalid_body`, `not_found`, `not_runtime`, `inbox_full` 429, `rate_limited` 429 |

Routes historiques : `GET /ai/sessions` ajoute `regime`, `status`, `runtimeId`, `rev`, `lastErrorCode`,
`awaitingKey`, `statusChangedAt` ; `PATCH` en régime runtime → 409 `runtime_owned` pour `messages`, `status`,
`pendingToolCall` ; `POST /ai/chat` et `/chat/:id/tool-result` → 409 `runtime_owned` pour une conversation
runtime ou `conv-gcm1-v1` ; `POST /ai/sessions` refuse un schéma inconnu et `regime: 'runtime'`.

### 11.3 Canal interne (L03)

Formes de 04 §4. Précisions : `GET /delegations/:id/entries` → `{ entries, next }` (`next` = curseur ou
`null`) ; `GET /conversations/:id/inbox` → `{ items: [{ id, kind, source, createdAt, payload }] }`
(`payload` = trame sans `t`) ; `POST …/lease` corps vide = prise, `{ leaseEpoch }` = renouvellement ;
`POST …/tools/:name/execute` → 200 `{ ok: true, data }` ou `{ ok: false, status, message }` (erreur métier
destinée au modèle), outil inconnu ou `client` → 404 `not_found` ; `POST …/push` → 202 ; `GET
/e2ee/members/keys` → `{ members: [{ userId, publicKey, publicSignKey }] }`.

Chaque route S+A : second verrou de L02, PUIS `loadAuthorizedConversation` (autorisation non révoquée et
non expirée, délégation `active` et non expirée, utilisateur membre, conversation du même utilisateur,
org et runtime, régime runtime, `:sessionId` = celle de l'autorisation) avant toute lecture.

### 11.4 Écarts et extensions (à reporter dans `docs/plan/` si retenus)

- `PUT …/transcript` et `POST …/status` acceptent `awaitingKey` (`"<kind>:<ref>"`, obligatoire avec
  `awaiting_key`) — 04 §4.2 ne dit pas comment le runtime le transmet ; `transcript` accepte aussi `error`.
- `GET /conversations?state=pending` inclut aussi `idle` avec des messages non consommés (filet contre la
  course dépôt/fin de tour) ; une fin de tour `idle` avec un message en boîte est remise en `queued` par l'API.
- Un dépôt de boîte par l'API réveille toujours le runtime (sauf `cancelled`).
- `cancel` sur `queued`/`awaiting_*` passe en `cancelled` sans consommer les éléments (le worker décide).
- Les push des transitions écrites par le runtime passent par `POST …/push` (le runtime décide) ; l'API
  pousse elle-même les seules transitions qu'elle écrit (délais dépassés).
- Raisons de révocation d'autorisation ajoutées : `delegation_expired`, `session_deleted`.
- Une délégation remplacée, révoquée ou expirée perd ses entrées en base (inutilisables).
- **Outils (04 §5, à reporter)** : `POST /conversations/:sessionId/tools/:name/execute` exige désormais le
  corps `{ leaseEpoch, args? }` ; l'exécution est refusée `409 lease_conflict` si le worker ne détient plus le
  bail courant (autre `leaseEpoch`, bail expiré ou repris), et `403 tool_denied_by_policy` si
  `aiConfig.runtime.toolPolicy[name] === 'deny'` (D5 appliquée aussi par l'API, sans exécution). `ask`
  reste du ressort du worker (l'API ne voit pas la décision de l'utilisateur).
- **PATCH historique** (`aiSessions.ts`) : écrit par `updateMany` conditionné (schéma inchangé depuis la
  lecture ; hors régime runtime dès qu'il touche `messages`/`status`/`pendingToolCall`), `rev` incrémentée
  sur toute écriture d'état ; perdant d'une course → `409 runtime_owned` ou `409 session_conflict`. Une
  conversation `conv-gcm1-v1` refuse le clair (`messages`, `title`) au POST comme au PATCH.
- **Identifiant de session sur le canal** : les routes S+A de L03 ne décident jamais d'un accès à partir
  du chemin ; elles utilisent `getSessionAuthorization(req).sessionId` (relu en base). Le paramètre de
  chemin s'appelle partout exactement `sessionId` (`/conversations/:sessionId/…`) et sert seulement à
  REFUSER (`out_of_scope`) s'il diffère ; les routes `e2ee/*` et `delegations/:delegationId/entries` n'en
  ont pas. Toutes les routes servant des données par runtime filtrent aussi par `orgId` du runtime.
- **M2 — FAIT par L03b (§12.3)** — texte d'origine conservé ci-dessous pour mémoire :
  - `enabled`, `allowedMembers`, org bannie, module IA : vérifiés au dépôt et à la bascule (L03) puis à
    chaque requête du canal par le second verrou et les gardes de L02 (`runtimeChannelGuards`). Mais
    **aucune révocation** n'est déclenchée quand un admin retire un membre de `allowedMembers`, désactive
    le mode runtime ou le module IA, ou quand l'org est bannie : les délégations restent `active` (inutilisables
    côté canal, mais encore listées par `GET /delegations` pour le runtime et `current` pour le client).
  - À faire : à l'enregistrement de `aiConfig.runtime` (`orgs.ts`, PUT de la config IA, hors L02/L03 —
    ou dans `orgAiConfig.ts`, L02) appeler `revokeDelegations(ctx, { orgId, userId }, 'admin_revoked')`
    pour chaque membre sorti de `allowedMembers`, et `revokeDelegations(ctx, { orgId }, 'admin_revoked')`
    quand `enabled` ou `activeModules.ai` passe à faux ; au bannissement (`orgBanMiddleware`/admin), même
    appel. Proposition : l'orchestrateur l'attribue au lot d'intégration (fichier `orgs.ts` partagé), la
    fonction de L03 est prête. En attendant, une passe de maintenance pourrait comparer la politique et
    révoquer (non faite : la lecture de la politique est un stub de L02 tant qu'il n'est pas intégré).
- ~~**Non implémentées** : `POST /e2ee/threads`, `POST /e2ee/cdn/uploads` (la logique vit dans
  `threads.ts` / `cdnTransferRoutes.ts`, hors périmètre ; à extraire en service d'abord).~~ **FAIT par
  L03b (§12.2).**

## 12. L03b — Services partagés du runtime, révocations M2, canal de bout en bout (réalisé)

> Lot complémentaire (branche `syncoai/L03b-services-runtime`), créé après l'intégration de L02 et L03.
> `docs/plan/` fait foi ; ici, ce que l'API fait réellement et ce qu'il faut y reporter (§12.5).

### 12.1 Fichiers

| Fichier | Contenu |
|---|---|
| `src/services/threadCreationService.ts` (+ test) | `createThread(creator, target, body, deps?)` : logique de `POST /api/threads/org/:orgId` et `/space/:spaceId`, messages et statuts inchangés ; `creator.keyCreatorId` = `creatorId` des ThreadKey (l'appelant pour HTTP, `rt1:<delegationId>` pour le runtime). Base, permissions, socket injectables et paresseux. |
| `src/routes/threads.ts` | Les deux routes de création délèguent au service (rien d'autre ne change). |
| `src/services/aiRuntime/conversationE2ee.ts` | `createRuntimeThread`, `openRuntimeUpload`, schémas `runtimeCreateThreadSchema` / `runtimeUploadSchema`, `channelCodeForStatus`. |
| `src/services/aiRuntime/conversationTools.ts` | `checkToolGate(ctx, orgId, name, lease?)` : module IA, D5 `deny`, bail courant — partagé par `tools/:name/execute` et les deux routes d'écriture. |
| `src/services/aiRuntime/conversationDeps.ts` | Dépendances `createThread` (service ci-dessus) et `openUploadTransfer` (`openCreateTransfer` de `cdnTransfers.ts`, `TransferError` → statut). |
| `src/routes/runtimeInternal/e2ee.ts` | `POST /e2ee/threads`, `POST /e2ee/cdn/uploads`. |
| `src/services/aiRuntime/delegationService.ts` | `enforceOrgRuntimePolicy`, `sweepPolicyViolations`, raisons `PolicyRevokeReason`. |
| `src/services/aiRuntime/runtimePolicyEnforcement.ts` | `onOrgAiStateChanged(orgId)` : invalide le cache d'état IA du second verrou puis applique la politique. |
| `src/routes/orgs.ts`, `src/routes/admin.ts` | Appels à `onOrgAiStateChanged` (voir §12.3). |
| `src/services/aiRuntime/runtimeMaintenance.ts` | Passe `sweepPolicyViolations` (filet). |
| `src/services/aiRuntime/runtimeAuth.ts` | Correctif du second verrou (§12.4). |
| `src/services/aiRuntime/runtimeChannelE2eKit.ts` | `fakeDbRuntimeStore` (la base en mémoire de L03 vue comme `RuntimeStore` de L02), `runtimeKey`, `signedRequest`, `startProductionLikeChannel`. Pas un fichier de test. |
| `src/services/aiRuntime/conversationTestkit.ts`, `conversationTestApp.ts` | Modèle `category`, création imbriquée `e2eeKeys` ; `makeTestDeps` branche le VRAI service de création de salon et enregistre les envois CDN. |
| Tests | `threadCreationService.test.ts` (non-régression de l'extraction), `runtimeInternal/runtimeE2eeWrites.test.ts`, `runtimeInternal/runtimeChannelE2e.test.ts`, `aiRuntime/runtimePolicyEnforcement.test.ts`. |

### 12.2 Écritures E2EE du canal (04 §4.3)

Toutes **S+A** : second verrou de L02, puis `loadAuthorizedConversation` (L03), puis :

| Route | Corps (strict, tout champ inconnu → `400 invalid_body`) | Contrôles, dans l'ordre | Succès |
|---|---|---|---|
| `POST /e2ee/threads` | champs de `createThreadSchema` + `spaceId?` + **`leaseEpoch`** ; `commitment` (b64 de 32 octets) et `signature` (b64 de 64 octets, ECDSA P1363) ensemble ou absents | `checkToolGate('create_thread')` → `ai_disabled` / `tool_denied_by_policy` / `lease_conflict` ; `spaceId` d'une autre org ou inconnu → `out_of_scope` ; `createThread` (MÊME service que HTTP) avec `userId` de l'autorisation et `keyCreatorId = rt1:<delegationId de l'autorisation>` ; refus du service : 403 → `forbidden`, 404 → `not_found`, 400 → `invalid_body` | `201` + `Thread` (forme de `POST /api/threads/…`), `thread:created` émis comme pour HTTP |
| `POST /e2ee/cdn/uploads` | `leaseEpoch`, `orgId?`, `workspaceId`, `folderId?`, `fileName`, `size`, `partSize`, `mimeType?`, `encryptedFileKey`, `keyVersion`, `iv` | `orgId` ≠ org de l'autorisation → `out_of_scope` ; `checkToolGate('create_file')` ; espace d'une autre org/inconnu → `out_of_scope` ; `requireSpaceAccess` → `forbidden` ; entrée `space:<workspaceId>` version `keyVersion` absente de la délégation → `key_not_delegated` ; `openCreateTransfer(userId, { …, orgId })` (MÊME service que HTTP : UPLOAD, membre de l'espace, dossier de l'espace, module Fichiers, quota) ; `TransferError` 403 → `forbidden`, 404 → `not_found`, 429 → `rate_limited`, autre → `invalid_body` | `201` + `{ tid, fileId, cdnUrl, ticket, expiresAt, size, partSize, partCount }` |

- **Pourquoi bail et D5** : ces deux routes sont l'exécution des outils `create_thread` et `create_file`
  (catégorie `client` du registre : la cryptographie est faite par le worker, 03 §10 et 04 §4.3). Comme
  `tools/:name/execute`, seul le worker qui détient le bail courant fait agir l'utilisateur, et un outil
  `deny` n'agit jamais (`ask` reste du ressort du worker).
- **Entrée de délégation** : l'API ne peut pas l'écrire (il faut `DK`). Le runtime crée le salon, reçoit son
  id, puis appelle `POST /delegations/:delegationId/entries` (règle de L03 inchangée : seulement une
  ThreadKey de l'utilisateur dont `creatorId = rt1:<cette délégation>`). Testé de bout en bout.
- **Envoi CDN** : la logique était DÉJÀ un service (`openCreateTransfer`, `cdnTransfers.ts`) ; la route HTTP
  `cdnTransferRoutes.ts` n'a pas été modifiée. Le service exige base et CDN : les tests sans base le
  remplacent par un enregistreur (contrôles du canal testés), le service lui-même reste couvert par
  `src/cdn/cdnTransfers.test.ts` (base requise, recette).
- **Destinations du canal** : un espace (et un dossier facultatif) seulement, la destination de
  `create_file` ; jamais DM, support, message ni tâche (`invalid_body`).

### 12.3 M2 — révocations quand l'état IA de l'org ne permet plus une délégation

`enforceOrgRuntimePolicy(ctx, orgId)` (idempotente), appelée par `onOrgAiStateChanged(orgId)` qui invalide
d'abord le cache de 5 s de l'état IA lu par le second verrou (`invalidateOrgAiState`, jusqu'ici jamais
appelé) :

| État | Révocation (`revokedReason`, `delegation.revoked.reason`) |
|---|---|
| org bannie (`bannedAt`) | toutes les délégations actives de l'org : `org_banned` |
| module IA coupé (`features` sans `ai` ou `activeModules.ai !== true`) | toutes : `ai_disabled` |
| mode runtime désactivé (`aiConfig.runtime` absent ou `enabled: false`) | toutes : `runtime_disabled` |
| membre absent de `allowedMembers` (`members: "list"`) | les siennes : `member_not_allowed` |

Effets (ceux de `revokeDelegations`) : entrées effacées, autorisations closes (`delegation_revoked`),
conversations repassées en local avec bail clos, runtime notifié. Points d'appel : `PATCH /api/orgs/:orgId`
quand `activeModules` est envoyé (config IA comprise) ; `PATCH /api/admin/organizations/:id` quand
`features` change ; `POST` et `DELETE /api/admin/organizations/:id/ban` (la levée n'est qu'une
invalidation de cache : rien n'est restauré). Filet : `sweepPolicyViolations` à chaque passe de
maintenance (écriture hors routes, autre instance, échec de la passe immédiate). Le second verrou refusait
déjà ces requêtes ; désormais les délégations ne sont plus listées (`GET /delegations`, `current`).
Non traité : baisse de `maxDelegationDays` sous la durée d'une délégation existante (elle court jusqu'à
son `exp`), bannissement d'un UTILISATEUR (hors périmètre M2).

### 12.4 Canal de bout en bout et défaut d'intégration corrigé

`runtimeChannelE2e.test.ts` : requêtes signées Ed25519, `createRuntimeChannelAuth` (L02) sur
`fakeDbRuntimeStore` (même base que les routes), routes composées par `createRuntimeInternalRouter`
(`runtimeInternal/index.ts`) et montées sur `/api/runtime/v1` sans analyseur de corps, comme `index.ts`.
Scénarios : signature absente / autre clé / autorisation substituée / rejeu ; S+A sans `x-synco-auth` ;
lecture hors org ; autorisation d'un autre runtime ; `sessionId` d'URL différent ; autorisation et
délégation révoquées ou expirées ; départ de l'org ; membre retiré (refus immédiat puis révocation M2) ;
org bannie / module coupé ; bail concurrent ; outil `deny` et bail périmé ; historique et boîte ; écritures
E2EE. Vérifié par mutation : en neutralisant le contrôle métier de L03, le second verrou seul bloque tous
les scénarios.

**Défaut trouvé et corrigé** (`checkSessionAuthorization`, `runtimeAuth.ts`) : le second verrou comparait
`expiresAt` à `deps.now()` en secondes TRONQUÉES, alors que L03 compare à la milliseconde ; une autorisation
ou une délégation expirée depuis moins d'une seconde passait le second verrou (seul L03 la bloquait).
Comparaison à la borne haute de la seconde courante : on expire au plus 1 s trop tôt, jamais trop tard.

**Observé, non corrigé** : `runtimeAuth.test.ts` (L02) échoue environ 1 fois sur 40 exécutions, déjà à
la base de ce lot (code reçu `rt_sig_missing` ou autre au lieu de `rt_replay` / `auth_revoked`). Hypothèse :
réutilisation par `fetch` (Bun) d'une connexion que le serveur ferme après un refus `Connection: close`
sans lire le corps. Propre au harnais de test ; à confirmer côté runtime réel (reqwest).
Plafond de corps du canal : 256 Kio pour `POST /e2ee/threads` (≈ 300 destinataires de clé RSA-4096) ;
`createThreadSchema` en admet 500 de 8 Kio — à relever dans `runtimeBodyLimit` si une org en a besoin.

### 12.5 À reporter dans `docs/plan/` (formes de requête et écarts)

- **04 §4.2 / §5** : `POST /conversations/:sessionId/tools/:name/execute` prend `{ leaseEpoch, args? }`
  (L03) ; `409 lease_conflict` sans bail courant ; `403 tool_denied_by_policy` pour un outil `deny`.
- **04 §4.3** : `POST /e2ee/threads` prend en plus **`leaseEpoch`** ; corps strict ; `commitment` /
  `signature` ensemble ou absents, au format de 03 §10. `POST /e2ee/cdn/uploads` prend **`leaseEpoch`**,
  `workspaceId` obligatoire, `folderId?` ; aucune autre destination ; `key_not_delegated` si la clé
  d'espace de version `keyVersion` n'est pas déléguée. Réponses : celles des routes HTTP équivalentes.
- **04 §8** : codes `tool_denied_by_policy` (403) et `rate_limited` (429, refus de débit d'un service HTTP
  partagé) à ajouter.
- **07 §3** : `AiRuntimeDelegation.revokedReason` prend aussi `org_banned`, `ai_disabled`,
  `runtime_disabled`, `member_not_allowed` (et `delegation.revoked.reason` de 04 §6 les mêmes valeurs).
- **03 §8** : causes de révocation complétées par l'état IA de l'org (§12.3).
- **03 §10 — question ouverte** : l'enveloppe rt1 signe `ctx = thread:<threadId>`, or l'id du salon est
  tiré par l'API à la création : le runtime ne peut pas le connaître avant `POST /e2ee/threads`. Comme
  l'app aujourd'hui (`CreateNewThread.vue`, `OrgAI.vue` n'envoient pas de `commitment`), le salon créé par
  le runtime est accepté en TOFU par les clients. À trancher : id proposé par le runtime (cuid validé par
  l'API) ou route de pose a posteriori de `commitment`/`signature` sur les ThreadKey `rt1:<délégation>`.


## 13. L03c — Conformité aux décisions du point d'étape B (Q11 à Q17) (réalisé)

> Lot de conformité (branche `syncoai/L03c-conformite-spec`). Le tableau « Décisions du point d'étape B »
> de `docs/plan/00 §5` fait foi ; ici, ce que l'API fait réellement et ce qu'il faut reporter dans
> `docs/plan/` (§13.8). Q16 : ratifié tel quel, aucun changement de code.

### 13.1 Q17 = C — utilisateur banni de la plateforme

| Protection | Où | Effet |
|---|---|---|
| Révocation | `POST /api/admin/users/:id/ban` → `onUserBanned(userId)` (`runtimePolicyEnforcement.ts`), après l'écriture de `bannedAt` et `invalidateBanState` | `revokeBannedUserDelegations` : TOUTES ses délégations actives, dans toutes ses orgs → `revoked` / **`user_banned`** (entrées effacées, autorisations closes `delegation_revoked`, conversations repassées en local, `delegation.revoked` puis `user.revoked`). Ne lève jamais. La levée du bannissement ne restaure rien. |
| Filet | maintenance, `sweepBannedUserDelegations` (après `sweepPolicyViolations`) | Délégation active d'un utilisateur dont `bannedAt` est posé → `user_banned` |
| Second verrou | `checkSessionAuthorization` étape 4 : `RuntimeStore.isUserBanned(userId)` (Prisma : `getBanState`, même cache de 15 s que `banMiddleware`, invalidé par la route) | `403 auth_invalid` |
| Contrôle métier | `loadAuthorizedConversation` relit `User.bannedAt` en base (sans cache) ; compte absent → refusé | `403 auth_invalid` |
| Routes utilisateur du mode runtime | déjà derrière `app.use('/api', banMiddleware)` (montées après, `index.ts`) | `403 ACCOUNT_BANNED` ; ordre vérifié par `aiRuntimeBan.test.ts` |

`revokedReason` est une `String` : aucune migration. Tests qui échouent sans chaque protection (vérifié par
mutation) : `runtimeChannelE2e.test.ts` (second verrou seul + bout en bout), `runtimeChannelL03.test.ts`
(contrôle métier seul), `runtimePolicyEnforcement.test.ts` (révocation, filet), `aiRuntimeBan.test.ts`
(appel dans `admin.ts`, ordre de `banMiddleware`).

### 13.2 Q13 = A — `user.revoked`

`revokeOne` (`delegationService.ts`) émet, après `delegation.revoked`, `{ type: "user.revoked", userId,
until }` sur le flux du runtime de la délégation, pour les raisons `user_revoked`, `admin_revoked`
(une ou toutes), `member_left` (route et maintenance), `member_not_allowed`, `user_banned`, `org_banned`,
`ai_disabled`, `runtime_disabled`. Pas pour `expired` ni `runtime_unpaired`. `until` = secondes Unix,
**borne haute** de la seconde courante (`Math.ceil`), pour qu'un `srt1` émis dans la même seconde
(`iat` tronqué) soit refusé lui aussi. Un utilisateur n'a qu'une délégation active par runtime
(`activeKey`) : révoquer celle-ci révoque toutes ses délégations vers ce runtime.

### 13.3 Q11 = B — pose de l'enveloppe rt1 après la création d'un salon

`POST /api/runtime/v1/e2ee/threads/:threadId/key-envelope` — **S+A**, liste fermée de 04 §4.3.

Corps strict (tout champ inconnu → `400 invalid_body`) :

```json
{ "leaseEpoch": 3, "ctx": "thread:<threadId>", "version": 1,
  "commitment": "<b64 de 32 octets>", "signature": "<b64 de 64 octets, ECDSA P-256 P1363>" }
```

Contrôles, dans l'ordre (après le second verrou et `loadAuthorizedConversation`) :

| # | Contrôle | Refus |
|---|---|---|
| 1 | `:threadId` au format 00 §3.2 ; corps ; `ctx = "thread:" + :threadId` ; `version = 1` (une ThreadKey n'a qu'une version) | `400 invalid_body` |
| 2 | Porte de l'outil `create_thread` : module IA ; D5 `deny` ; bail courant (`leaseEpoch`) | `403 ai_disabled`, `403 tool_denied_by_policy`, `409 lease_conflict` |
| 3 | Salon de l'org de l'autorisation (inconnu ou autre org : même réponse) | `403 out_of_scope` |
| 4 | Utilisateur de l'autorisation a accès au salon MAINTENANT (`requireThreadAccess`) | `403 forbidden` |
| 5 | Au moins une ThreadKey du salon de `creatorId = "rt1:" + delegationId de l'autorisation` (salon d'un membre, d'un autre utilisateur ou d'une délégation remplacée : rien à poser) | `403 forbidden` |
| 6 | Une ThreadKey `rt1:` de ce salon porte déjà une enveloppe DIFFÉRENTE | `409 envelope_exists` |
| 7 | Signature vérifiée avec la clé `csk` du certificat du runtime sur `"synco-key-envelope-rt-v1|" ctx "|" version "|" commitment "|" delegationId` (03 §10). L'API n'a pas la clé du salon : `commitment` n'est vérifié que par les clients | `400 invalid_body` |
| 8 | Écriture UNE fois : `updateMany` conditionné (`threadId`, `creatorId`, `commitment = null`, `signature = null`) ; course perdue contre une autre enveloppe | `409 envelope_exists` |

`commitment` et `signature` doivent être en base64 **canonique** (`decodeB64Exact` : longueur exacte,
bits de fin nuls, comme `from_b64` de la crate) — aussi dans `POST /e2ee/threads` (relecture I1).

**Limite inhérente à l'option B** : l'API n'a pas la clé du salon, elle ne peut donc pas vérifier
`commitment`. Un runtime (bogué ou compromis) peut poser une enveloppe correctement signée mais avec un
engagement faux : les clients à jour refusent alors la clé de ce salon, et comme la pose est définitive il
n'y a **aucune voie de reprise** en v1 (sauf intervention en base). Un runtime compromis peut de toute façon
nuire aux salons qu'il crée ; le risque est d'abord celui d'un bogue (à couvrir par les vecteurs de L01/L07).

Succès : `200 { "threadId": "<id>", "updated": <nombre de ThreadKey écrites> }` ; la même enveloppe
reposée → `200` avec `updated: 0` (idempotent, reprise après coupure réseau). Aucune entrée de délégation
n'est exigée (ordre libre avec `POST /delegations/:delegationId/entries`). Nouveau code : `envelope_exists`
(409). Séquence du runtime : `POST /e2ee/threads` (sans `commitment`/`signature`) → id → signer
`thread:<id>` → `POST …/key-envelope` → `POST /delegations/:delegationId/entries`. Entre la création et la
pose, le salon reste accepté en TOFU par les clients (00 §5, Q11). Vecteurs `rt1-envelope.json` de la
crate copiés dans `tests/vectors/synco-e2ee/` et rejoués.

### 13.4 Q12 = A — URL canonique

`canonicalRuntimeUrl(raw, { allowDevHttp })` (`runtimeFormats.ts`) porte EXACTEMENT
`canonical_runtime_url` de la crate (minuscules ASCII seulement, IPv6 / `_` / `//` / ponctuation du chemin
refusés, port à zéros de tête canonisé) ; `isCanonicalRuntimeUrl` = `check_canonical_url` ; le dépôt du
certificat (`validateRuntimeCertificate`) exige une URL déjà canonique. `http://localhost|127.0.0.1:<port>`
seulement si `AI_RUNTIME_ALLOW_DEV_HTTP_URL=true` **et** `NODE_ENV=development` strictement
(`.env.example`, désactivé par défaut ; relecture M1). Vecteurs `runtime-identity.json` (`urlCases`, 41 cas) et `runtime-cert.json`
copiés à l'identique dans `tests/vectors/synco-e2ee/` ; `vectors.test.ts` vérifie la copie contre la crate
si elle est à côté de `synco_api` (ou `SYNCO_E2EE_VECTORS_DIR`).

### 13.5 Q14 — limites de la politique

- (a) = A : `aiConfig.runtime.limits.confirmationTimeoutSecs` (`awaiting_confirmation`, `awaiting_user` →
  `failed` `confirmation_timeout`) et `keyTimeoutSecs` (`awaiting_key` → `failed` `key_timeout`), entiers
  ≥ 1, défaut **604 800** (7 j), abaissables seulement (même normalisation que les autres `limits`,
  conservée par `normalizeAiConfig`). La maintenance lit les délais de chaque org (comparaison stricte à
  `statusChangedAt`, résolution = passe de 60 s) ; politique illisible → défaut. Ancien format sans ces
  champs : 7 j. Ces champs apparaissent aussi dans `GET /api/runtime/v1/llm-policy` (`runtime.limits`).
- (b) = B : aucun changement de code (voir §13.7).

### 13.6 Q15 = A — journal écrit par le worker

`PUT /conversations/:sessionId/transcript` et `POST /conversations/:sessionId/status` acceptent
`events?: [{ type, code? }]` : `type` ∈ `tool_unknown_outcome`, `lease_lost` ; `code` facultatif
`^[a-z0-9_]{1,64}$` (nom d'outil, epoch…) ; objets stricts, 20 au plus (sinon `400 invalid_body`).
Écrits en `AiChatSessionEvent` (`actor: "runtime"`, `fromState`/`toState` nuls) **seulement** si
l'écriture qui les porte réussit (dans la transaction pour `transcript`). Champ absent : inchangé.

### 13.6 bis Relecture indépendante : corrections et limites connues

Corrigé : I1 (base64 canonique, §13.3), I2 (`POST …/status` : statut et `events` dans la même transaction,
un échec n'écrit ni l'un ni l'autre), M1 (drapeau de développement, §13.4), M8 (journal :
`/e2ee/threads/:id/key-envelope`). Limites notées, sans code :

- **M3** : un délai `awaiting_*` de 1 s est admis (entier ≥ 1). **Question ouverte pour l'utilisateur** :
  fixer un minimum (par exemple 1 h).
- **M4** : aucune rétention des `AiChatSessionEvent` (supprimés seulement avec la conversation) ; un worker
  qui a perdu son bail ne peut pas écrire son propre `lease_lost` (les `events` exigent le bail courant) :
  c'est le worker suivant qui le constate et l'écrit.
- **M5** : `POST /tickets/llm` ne passe que par le second verrou (pas de `loadAuthorizedConversation`) :
  pour un utilisateur banni, jusqu'à 15 s de retard sur une autre instance (cache de `getBanState`) si la
  révocation au bannissement a échoué ; la révocation (ou le filet de 60 s) ferme ensuite l'autorisation.
- **M7** : un runtime déjà appairé avec une URL que la règle de la crate refuse (IPv6, `_`, `//`,
  ponctuation…) sera refusé (`cert_invalid`) à sa prochaine recertification : à mettre dans la note de
  version (changer d'URL avant de recertifier).

### 13.7 À documenter dans l'écran admin (L11)

- **Q14 (b) = B** : baisser `maxDelegationDays` n'écourte pas les délégations existantes ; elles courent
  jusqu'à leur `exp` (≤ 30 j). Pour couper tout de suite : révoquer (une délégation ou toutes, 03 §8.1).
- Délais `confirmationTimeoutSecs` / `keyTimeoutSecs` (§13.5) : abaissables seulement, 7 j au plus.
- Bannir un utilisateur de la plateforme révoque ses délégations dans toutes ses orgs ; la levée ne les
  restaure pas (il redélègue depuis son appareil).

### 13.8 À reporter dans `docs/plan/`

- **00 §6** : Q11 à Q17 « tranchées, appliquées par L03c ».
- **01 §3** : retirer « Écart connu (Q12) » ; l'API applique `canonical_runtime_url` (vecteurs `urlCases`),
  drapeau `AI_RUNTIME_ALLOW_DEV_HTTP_URL` (dev, ignoré en production). 01 §7.1 : `cert_invalid` aussi pour
  une URL non canonique selon la crate.
- **02 §8**, **04 §6** : `user.revoked` est émis (§13.2 : raisons, `until` = borne haute de la seconde) ;
  retirer « Jamais émis en v1 ».
- **03 §8.1** : cause « Utilisateur banni de la plateforme » → `revoked` / `user_banned` ; retirer
  « bannissement d'un utilisateur » des non-traités. **07 §3** : `revokedReason` prend `user_banned`.
- **03 §10**, **04 §4.3** : route `POST /e2ee/threads/:threadId/key-envelope` (§13.3, forme et codes,
  base64 canonique, limite « commitment non vérifiable, pas de reprise ») ; retirer la question ouverte. **04 §8** : code `envelope_exists` (409).
- **04 §3.2** étape 4 et précisions : « utilisateur non banni de la plateforme (`User.bannedAt`) » →
  `auth_invalid`, au second verrou ET dans `loadAuthorizedConversation`.
- **04 §4.2** : `events?` dans `transcript` et `status` (§13.6). **07 §5**, **08 §5** : retirer « aucune
  route ne permet… » ; le worker écrit `tool_unknown_outcome` / `lease_lost` par `events`.
- **07 §6**, **09 §3** : `limits.confirmationTimeoutSecs`, `limits.keyTimeoutSecs` (défaut 604 800,
  abaissables) ; retirer « fixes dans l'API ». **04 §4.1** `llm-policy` : `limits` les contient.
- **09 §1** (ou 07 §6) : Q14 (b), baisse de `maxDelegationDays` sans effet rétroactif.

## 14. L03d — Compléments pour le runtime (décisions de la porte C) (réalisé)

> Lot `syncoai/L03d-complements-runtime` (décisions du 2026-11-21, `suivi.md` PC5, PC16–PC24). Ici, ce
> que l'API fait réellement ; §14.9 liste ce qu'il faut reporter dans `docs/plan/`.

### 14.1 Q18 — `GET /api/runtime/v1/authorizations?state=active` (S)

Requête : `state=active` obligatoire, `after=<authId>` (curseur), `limit` 1 à 500 (500 par défaut) ;
tout autre paramètre ou valeur, ou curseur hors liste → `400 invalid_body`. Réponse :

```json
{ "authorizations": [{ "authId": "…", "sessionId": "…", "userId": "…", "delegationId": "…",
                        "exp": 1765000000, "displayName": "Alice Martin" }],
  "next": "<authId>" }
```

Curseur (relecture M1) : `(createdAt, id)` de l'autorisation `after`, lue parmi celles du runtime et de
l'org appelants SANS filtre d'activité (une autorisation révoquée entre deux pages reste un curseur
valide) ; une autorisation d'un autre runtime ou d'une autre org → `400 invalid_body`.
Autorisations de l'org ET du runtime appelants (contexte signé) : non révoquées, non expirées, encore
l'autorisation active de leur conversation, délégation `active` non expirée du même runtime et de la
même org, utilisateur membre de l'org et non banni (mêmes conditions que le second verrou). Ordre de
création ; la page est lue puis filtrée : elle peut compter moins de `limit` éléments, seul
`next = null` marque la fin. `exp` = expiration de l'autorisation en secondes Unix. Pour le
superviseur : un appel par (re)connexion du flux au lieu d'un `GET /conversations/:sessionId` par
conversation connue.

### 14.2 PC17 — noms d'affichage des délégants

`displayName: string | null` ajouté à chaque élément de `GET /delegations` et de `GET /authorizations`
(rien d'autre : l'annuaire reste limité aux utilisateurs qui ont une délégation vers ce runtime).
Règle (`runtimeDirectory.ts`, `safeDisplayName`) : `User.name`, sinon `User.pseudo`, en écartant toute
valeur qui contient `@` ou égale l'e-mail (le realm a `username == email` et `name` retombe sur l'e-mail
sans prénom ni nom) ; caractères de contrôle remplacés, 128 caractères au plus ; sinon `null` (le
dashboard affiche l'identifiant). Jamais l'e-mail. Le runtime ignore déjà les champs inconnus
(`DelegationRecord`, `runtime-protocol/src/api.rs`).

### 14.3 Q30 — `provider_not_configured`

Ajouté à `CONVERSATION_ERROR_CODES` (`lastErrorCode`, `error` de `transcript` / `status`) : fournisseur
non activé pour l'org, sans clé, ou passerelle refusée. `provider_error` reste l'échec d'un fournisseur
configuré.

### 14.4 Q23 — `create_thread` dans un espace

- (a) `POST /e2ee/threads` : `categoryId` devient **facultatif**. Absent → la première catégorie visible
  de la cible dans l'ordre d'affichage de l'app (`index`, puis `createdAt`, puis `id`) : accueil de l'org
  (toutes ses catégories, comme `GET /api/categories/org/:orgId`), ou catégories de l'espace dont
  l'utilisateur est membre (`membersId`, comme `GET /api/categories/space/:spaceId`). Espace : accès
  vérifié avant (`403 forbidden`, rien appris de ses catégories). Aucune → **`409 no_default_category`**
  (nouveau code). Fourni → inchangé (contrôlé par le service HTTP).
- (b) `GET /e2ee/members/keys?spaceId=<id>` (S+A) → `{ "members": [{ userId, publicKey, publicSignKey }] }` :
  espace de l'org de l'autorisation (`403 out_of_scope` sinon, inconnu compris), utilisateur membre de
  l'espace maintenant (`requireSpaceAccess`, `403 forbidden`), puis le **même service** que
  `GET /api/spaces/:spaceId/members-keys` (`spaceMemberKeysService.ts`, route HTTP inchangée) ; seuls
  les membres encore membres de l'org. Sans `spaceId` : inchangé (membres de l'org). Paramètre inconnu
  ou `spaceId` mal formé → `400 invalid_body`.

### 14.5 PC19 — synchro des clés derrière un NAT

`isAiKeySyncRequest` (`runtimeHttpPolicy.ts`) : `GET …/ai/runtime/delegations/current`,
`GET …/current/missing`, `POST …/delegations/:delegationId/entries`, `POST …/delegations`
(renouvellement à l'ouverture). Exemptées du limiteur global `/api` (300 / 15 min / IP) ; à la place
(`createAiKeySyncLimiters`, `index.ts`) : échecs d'authentification (**401 seulement**, relecture M8 :
un 403 métier d'un utilisateur authentifié ne compte pas) **par IP** 300 / 15 min
avant `authMiddleware`, puis **par utilisateur** 300 / 15 min après. Justification dans le code : une
ouverture coûte 2 à 4 requêtes, un évènement de clé 2 ; l'IP d'un bureau n'est plus partagée. Les
limites des services (entrées 3 / 15 s, dépôts 10 / h, `aiLimiter` 120 / min) restent.

### 14.6 Q19 — plancher d'1 h et notifications

- `confirmationTimeoutSecs` / `keyTimeoutSecs` : une valeur valide sous 3 600 est **ramenée à 3 600**
  (`RUNTIME_WAIT_TIMEOUT_MIN_SECS`), à l'écriture (`normalizeStoredRuntimePolicy`, donc
  `PUT/PATCH` de la config IA) ET à l'application (maintenance, qui reborne [1 h, 7 j] toute valeur
  lue, y compris une ancienne valeur en base). Une valeur invalide (< 1, non entière) → défaut 7 j.
- Chaîne « question de l'agent → notification » vérifiée : worker → `POST …/push` → `sendPush` →
  `createAndSendNotification` (notification persistée, FCM web + Android, APNS iOS, préférences
  `push` / `mentionsOnly` / `sound` respectées, e-mail seulement en mode « tout »). Deux trous comblés :
  1. la limite de 1 / 30 s par conversation (tous types) **perdait** la notification d'une question posée
     moins de 30 s après une autre notification. Désormais une notification par **entrée** dans l'état
     qu'elle annonce (`AI_TURN_DONE`↔`idle`, `AI_AWAITING_CONFIRMATION`↔`awaiting_confirmation`,
     `AI_AWAITING_USER`↔`awaiting_user`, `AI_AWAITING_KEY`↔`awaiting_key`, `AI_FAILED`↔`failed`) :
     état non courant ou doublon de la même entrée → `202 { "sent": false }` ; plafond de sécurité
     6 / min / conversation (`429 rt_rate_limited`) ; envoi → `202 { "sent": true }`. Ordre (relecture
     I1) : plafond d'abord, puis jeton « une fois » ; un doublon rend sa place dans le plafond ; si l'envoi
     lève (→ `500 internal`), jeton et place sont rendus : le nouvel essai du runtime est notifié ;
  2. `notification:push` n'était pas émis : le centre de notifications d'un client ouvert ne se mettait
     à jour qu'au rechargement. `data` porte aussi `type`.

### 14.7 Q20 — rétention

`purgeOldSessionEvents` : `AiChatSessionEvent` de plus de **90 jours** supprimés à chaque passe de
maintenance, **par lots** (relecture M5 : au plus 5 lots de 1 000 par passe, les plus anciens d'abord),
appuyés sur `@@index([createdAt])` (`schema.prisma`, `prisma db push`). Les autres limites de §13.6 bis (M4 `lease_lost` écrit par le worker suivant, M5) restent
documentées, sans code.

**PC29 (L03e) — `AiThreadEnvelopeEvent` conservé UN AN.** `purgeOldThreadEnvelopeEvents`
(`runtimeMaintenance.ts`) supprime les lignes de plus de 365 jours (strictement : 366 j purgé, 364 j
gardé), même purge bornée que ci-dessus (5 lots de 1 000 par passe, plus anciens d'abord), appuyée sur
`@@index([createdAt])` déjà présent. Aucun changement de schéma.

### 14.8 Q21 — réparation d'une enveloppe `rt1` fausse (C + nouvelle pose) — révisé après relecture

**Réinitialisation** (utilisateur) : `POST /api/orgs/:orgId/ai/runtime/threads/:threadId/key-envelope/reset`,
corps vide. Autorisés : administrateur de l'org (propriétaire ou `ORG_AI`), ou délégant créateur (une
ThreadKey `rt1:<sa délégation de CETTE org>`) — **dans les deux cas avec l'accès ACTUEL au salon**
(relecture M2, décision de l'utilisateur), vérifié en premier : salon inconnu, d'une autre org ou
inaccessible → la même réponse `403 forbidden` (aucun oracle d'existence ni de nature du salon).

| Réponse | Cas |
|---|---|
| `200 { "threadId", "reset": <n>, "envelopeResetAt": "<ISO>" }` | enveloppe retirée |
| `403 forbidden` | salon inconnu, d'une autre org, ou sans accès actuel (admin compris) ; ou ni admin, ni délégant créateur |
| `404 not_found` | salon accessible mais non créé par un runtime |
| `409 envelope_not_set` | aucune enveloppe posée (rien n'est marqué) ou course perdue |
| `409 repose_unavailable` | **refus préalable** (relecture I2) : runtime créateur désappairé (statut ≠ `active` ou autre org), ou aucune délégation `active` non expirée du délégant vers lui ; rien n'est modifié |

Effets, dans une transaction : `commitment`, `signature`, `envelopeDelegationId` remis à null,
`envelopeResetAt` / `envelopeResetBy` posés, **évènement `AiThreadEnvelopeEvent`** (`type: "reset"`,
`actor: "user"`, `actorId`, `keys`) — relecture M4. Puis socket `thread:key-envelope-reset { orgId,
threadId, resetAt, resetBy }` sur les salles de `newMessageNotif.ts` (membres d'un salon privé,
`space:<id>` pour un salon d'espace, `org:<id>` sinon — relecture M3), et trame
**`thread.envelope_reset { threadId, userId, delegationId }`** au runtime créateur, `delegationId` étant
la délégation **active** du délégant avec laquelle reposer.

**Nouvelle pose** (runtime) : `POST /api/runtime/v1/e2ee/threads/:threadId/key-envelope/repose` — **S
seule** (relecture I2 : la trame arrive hors de toute conversation ; ni autorisation de session, ni bail,
ni politique D5). Corps strict :

```json
{ "delegationId": "<délégation ACTIVE>", "ctx": "thread:<threadId>", "version": 1,
  "commitment": "<b64 de 32 octets>", "signature": "<b64 de 64 octets, P1363>" }
```

| # | Contrôle | Refus |
|---|---|---|
| 1 | `:threadId`, corps, `ctx`, `version = 1` | `400 invalid_body` |
| 2 | `delegationId` = délégation `active` non expirée de CE runtime dans SON org | `404 not_found` |
| 3 | salon de l'org | `403 out_of_scope` |
| 4 | utilisateur de la délégation non banni, accès au salon maintenant | `403 forbidden` |
| 5 | ThreadKey **réinitialisées** (`envelopeResetAt` non nul) dont `creatorId` est une délégation du **même utilisateur** vers **ce runtime** dans **cette org** | `403 forbidden` |
| 6 | enveloppe différente déjà reposée | `409 envelope_exists` (même enveloppe → `200`, `updated: 0`) |
| 7 | signature `csk` du runtime sur `synco-key-envelope-rt-v1|ctx|version|commitment|delegationId` | `400 invalid_body` |
| 8 | écriture conditionnée (`commitment`/`signature` nuls) + évènement `AiThreadEnvelopeEvent` (`type: "repose"`, `actor: "runtime"`, `actorId` = runtimeId, `delegationId`) dans une transaction | `409 envelope_exists` |

Succès `200 { "threadId", "updated": <n> }`. **`creatorId` ne change jamais** (relecture I3) ; la
délégation signataire est notée dans **`ThreadKey.envelopeDelegationId`** (null = enveloppe posée par la
délégation de `creatorId`, ou aucune) ; la règle d'entrée de délégation (`delegations.ts`, `POST
/delegations/:delegationId/entries`) reste fondée sur `creatorId` (testé : la délégation signataire n'y
gagne aucun droit). La route S+A `POST /e2ee/threads/:threadId/key-envelope` **n'accepte plus** les
ThreadKey réinitialisées : un seul chemin de repose.

Champs servis aux clients avec la ThreadKey : `envelopeResetAt`, `envelopeDelegationId` (socket
`get-thread-access`, jeton LiveKit) ; `GET /api/search-index/workspace/:id` et `GET /api/spaces/:id/keys`
renvoient la ligne complète (`envelopeResetAt`, `envelopeResetBy`, `envelopeDelegationId` compris).

**Réinitialisations en attente** (PC31, L03f) : `notifyRuntime(thread.envelope_reset)` n'est qu'un
réveil sans garantie de livraison ; un runtime hors ligne le perd, et une seconde réinitialisation
donnerait `envelope_not_set`. Le runtime relit donc, à chaque reconnexion :
`GET /api/runtime/v1/e2ee/threads/envelope-resets?limit=&cursor=` — **S seule**, comme la repose.
`limit` 1 à 500 (100 par défaut), `cursor` opaque (`400 invalid_body` si illisible ou paramètre inconnu).

```json
{ "items": [ { "threadId": "…", "userId": "…", "delegationId": "…", "resetAt": "<ISO>" } ],
  "nextCursor": "<opaque>" }
```

`nextCursor` est `null` en dernière page. Ordre stable `resetAt`, `threadId` (puis `userId`). Un item
est une paire (salon, délégant) qui remplit : une ThreadKey `rt1:<d>` dont `d` est une délégation de
**ce** runtime et de **son** org, avec `envelopeResetAt` non nul et `commitment` comme `signature`
nuls ; salon de l'org du runtime ; délégant non banni et ayant accès au salon maintenant ; délégation
`active` non expirée du délégant vers ce runtime, runtime actif (même règle que `reposers` de la
réinitialisation, factorisée dans `activeReposers`) — `delegationId` est celle à signer. Ni clé, ni
enveloppe, ni contenu. Une enveloppe reposée, ou un salon d'un autre runtime ou d'une autre org,
disparaît de la liste. Une paire dont une autre clé réinitialisée du même délégant porte déjà une
enveloppe n'est pas servie (la repose donnerait `envelope_exists`).

**Coût par page** : budget de `min(4 × limit, 2000)` paires **examinées** par appel, écartées comprises.
Budget épuisé : la page rend les items déjà trouvés (éventuellement aucun) et un `nextCursor` placé après
la dernière paire examinée ; le runtime suit `nextCursor` jusqu'à `null`. Une paire écartée ne se revoit
qu'au prochain parcours complet. Caches par appel : salon, bannissement et délégation active par
utilisateur. Index `ThreadKey @@index([envelopeResetAt])` (schéma : `prisma db push` à lancer par
l'utilisateur, non lancé ici).

**Ce que le runtime doit faire** (le serveur n'est pas de confiance) : à `thread.envelope_reset`,
vérifier **avant de signer** qu'il a lui-même créé ce salon (registre local des salons créés, comme les
garde-fous `created_key` de 03 §10.1) et qu'il détient la clé du salon (entrée `thread:<id>` déchiffrée
de la délégation active) ; recalculer `commitment` depuis la clé réelle, jamais depuis une valeur
servie par l'API ; signer pour le `delegationId` de la trame. **Contrainte, à traiter par le lot
runtime** : si aucun processus du runtime ne détient plus la clé (délégation renouvelée sans l'entrée,
redémarrage avant la synchro P11), la repose attend la prochaine synchro du délégant ; l'API n'y peut
rien (elle n'a pas la clé).

Choix (B écartée) : l'API ne sait pas si un client a épinglé, et un runtime fautif pourrait remplacer en
boucle ; un humain qui constate le refus décide. La sécurité ne dépend pas de l'API : la nouvelle
enveloppe reste signée par la `csk` du runtime certifié et `commitment` est vérifié par les clients ; un
serveur malveillant peut seulement réinitialiser (déni de service), jamais forger.

**Schéma** (`prisma db push`) : `ThreadKey.envelopeResetAt`, `envelopeResetBy`, `envelopeDelegationId` ;
modèle `AiThreadEnvelopeEvent` ; `@@index([createdAt])` sur `AiChatSessionEvent`.

### 14.9 À reporter dans `docs/plan/`

- **04 §4.1** : `GET /authorizations?state=active` (§14.1) ; `GET /delegations` porte `displayName`.
- **04 §4.2** : `POST …/push` (§14.6 : état courant, une par entrée, 6 / min, `{ sent }`) ; **09 §4** :
  remplacer « push 1 / 30 s ».
- **04 §4.3** : `categoryId` facultatif + `no_default_category` ; `GET /e2ee/members/keys?spaceId=` ;
  route S `POST /e2ee/threads/:threadId/key-envelope/repose` et route S
  `GET /e2ee/threads/envelope-resets` (§14.8, PC31) ; la route S+A refuse les ThreadKey
  réinitialisées. **03 §10.1** : retirer « aucune voie de reprise »,
  décrire §14.8.
- **04 §6** : trame `thread.envelope_reset` (`delegationId` = délégation active à signer). **04 §8** :
  `no_default_category` (409) ; routes utilisateur : `envelope_not_set` (409), `repose_unavailable` (409). **08 §6** : `provider_not_configured`.
- **07 §3** (ThreadKey) : `envelopeResetAt`, `envelopeResetBy`, `envelopeDelegationId` ; modèle
  `AiThreadEnvelopeEvent`. **07 §5** : rétention 90 j.
- **07 §6**, **09 §3** : délais `awaiting_*` dans [1 h, 7 j]. **09 §4** : limiteur de la synchro des
  clés (§14.5). **11** : `displayName` dans le dashboard.
- **00 §6** : Q18, Q19, Q20, Q21, Q23, Q30 tranchées et appliquées par L03d ; `user.revoked` non émis à
  l'expiration (PC24, inchangé).

## 15. L03e — limite de 1 000 membres par organisation (PC30)

**Constante** : `ORG_MEMBER_LIMIT = 1000` (`src/config/orgLimits.ts`), valeur unique côté API, recopiée
dans synco_app (à garder synchronisée).

**Places prises** = `OrgMember` + invitations NOMINATIVES (`OrgInvite.email` renseigné) en attente, c'est-à-dire
non expirées (`expiresAt` nul = jamais) et non consommées (`uses < maxUses`). Un lien réutilisable
(`email` nul) ne prend une place qu'au moment où il est accepté. Une invitation nominative remplacée
(renvoi) ou acceptée est exclue du décompte de sa propre opération (sa place devient celle du membre).

**Où** (`services/orgMemberLimit.ts`, `services/orgInvites.ts`, routes `orgs.users.ts`) :

| Voie | Contrôle |
|---|---|
| `POST /api/orgs/users/inviteLink/email` | place libre, dans la même transaction Serializable que la suppression des doublons et la création |
| `POST /api/orgs/users/inviteLink/accept` (seule voie d'ajout d'un `OrgMember`) | déjà-membre d'abord (ne consomme plus d'usage), puis place libre, puis usage et adhésion, une transaction Serializable |
| `POST /api/orgs/users/inviteLink/create` (lien réutilisable) | refusé si l'org est pleine (inutile) ; le lien lui-même ne compte pas |
| `POST /api/orgs` (création d'org) | inchangé : l'org naît avec un membre, le propriétaire |

Aucune autre voie n'écrit `OrgMember` (`grep`). Comptage et écriture dans UNE transaction `Serializable` ;
sur conflit de sérialisation (P2034) la transaction perdante est rejouée (6 essais) et voit alors la ligne
de l'autre. Pas de SQL brut. La limite par org `Organization.maxUsers` (admin) reste contrôlée à part.

**Refus** : `409 { "error": "org_member_limit", "limit": 1000 }` (aucun autre champ) sur les trois routes.

**Exposé au front** : `GET /api/orgs/:orgId` — `config.memberLimit` (1000, aussi dans les autres réponses qui
passent par `parsePrismaOrg`), `stats.memberCount` (membres) et `stats.pendingInviteCount` (invitations
nominatives en attente ; servi par `GET /:orgId` au propriétaire et aux détenteurs de `ORG_MEMBERS` seulement, `null` sinon et hors de cette route). Places prises = `memberCount + pendingInviteCount`.

**Tests** : `orgMemberLimit.test.ts`, `parsePrismaOrg.limit.test.ts` (sans base) ;
`orgMemberLimit.db.test.ts` (décompte, refus, course à `limite − 1`, vérifiée : échoue en `ReadCommitted`) et
`routes/orgs.users.limit.db.test.ts` (1 000 membres, formes de refus HTTP) exigent `DATABASE_URL`, ignorés sinon.

## 16. L03g — plans d'action, verrou `action_not_accepted`, conditions `auto` (synco_ai_runtime/docs/plan/12)

**Modèles** (`prisma/schema.prisma`, bloc commenté ; `prisma db push` reste à faire) : `AiActionPlan`,
`AiActionPlanAction` (une ligne par action, `@@id([planId, n])`), et `AiRuntimeDelegation.mandateVersion`,
`mode`, `ownerRsaSpkiHex`. Aucun contenu en clair. Lien objet ↔ action : `AiActionPlanAction.output`
(identifiants), effacé à la clôture du plan (PC56).

**Fichiers** : `actionPlanGraph.ts` (pur : niveaux, actions prêtes, cascade, condensats, verrou des `refs`),
`actionPlanState.ts` (transitions, `settlePlan`, vue `PlanView`), `actionPlanService.ts` (création, décision, claim,
progress, arrêt, `agent-result`, `plan_result`), `actionPlanExec.ts` (verrou, exécution d'une action d'agent,
sortie d'une action d'appareil), `actionPlanMaintenance.ts` (passes 7, 8, 10 de 07 §9), `autonomy.ts`
(conditions `auto`), `routes/aiRuntimePlans.ts` (routes utilisateur).

**Routes** : utilisateur (sous `/api/orgs/:orgId/ai/sessions/:sessionId`) `GET /plans/:planId`,
`POST /plans/:planId/{decision,claim,progress,stop}`, `plan_result` par `POST /inbox` ; canal
`POST /conversations/:sessionId/plans` (1 Mio), `GET …/plans/:planId`, `POST …/plans/:planId/agent-result`,
`tools/:name/execute` et `POST /e2ee/threads` avec `plan: { planId, n }`. `plan_decision` n'est déposé que par
l'API (400 `invalid_body` ailleurs). En-tête `X-Synco-Plan` sur les routes de création (CORS autorisé).

**Choix d'implémentation** (à relire) :
- politique effective d'un outil sans spécification connue : `ask` (défaut sûr) ; outil interactif : hors plan ;
- `POST …/plans` accepte `createdAt` et `expiresAt` en secondes Unix ou ISO 8601 ;
- la décision applique la cascade (jamais d'action acceptée dont une dépendance est décochée) ;
- plan terminal par arrêt : une action en cours rapporte `done`/`failed` sans claim ni sortie exigée ;
- appel d'agent resté `executing` plus de 10 min : `unknown_outcome` par la maintenance (aucun report du worker
  n'existe dans la spec pour cette issue) ;
- fichier texte : la sortie est enregistrée à l'ouverture de l'envoi CDN (le `fileId` est créé à ce moment) ;
- `isFeatureAllowed` : dépendance injectable (`ConversationDeps`, `RuntimeChannelAuthDeps.isAutonomyPermitted`),
  REFUS par défaut jusqu'à L03h ; aucune délégation `auto` n'est donc déposable ni utilisable avant lui ;
- push `AI_AWAITING_CONFIRMATION` de `agent-result` : texte générique existant (« Synco AI attend votre
  confirmation »), pas encore « Votre plan continue » (texte à ajouter côté `pushText`, 07 §7).

**Non couvert** : `POST /api/threads/:threadId/key-envelope` (route utilisateur nouvelle, 12 §12.1), journal des
politiques et retrait `autonomy_withdrawn` (L03h), vérification des tables réelles (`prisma db push`).

## L21c — rotation des clés de salon et d'espace, CK liée à l'org (réalisé côté code, en attente de `prisma db push`)

Source : `synco_ai_runtime/docs/plan/14-rotation-des-cles.md` (fait foi) ; vecteurs `tests/vectors/ai-runtime/key-rotation.json` (copie conforme).

- **Schéma** : `ThreadKey.version`, `Thread.keyVersion`, `Message.keyVersion`, `AiConversationKey.envelopeCtxVersion`, `E2eeKeyRotation` (rotation exigée + bail), `E2eeKeyRotationCopy` (copies préparées), `E2eeKeyChainLink` (maillon `skc1`). **Appliqué par l'utilisateur** (`prisma db push`) : tant qu'il ne l'est pas, tout accès aux salons, messages et clés échoue (colonnes absentes).
- **Interrupteur** `E2EE_KEY_ROTATION=on` (coupé par défaut, D3) : tant qu'il est coupé, aucune rotation n'est exigée ; les gardes d'écriture s'appliquent toujours (version courante 1 = rien ne change pour les clients actuels). À activer après relèvement de la version minimale de l'app.
- **Service** `src/services/keyRotation/` : `logic.ts` (règles pures, vecteurs `writeCases` / `commitCases`), `keyRotationService.ts` (création de la rotation exigée dans la transaction du retrait, bail `updateMany` conditionné, copies, commit, chaîne, file `pending`), `threadAccess.ts` (réponse de `get-thread-access`, `updateRequired` pour un ancien client).
- **Déclencheurs** (même transaction que le retrait) : `removeThreadMembers`, `revokeSpaceMembership` (retrait d'un espace), `leaveSpace` (départ volontaire), `revokeOrgMembership` (expulsion, départ ; suppression de compte avec la raison `account_deleted`). Suppression d'un salon ou d'un espace : `purgeRotationRows`.
- **Routes** (montées sur `/api/e2ee`) : `POST /key-rotations/:kind/:ref/claim`, `GET /key-rotations/:id/recipients`, `POST /key-rotations/:id/copies`, `POST /key-rotations/:id/commit`, `GET /key-rotations/pending?orgId=`, `GET /key-chain/:kind/:ref` ; canal du runtime `GET /api/runtime/v1/e2ee/key-chain/:kind/:ref`.
- **Écritures sous la clé d'un salon ou d'un espace (liste exacte, garde `guardThreadWrite` / `guardSpaceWrite`)** : `sendThreadMessage` et `editThreadMessage` (`messagesService.ts`, socket `send-message` / `edit-message` et canal du runtime), `addThreadMembers` (route `POST /api/threads/:id/members` et canal), `distribute-thread-keys` (partage de la copie courante), `cdnTransfers.ts` (`openCreateTransfer`, `openReplaceTransfer` : pièces jointes de salon par `messageId`, fichiers d'espace par `workspaceId`), `POST /api/livekit/token` (appel chiffré). Le canal du runtime renvoie `key_rotation_required` / `key_rotated` (409).
- **L00h** : `AiConversationKey.envelopeCtxVersion`, `convKey.envelopeCtxVersion: 2` à la bascule (commitment et signature obligatoires), `PUT /api/orgs/:orgId/ai/sessions/:sessionId/key/envelope`, `countLegacyConversationKeys` (service ; **pas encore branché** au tableau de bord admin).
- **`awaitingKey`** : forme `<kind>:<ref>` ou `<kind>:<ref>@<minVersion>` (chaîne, pas l'objet de 04 §4.2 : la colonne reste une chaîne) ; le réveil exige une entrée de version ≥ `minVersion`.

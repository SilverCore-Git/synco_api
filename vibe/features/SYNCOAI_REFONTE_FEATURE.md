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

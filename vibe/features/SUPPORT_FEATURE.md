# SAV intégré (Support) — spécification

> Branche `feature/sav` sur synco_api **et** synco_app. Ce document est le
> contrat entre les deux repos : noms de routes, d'événements WS, formes des
> DTO et règles d'accès. Toute divergence se corrige ici d'abord.

## 1. Vue d'ensemble

- Un utilisateur Synco ouvre un **ticket** adressé à l'équipe Synco (pas à son
  organisation). Il fournit un titre facultatif, une description complète et
  des captures. Il peut indiquer une organisation concernée (facultatif, pour
  contexte). Les admins d'organisation ne voient **jamais** les tickets.
- L'**équipe support** = super-admin (`SUPER_ADMIN_ID`) + `AdminGrant` +
  `ModeratorGrant`. Un modérateur n'a **pas** accès à `/api/admin`.
- Seul le super-admin nomme/retire les modérateurs.
- Un ticket créé est `PENDING`. Un membre de l'équipe le **prend en charge**
  (`claim`) en fixant **obligatoirement** une urgence → `IN_PROGRESS`, il en
  devient l'assigné (« modérateur chef »). Il peut le transférer ou le libérer.
- **Tout** membre de l'équipe peut écrire dans tout ticket (aucune demande
  d'accès). L'assigné est seulement prioritaire pour les notifications.
- Chaque ticket a **deux canaux** de messages, qui se comportent comme un
  thread Synco (réponses, édition, suppression, copie, réactions, fichiers,
  mentions) :
  - `PUBLIC` : client ↔ équipe ;
  - `INTERNAL` : fil interne de l'équipe, invisible du client, avec message
    épinglé possible.
- Tags créés par l'équipe, posés sur les tickets, jamais visibles du client.

### Visibilité

| Élément | Client | Équipe | E2EE |
|---|---|---|---|
| Titre, messages PUBLIC, pièces jointes PUBLIC | ✅ | ✅ | ✅ clé PUBLIC |
| Statut, urgence, assigné (nom + avatar), événements | ✅ | ✅ | ❌ (chiffré au repos) |
| Messages INTERNAL (+ épinglé), pièces jointes INTERNAL | ❌ | ✅ | ✅ clé INTERNAL |
| Tags, fiche du demandeur | ❌ | ✅ | ❌ |

Le filtrage client/équipe est fait **par le serveur** (projection de DTO),
jamais seulement par le front.

## 2. Chiffrement

### 2.1 Clé d'équipe (`SupportStaffKey`)
- Paire RSA-OAEP 4096 / SHA-256 (mêmes paramètres que les clés utilisateur),
  versionnée (`version` 1, 2, …). La version courante = la plus haute.
- `publicKey` : JWK (string JSON). Signée par le **super-admin** avec sa clé
  d'identité ECDSA P-256 (FC4) sur les octets UTF-8 de
  `synco-support-staff-key-v1|<version>|<canonicalRsaJwk(publicKey)>` ;
  `signature` en base64. Le serveur refuse toute création par un autre que le
  super-admin et stocke `signerId`.
- La clé privée (pkcs8) est chiffrée pour chaque membre de l'équipe avec
  `encryptBufferForPeer` (hybride AES/RSA) → `SupportStaffKeyShare`
  (chaîne opaque, ≤ 16 384 caractères).
- Côté client : la signature est vérifiée contre la clé de signature épinglée
  du signataire (`requireTrustedSignKey`), et l'id du signataire est lui-même
  épinglé à la première vue (TOFU) ; un changement de signataire = alerte.
- Mise en place : le client du super-admin génère la v1 s'il n'en existe
  aucune (à l'ouverture du panel admin) et la partage à toute l'équipe ayant
  une `publicKey`.
- Nomination (admin ou modérateur) : la requête porte la copie chiffrée de
  **toutes** les versions détenues par le super-admin pour la personne nommée.
- Membre sans `publicKey` au moment de sa nomination (PIN jamais configuré) :
  `GET /api/support/staff-key/missing-shares` liste les manques ; **tout**
  membre de l'équipe détenant la clé peut les combler
  (`POST /api/support/staff-key/shares`, création seulement, jamais
  d'écrasement — même règle que `distribute-thread-keys`). Le panel SAV le
  fait automatiquement en arrière-plan.
- Retrait : le serveur supprime toutes les `SupportStaffKeyShare` de la
  personne si elle n'est plus membre de l'équipe ; le client du super-admin
  génère alors une nouvelle version et la partage aux membres restants.

### 2.2 Clés de ticket (`SupportTicketKey`)
- Deux clés AES-GCM 256 par ticket : `PUBLIC` et `INTERNAL`.
- `PUBLIC` : générée par le client à la création ; chiffrée (RSA-OAEP brut,
  `encryptThreadKeyForMember`) pour le créateur (`userId`) **et** pour la clé
  d'équipe courante (`staffKeyVersion`). Enveloppe FC4 (`creatorId`,
  `commitment`, `signature`) avec le contexte `support:<ticketId>:public`,
  version 1.
- `INTERNAL` : générée par le client du membre de l'équipe qui fait le
  `claim` (ou paresseusement au premier message interne si absente), chiffrée
  **uniquement** pour la clé d'équipe courante. Contexte
  `support:<ticketId>:internal`. Le client n'en reçoit jamais aucune copie.
- L'id du ticket est un UUID v4 **généré par le client** (nécessaire au
  contexte FC4 avant création) ; le serveur valide le format et l'unicité.
- Une ligne `SupportTicketKey` a soit `userId`, soit `staffKeyVersion`
  (exactement un des deux).

### 2.3 Messages et fichiers
- Messages : même format que les threads (`content`, `nonce`, `iv`, chiffrés
  avec la clé du canal via `encryptMessageWithContentKey`).
- Pièces jointes : chiffrées avec la clé du canal du message. Contexte d'upload
  `{ supportTicketId, supportChannel }`. `StoredFile.orgId` devient
  facultatif ; un fichier de support porte `supportMessageId` et **n'est pas**
  compté dans le quota d'une organisation. Limites : 25 Mo par fichier,
  200 Mo par ticket.

## 3. Modèle de données (Prisma)

Champs `/// @encrypted` = chiffrement au repos serveur (prisma-field-encryption),
comme le reste du schéma.

```prisma
model ModeratorGrant {
  userId    String   @id
  grantedBy String
  grantedAt DateTime @default(now())
  @@map("moderator_grants")
}

model SupportStaffKey {
  version   Int      @id
  publicKey String   @db.Text
  signature String   @db.Text
  signerId  String
  createdAt DateTime @default(now())
  shares    SupportStaffKeyShare[]
  @@map("support_staff_keys")
}

model SupportStaffKeyShare {
  id                  String          @id @default(cuid())
  version             Int
  staffKey            SupportStaffKey @relation(fields: [version], references: [version], onDelete: Cascade)
  userId              String
  encryptedPrivateKey String          @db.Text /// @encrypted
  createdBy           String
  createdAt           DateTime        @default(now())
  @@unique([version, userId])
  @@index([userId])
  @@map("support_staff_key_shares")
}

enum SupportTicketStatus   { PENDING IN_PROGRESS WAITING_CUSTOMER RESOLVED CLOSED }
enum SupportTicketPriority { LOW NORMAL HIGH URGENT }
enum SupportChannel        { PUBLIC INTERNAL }
enum SupportTicketEventType {
  CREATED CLAIMED TRANSFERRED RELEASED PRIORITY_CHANGED STATUS_CHANGED
  CLOSED_BY_CLIENT REOPENED_BY_CLIENT
}

model SupportTicket {
  id             String                 @id            // UUID v4 fourni par le client
  number         Int                    @unique @default(autoincrement())
  creatorId      String
  creator        User                   @relation("SupportTicketsCreated", fields: [creatorId], references: [id], onDelete: Cascade)
  organizationId String?
  organization   Organization?          @relation(fields: [organizationId], references: [id], onDelete: SetNull)
  titleCipher    String?                @db.Text /// @encrypted
  titleIv        String?                /// @encrypted
  status         SupportTicketStatus    @default(PENDING)
  priority       SupportTicketPriority?
  assigneeId     String?
  assignee       User?                  @relation("SupportTicketsAssigned", fields: [assigneeId], references: [id], onDelete: SetNull)
  lastMessageAt  DateTime               @default(now())
  closedAt       DateTime?
  createdAt      DateTime               @default(now())
  updatedAt      DateTime               @updatedAt
  keys     SupportTicketKey[]
  messages SupportMessage[]
  events   SupportTicketEvent[]
  tags     SupportTicketTag[]
  @@index([creatorId])
  @@index([assigneeId])
  @@index([status, priority])
  @@map("support_tickets")
}

model SupportTicketKey {
  id              String         @id @default(uuid())
  ticketId        String
  ticket          SupportTicket  @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  kind            SupportChannel
  userId          String?        // copie personnelle (créateur) — PUBLIC uniquement
  staffKeyVersion Int?           // copie pour la clé d'équipe
  encryptedKey    String         @db.Text /// @encrypted
  creatorId       String?
  commitment      String?        @db.Text
  signature       String?        @db.Text
  createdAt       DateTime       @default(now())
  @@unique([ticketId, kind, userId])
  @@unique([ticketId, kind, staffKeyVersion])
  @@map("support_ticket_keys")
}

model SupportMessage {
  id         String         @id @default(cuid())
  ticketId   String
  ticket     SupportTicket  @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  channel    SupportChannel
  senderId   String?
  sender     User?          @relation("SupportMessagesSent", fields: [senderId], references: [id], onDelete: SetNull)
  replyToId    String?
  replyMessage SupportMessage?  @relation("SupportMessageReplies", fields: [replyToId], references: [id], onDelete: SetNull)
  replies      SupportMessage[] @relation("SupportMessageReplies")
  content    String         /// @encrypted
  nonce      String         /// @encrypted
  iv         String?        /// @encrypted
  edited     Boolean        @default(false)
  pinned     Boolean        @default(false)   // INTERNAL uniquement
  references Json?          // [{ type: 'user', id }] — mentions, fournies par le client
  createdAt  DateTime       @default(now())
  updatedAt  DateTime       @updatedAt
  files      StoredFile[]
  reactions  SupportMessageReaction[]
  @@index([ticketId, channel, createdAt])
  @@map("support_messages")
}

model SupportMessageReaction {
  id        String         @id @default(uuid())
  messageId String
  message   SupportMessage @relation(fields: [messageId], references: [id], onDelete: Cascade)
  userId    String
  user      User           @relation(fields: [userId], references: [id], onDelete: Cascade)
  emoji     String
  createdAt DateTime       @default(now())
  @@unique([messageId, userId, emoji])
  @@map("support_message_reactions")
}

model SupportTicketEvent {
  id        String                 @id @default(cuid())
  ticketId  String
  ticket    SupportTicket          @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  type      SupportTicketEventType
  actorId   String?
  data      Json?                  // { from?, to?, priority?, status? }
  createdAt DateTime               @default(now())
  @@index([ticketId, createdAt])
  @@map("support_ticket_events")
}

model SupportTag {
  id        String   @id @default(cuid())
  name      String   @unique
  color     String   // #RRGGBB
  createdBy String
  createdAt DateTime @default(now())
  tickets   SupportTicketTag[]
  @@map("support_tags")
}

model SupportTicketTag {
  ticketId String
  ticket   SupportTicket @relation(fields: [ticketId], references: [id], onDelete: Cascade)
  tagId    String
  tag      SupportTag    @relation(fields: [tagId], references: [id], onDelete: Cascade)
  @@id([ticketId, tagId])
  @@map("support_ticket_tags")
}
```

Modifications :
- `StoredFile.orgId` → `String?` (relation facultative) ; ajout de
  `supportMessageId String?` + relation `SupportMessage` (`onDelete: Cascade`)
  et `supportTicketId String?` (pour le plafond par ticket, sans relation).
- `CdnTransfer.orgId` → `String?` également (écart par rapport à cette
  section, qui ne le mentionnait pas) : le transfert réserve son quota
  d'organisation dès l'ouverture (storageQuota.ts), donc un envoi de pièce
  jointe de support — sans organisation — doit pouvoir s'ouvrir avec
  `orgId: null`. Ajout de `supportMessageId String?`, `supportTicketId
  String?`, `supportChannel SupportChannel?` sur `CdnTransfer`, rejoués à la
  finalisation comme les autres destinations.
- `NotificationType` : `SUPPORT_TICKET_NEW`, `SUPPORT_TICKET_ASSIGNED`,
  `SUPPORT_TICKET_REPLY`, `SUPPORT_TICKET_MENTION`, `SUPPORT_TICKET_STATUS`,
  `SUPPORT_TICKET_PRIORITY`.

## 4. DTO

```ts
type SupportUserLite = { id: string; name: string; avatarUrl: string | null };

// Vu par le client (GET /api/support/tickets*)
interface SupportTicketClientDTO {
  id: string; number: number;
  titleCipher: string | null; titleIv: string | null;
  organization: { id: string; name: string } | null;
  status: SupportTicketStatus; priority: SupportTicketPriority | null;
  assignee: SupportUserLite | null;
  createdAt: string; updatedAt: string; lastMessageAt: string; closedAt: string | null;
  myKey: SupportTicketKeyDTO | null;            // copie PUBLIC du créateur
}

// Vu par l'équipe
interface SupportTicketStaffDTO extends Omit<SupportTicketClientDTO, 'myKey'> {
  // publicSignKey : pour que l'équipe vérifie l'enveloppe FC4 de la clé
  // PUBLIC, créée par ce client (§2.2).
  creator: SupportUserLite & { email: string; publicSignKey: string | null };
  tags: { id: string; name: string; color: string }[];
  publicStaffKey: SupportTicketKeyDTO | null;    // PUBLIC pour la clé d'équipe
  internalStaffKey: SupportTicketKeyDTO | null;  // INTERNAL pour la clé d'équipe
  unreadForAssignee?: boolean;                   // facultatif
}

interface SupportTicketKeyDTO {
  kind: 'PUBLIC' | 'INTERNAL'; encryptedKey: string;
  staffKeyVersion: number | null;
  creatorId: string | null; commitment: string | null; signature: string | null;
}

// Même forme que Message des threads, pour que ThreadMessage l'affiche tel quel
interface SupportMessageDTO {
  id: string; ticketId: string; channel: 'PUBLIC' | 'INTERNAL';
  senderId: string | null; sender: SupportUserLite | null;
  content: string; nonce: string; iv: string | null;
  replyToId: string | null;
  replyMessage: { id: string; senderId: string | null; sender: SupportUserLite | null; content: string; nonce: string; iv: string | null } | null;
  edited: boolean; pinned: boolean;
  references: { type: 'user'; id: string }[];
  files: StoredFileDTO[];                      // même forme que pour les threads
  reactions: { id: string; emoji: string; userId: string; user: SupportUserLite }[];
  createdAt: string; updatedAt: string;
}

interface SupportTicketEventDTO {
  id: string; ticketId: string; type: SupportTicketEventType;
  actor: SupportUserLite | null; data: Record<string, unknown> | null; createdAt: string;
}

interface SupportRequesterDTO {
  id: string; name: string; email: string; pseudo: string | null;
  avatarUrl: string | null; job: string | null; description: string | null;
  createdAt: string; publicSignKey: string | null;
  organizations: {
    id: string; name: string;
    role: string | null;                                       // OrgMember.role
    roles: { id: string; name: string; color: string | null; icon: string | null }[];
    joinedAt: string;
  }[];
}
```

## 5. Routes REST (`/api/support`, authentifiées)

### Rôle
- `GET /api/support/me` → `{ userId, role: 'superadmin' | 'admin' | 'moderator' | null }`.

### Clé d'équipe
- `GET /staff-key` (tout utilisateur) → `{ version, publicKey, signature, signerId, signerPublicSignKey } | null` (version courante).
- `GET /staff-key/versions` (équipe) → la même chose pour toutes les versions.
- `GET /staff-key/shares` (équipe) → `{ version, encryptedPrivateKey }[]` (les siennes).
- `POST /staff-key` (super-admin) `{ version, publicKey, signature, shares: { userId, encryptedPrivateKey }[] }` → crée la version (`version` = courante + 1, sinon 409). `shares` doit couvrir chaque membre de l'équipe ayant une `publicKey`, sinon 400 avec la liste manquante.
- `GET /staff-key/missing-shares` (équipe) → `{ version, userId, publicKey }[]` pour les membres ayant une `publicKey` sans copie de cette version.
- `POST /staff-key/shares` (équipe, détenteur de la version) `{ shares: { version, userId, encryptedPrivateKey }[] }` → `createMany skipDuplicates` ; cible = membre actuel de l'équipe uniquement.
- `GET /staff/public-keys` (équipe) → `{ userId, publicKey, publicSignKey }[]` pour chaque membre de l'équipe : nécessaire à la mise en place et à la rotation (§2.1), qui doivent sceller une copie par membre. Ni l'une ni l'autre clé n'est secrète.

### Client
- `POST /tickets` `{ id, titleCipher?, titleIv?, organizationId?, keys: { creator: KeyIn, staff: KeyIn & { staffKeyVersion } }, firstMessage: { content, nonce, iv } }` → `SupportTicketClientDTO & { firstMessageId: string }`. `organizationId` doit être une org dont il est membre. Limites : 10 tickets non fermés par utilisateur, 5 créations par heure. Les fichiers de la description sont joints ensuite via `support:edit-message-files` sur `firstMessageId` (même logique que les threads : upload puis liaison), sans passer par `support:join`/`support:leave` juste pour retrouver cet id.
- `GET /tickets` → `SupportTicketClientDTO[]` (les siens, tri `lastMessageAt desc`).
- `GET /tickets/:id` → équipe (même sur son propre ticket, pour garder accès au canal INTERNAL) : `SupportTicketStaffDTO` ; sinon, créateur : `SupportTicketClientDTO`. Sinon 404.
- `GET /tickets/:id/events` → `SupportTicketEventDTO[]` (client et équipe).
- `GET /tickets/:id/pinned-message` (équipe) → `SupportMessageDTO | null`, le message épinglé courant du canal INTERNAL — pour l'afficher sans dépendre des pages d'historique déjà chargées.
- `POST /tickets/:id/close` (créateur) → `CLOSED` + événement `CLOSED_BY_CLIENT`.
- `POST /tickets/:id/reopen` (créateur, depuis `RESOLVED`/`CLOSED`) → `IN_PROGRESS` si assigné, sinon `PENDING` + `REOPENED_BY_CLIENT`.

### Équipe (`supportMiddleware`)
- `GET /staff/tickets?status=&priority=&assignee=me|none|<userId>&tag=&orgId=&cursor=` → `SupportTicketStaffDTO[]`.
- `POST /tickets/:id/claim` `{ priority, internalKey: KeyIn & { staffKeyVersion } }` → écriture conditionnelle (`assigneeId: null`) ; déjà pris → 409. Statut → `IN_PROGRESS`. L'`internalKey` est ignorée si une clé INTERNAL existe déjà.
- `POST /tickets/:id/internal-key` `{ KeyIn & { staffKeyVersion } }` → crée la clé INTERNAL si absente (création seulement).
- `POST /tickets/:id/transfer` `{ toUserId }` (assigné, admin ou super-admin) → cible = membre de l'équipe ; notif `SUPPORT_TICKET_ASSIGNED`.
- `POST /tickets/:id/release` (assigné, admin ou super-admin) → `assigneeId: null`, `PENDING`.
- `PATCH /tickets/:id` `{ priority?, status? }` (équipe) → événements correspondants. `CLOSED` met `closedAt`.
- `PUT /tickets/:id/tags` `{ tagIds: string[] }`.
- `GET /tags`, `POST /tags` `{ name, color }`, `PATCH /tags/:id`, `DELETE /tags/:id`.
- `GET /tickets/:id/requester` → `SupportRequesterDTO` (créateur du ticket uniquement).
- `GET /staff/members` → `(SupportUserLite & { role: 'superadmin'|'admin'|'moderator'; publicKey: string | null; publicSignKey: string | null })[]`.

### Admin (`/api/admin`, super-admin pour l'écriture)
- `GET /api/admin/moderators` → `string[]`.
- `POST /api/admin/moderators/:id` `{ staffKeyShares?: { version, encryptedPrivateKey }[] }`.
- `DELETE /api/admin/moderators/:id` → supprime aussi ses `SupportStaffKeyShare` s'il n'est plus membre de l'équipe.
- `POST /api/admin/admins/:id` accepte désormais le même `staffKeyShares` facultatif ; `DELETE` supprime les copies dans les mêmes conditions.
- La liste des utilisateurs du panel expose `isModerator`.

`KeyIn = { encryptedKey, commitment?, signature? }` (bornes : encryptedKey ≤ 4096, commitment/signature ≤ 200).

## 6. WebSocket (`src/websocket/routes/support.ts`)

Calqué sur les événements des threads (mêmes contrôles et bornes).
Rooms : `support:<id>` (PUBLIC), `support:<id>:internal` (INTERNAL),
`support-staff` (liste du panel). Les mises à jour de ticket vers le client
passent par la room `user:<creatorId>`.

Client → serveur :
| Événement | Payload | Droit |
|---|---|---|
| `support:join` | `{ ticketId, channel }`, ack `{ messages: SupportMessageDTO[], hasMore } \| { error }` | PUBLIC : créateur ou équipe ; INTERNAL : équipe |
| `support:leave` | `{ ticketId, channel }` | — |
| `support:load-more` | `{ ticketId, channel, before }`, ack idem | idem join |
| `support:send-message` | `{ ticketId, channel, content, nonce, iv, replyToId?, references? }`, ack `{ message } \| { error }` | idem join ; ticket `CLOSED` → refus |
| `support:edit-message` | `{ id, content, iv, references? }` | auteur |
| `support:edit-message-files` | `{ id, files }` | auteur |
| `support:delete-message` | `id` | auteur, admin, super-admin |
| `support:react` | `{ messageId, emoji }`, ack (bascule ajout/retrait comme `add-message-reaction`) | idem join |
| `support:pin-message` | `{ id, pinned }` | équipe, INTERNAL uniquement ; un seul épinglé par ticket |
| `support:typing` | `{ ticketId, channel, isTyping }` | idem join |
| `support:subscribe-staff` | — | équipe → rejoint `support-staff` |

Serveur → client : `support:new-message`, `support:edit-message`,
`support:delete-message` (`{ id, ticketId, channel }`),
`support:reaction-updated` (`{ messageId, reactions }`), `support:pinned`,
`support:typing`, `support:event` (`SupportTicketEventDTO`),
`support:ticket-updated` (DTO projeté selon le destinataire : client →
`SupportTicketClientDTO` sur `user:<creatorId>` ; équipe →
`SupportTicketStaffDTO` sur `support-staff`), `support:ticket-created`
(`support-staff`).

Envoi d'un message `PUBLIC` par le créateur : `WAITING_CUSTOMER` ou
`RESOLVED` → `IN_PROGRESS` si assigné (événement `STATUS_CHANGED`).
`lastMessageAt` mis à jour à chaque message PUBLIC.

## 7. Notifications (jamais de contenu de message)

| Événement | Destinataires | Type |
|---|---|---|
| Ticket créé | toute l'équipe | `SUPPORT_TICKET_NEW` |
| Message client, ticket non assigné | toute l'équipe | `SUPPORT_TICKET_REPLY` |
| Message client, ticket assigné | l'assigné | `SUPPORT_TICKET_REPLY` |
| Mention d'un modérateur par le client | l'assigné + le mentionné (s'il a déjà écrit en PUBLIC dans ce ticket) | `SUPPORT_TICKET_MENTION` |
| Message de l'équipe (PUBLIC) | le client | `SUPPORT_TICKET_REPLY` |
| Mention dans INTERNAL | le mentionné (membre de l'équipe) | `SUPPORT_TICKET_MENTION` |
| Transfert | le nouvel assigné | `SUPPORT_TICKET_ASSIGNED` |
| Changement de statut / urgence | le client | `SUPPORT_TICKET_STATUS` / `_PRIORITY` |

`data` : `{ ticketId, number, channel? }` pour le deep link
(`/support/<id>` côté client, `/support-panel/<id>` côté équipe).

## 8. Front (synco_app)

- Phase 0 : `MessageChannel` (provide/inject) + `ChatTimeline.vue` extraits de
  ThreadView/ThreadMessage/ThreadTextarea, sans changement fonctionnel pour les
  threads.
- `/support` : liste + création + vue ticket (ChatTimeline canal PUBLIC).
- `/support-panel` : liste filtrable + vue ticket (PUBLIC au centre, INTERNAL
  + fiche demandeur à droite, en-tête urgence/statut/tags/assigné/actions).
- Panel admin : bascule du rôle modérateur (super-admin), mise en place et
  rotation de la clé d'équipe.
- Confirmations via `ConfirmDelete.vue`, jamais `alert()`/`confirm()`.
  Sélections de membres/tags via listes déroulantes avec recherche.

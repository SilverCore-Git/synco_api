# 📅 **Feature : Synchronisation bidirectionnelle Google Calendar (Agenda)**

> **Type** : Feature Specification
> **Statut** : v1 implémentée (backend)
> **Date** : 21 Septembre 2026
> **Complexité** : Élevée (OAuth, custody de tokens tiers, sync bidirectionnelle)

---

## Résumé

Un utilisateur peut connecter son compte Google (calendrier `primary`) à son agenda Synco, dans le cadre d'un org donné. Une fois connecté :
- toute création/modification/suppression d'un événement **dans Synco** est répercutée vers Google ;
- toute création/modification/suppression **dans Google Calendar** est répercutée vers Synco (notification push `events.watch`, avec repli sur polling).

Décision produit (voir échange avec le propriétaire, 21/09/2026) : la connexion est **strictement personnelle** — ajoutée comme on ajoute le calendrier d'un collègue via `CalendarAccessGrant`, jamais partagée au niveau de l'org. Un simple lien `.ics` étant structurellement en lecture seule (fichier statique, rien à écrire dedans), le bidirectionnel réel exige une intégration OAuth par fournisseur — Google d'abord, Outlook/Microsoft Graph en v2 en réutilisant le même modèle.

## Modèle de données

- `ExternalCalendarConnection` — un compte Google connecté par un utilisateur pour un org donné (`@@unique([userId, organizationId, provider, externalCalendarId])`). Tokens OAuth chiffrés (AES-256-GCM, clé maître dédiée `SYNCO_GOOGLE_OAUTH_MASTER_KEY`, distincte de celle des webhooks). Porte l'état du canal `watch` et le `syncToken` incrémental.
- `ExternalEventMapping` — correspondance `CalendarEvent` Synco ↔ event Google, dans les deux sens (unique par `(connectionId, externalEventId)` et par `(connectionId, calendarEventId)`).
- `ExternalCalendarOAuthState` — ligne éphémère à usage unique portant PKCE + CSRF `state` entre l'appel authentifié `auth-url` et le callback public de Google.
- `CalendarEvent.source` (`NATIVE` | `EXTERNAL_GOOGLE`) — distingue un event créé dans Synco d'un event matérialisé suite à un pull Google ; les deux sont éditables et se repoussent vers Google (c'est le sens de "bidirectionnel").

## Flux OAuth

Le redirect_uri Google est une **URL fixe** (`${API_PUBLIC_URL}/api/integrations/google-calendar/oauth-callback`), sans `:orgId` — contrainte Google (correspondance exacte avec la console Cloud). Le contexte org/utilisateur voyage dans `state` (id de la ligne `ExternalCalendarOAuthState`), pas dans l'URL. PKCE (`S256`) en plus du `state` pour empêcher l'interception du code d'autorisation. `prompt=consent` forcé à chaque connexion pour garantir un `refresh_token` (sinon Google ne le renvoie qu'à la toute première autorisation jamais donnée par ce compte).

Scope minimal : `calendar.events` + `openid email` (affichage du compte connecté uniquement — pas d'accès à la liste des calendriers ni au reste du compte Google). v1 = calendrier `primary` uniquement, pas de sélection d'un calendrier secondaire.

## Endpoints

Privés (JWT Keycloak, `checkAgendaEnabled` + `getPermission` membre) :
- `GET /api/orgs/:orgId/agenda/external/connections`
- `POST /api/orgs/:orgId/agenda/external/google/auth-url`
- `POST /api/orgs/:orgId/agenda/external/connections/:connectionId/sync`
- `DELETE /api/orgs/:orgId/agenda/external/connections/:connectionId`

Publics (montés avant `authMiddleware`, comme `webhookReception.ts`) :
- `GET /api/integrations/google-calendar/oauth-callback`
- `POST /api/integrations/google-calendar/webhook/:connectionId`

## Sync

- **Pull** : `events.list({ singleEvents: false, syncToken })` — les séries récurrentes reviennent comme maître (+ `recurrence`) et toute occurrence modifiée/annulée revient en plus comme ressource séparée (`recurringEventId` + `originalStartTime`), ce qui correspond exactement au modèle racine/exception de Synco (`recurrenceParentId`/`originalStartAt`). `syncToken` invalidé (410) → purge des events `EXTERNAL_GOOGLE` de ce connecteur puis pull complet.
- **Push** : sur create/update/delete d'un `CalendarEvent` (natif ou importé), `agendaService.ts` déclenche `pushEventChangeToConnections`/`pushDeletedEventToConnections` en fire-and-forget (jamais awaité — un appel Google lent/en échec ne doit jamais bloquer une action Synco).
- **Conflit** : si l'event a changé des deux côtés entre deux pulls, on compare `CalendarEvent.updatedAt` local et `event.updated` Google, la modification la plus récente gagne (pas d'écrasement silencieux aveugle).
- **Watch channel** : renouvelé 24h avant expiration (`googleCalendarSync.ts`, cron `*/5 * * * *`). Sans `API_PUBLIC_URL` HTTPS joignable (dev local sans tunnel), pas de canal possible → repli sur polling toutes les 15 min par le même cron.

## Limitations v1 assumées

- RRULE : seuls `FREQ`/`INTERVAL`/`UNTIL`/`COUNT` sont mappés (voir `googleRRuleMapper.ts`) — `BYDAY`, `RDATE`, règles multiples ne sont pas importés (silencieusement ignorés côté pull plutôt qu'approximés en une règle fausse).
- Attendees Google (adresses email arbitraires) ne sont **pas** mappés vers `EventAttendee` (qui attend un `userId` Synco) — hors scope v1.
- Un seul calendrier par connexion (`primary`) — pas de sélection d'un calendrier secondaire (demanderait le scope `calendar.readonly` en plus pour lister les calendriers).
- Outlook/Microsoft Graph : non fait, prévu en v2 sur le même modèle (`ExternalCalendarProvider` est déjà un enum extensible).
- Pas de queue de retry dédiée (le projet n'a pas d'infra de job queue) — un push en échec est simplement retenté au prochain cycle de sync via le pull normal, pas de garantie de livraison immédiate.

## Points de sécurité

- Refresh token Google = identifiant de compte externe à longue durée de vie → chiffré au repos, jamais loggé, révoqué (`revokeToken`) + supprimé côté Synco à la déconnexion.
- Webhook Google : `X-Goog-Channel-Token` reverifié en temps constant (`safeEquals`) contre un secret généré par Synco (jamais transmis par Google) ; 404 générique sur toute vérification en échec ; le contenu de la notification n'est jamais lu comme une donnée de confiance, il ne fait que déclencher un re-fetch authentifié.
- Toute route de connexion passe par `getPermission` (membre de l'org) — la connexion elle-même reste strictement personnelle (seul son propriétaire peut la lister/synchroniser/supprimer, pas d'override admin en v1).
- `SYNCO_GOOGLE_OAUTH_MASTER_KEY` requis au démarrage (même discipline fail-fast que `SYNCO_WEBHOOK_MASTER_KEY`).

## Prochaines étapes

1. `bun x prisma migrate dev` (ou `db push` en local) pour appliquer les nouveaux modèles.
2. Créer un projet OAuth Google Cloud (type "Application Web"), enregistrer le redirect_uri exact, renseigner `GOOGLE_CALENDAR_CLIENT_ID`/`SECRET`/`API_PUBLIC_URL` en `.env`.
3. Générer `SYNCO_GOOGLE_OAUTH_MASTER_KEY` (`bun run src/utils/googleCalendarCrypto.ts`).
4. Frontend (`synco_app`) : UI "Connecter Google Calendar" dans les paramètres agenda (hors scope de cette session backend).
5. Tests d'intégration (pattern `pentest-2026-09-20.test.ts` : mock `googleapis`, vérifier qu'un membre d'un autre org ne peut ni lister ni supprimer la connexion d'un tiers).

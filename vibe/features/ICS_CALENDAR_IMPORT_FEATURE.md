# 📅 **Feature : Import de calendrier ICS (lien + fichier)**

> **Type** : Feature Specification
> **Statut** : v1 implémentée (backend + frontend)
> **Date** : 21 Septembre 2026
> **Complexité** : Moyenne (fetch tiers SSRF-safe, parsing RRULE, pas de sync bidirectionnelle)

---

## Résumé

Complète l'intégration d'agenda externe (voir `GOOGLE_CALENDAR_SYNC_FEATURE.md`) avec deux nouvelles
façons de connecter un calendrier, à côté de Google OAuth :

- **`ICS_URL`** : l'utilisateur colle un lien ICS/webcal (ce que Google/Outlook/Apple exportent, ou
  n'importe quel autre service). Resynchronisé automatiquement toutes les heures.
- **`ICS_FILE`** : l'utilisateur uploade un fichier `.ics` local. Import ponctuel — pour le
  rafraîchir, il faut ré-uploader via « Remplacer le fichier ».

Les deux sont **strictement en lecture seule** : un fichier/flux ICS est statique, il n'y a rien à y
écrire (contrairement à Google, qui reste bidirectionnel). Le bouton « + » du panneau Calendriers
externes ouvre désormais un choix à trois voies (Lien / Fichier / Google) au lieu de rediriger
directement vers Google.

## Modèle de données

Étend `ExternalCalendarConnection` (voir le doc Google pour le modèle de base) :
- `ExternalCalendarProvider` gagne `ICS_URL` et `ICS_FILE` (deux valeurs distinctes plutôt qu'un
  provider `ICS` + sous-type, pour que chaque branche métier — push possible, resync possible,
  révocation OAuth possible — ne dépende que d'un seul champ `provider`).
- Tous les champs OAuth (`externalAccountEmail`, `accessToken*`, `refreshToken*`, `tokenExpiresAt`,
  `webhookToken`) deviennent nullable — nuls pour ICS_URL/ICS_FILE.
- Nouveau champ `icsUrl String? @db.Text /// @encrypted` — traité comme un secret (certains
  fournisseurs encodent un jeton d'accès dans l'URL elle-même).
- `externalCalendarId` (NOT NULL, fait partie de la contrainte unique) est dérivé différemment par
  provider : `GOOGLE` inchangé · `ICS_URL` = `sha256(url)` · `ICS_FILE` = `crypto.randomUUID()`
  généré une fois à la création, jamais régénéré.
- `CalendarEventSource` gagne `EXTERNAL_ICS`.
- `ExternalEventMapping` est réutilisé tel quel — `externalEventId` = l'UID du VEVENT pour un
  maître, `${uid}#${originalStartAtISO}` pour une occurrence RECURRENCE-ID (pas d'eventId distinct
  côté ICS comme le fait l'API Google).

## Fetch SSRF-safe

`src/utils/ssrfGuard.ts` expose désormais `resolveAndPinHost()` (logique DNS/IP privée réutilisable,
extraite de `validateProxyUrl`) et `validateExternalCalendarUrl()` (HTTPS obligatoire hors dev, pas
d'allowlist — un flux ICS est hébergé par un tiers arbitraire par nature).

`src/services/icsCalendar/icsFetchService.ts` fait le fetch réseau lui-même (jamais délégué à
node-ical) : IP épinglée après résolution DNS, redirections suivies manuellement (max 3, chaque
cible revalidée SSRF — une URL initiale sûre peut rediriger vers une adresse interne), taille de
réponse plafonnée (5 Mo). Revalidé à **chaque** appel, y compris à chaque resync périodique (le DNS
peut rebinder entre deux cycles).

## Parsing & sync

Dépendance `node-ical` (pinnée `0.27.1`, ≥7 jours au moment de l'ajout). `icsSyncService.ts` :
- `parseIcs(text)` — parse via `node-ical.sync.parseICS`, rejette un contenu vide/illisible (évite
  qu'un fetch qui renvoie une page d'erreur vide déclenche un diff qui viderait tout).
- `importIcsText(connection, text)` — pas de sync token possible côté ICS (flux statique) : chaque
  import refait un **diff complet par UID** contre les `ExternalEventMapping` existants, supprime ce
  qui a disparu du flux, upsert le reste. Les overrides RECURRENCE-ID (`event.recurrences`, indexé
  deux fois par node-ical — dédoublonné par référence d'objet) deviennent des exceptions
  (`recurrenceParentId`/`originalStartAt`), même modèle que Google.
- `pullIcsConnection(connection)` — orchestration fetch + import + statut, utilisée par le cron
  (`ICS_URL` uniquement) et la sync manuelle.

`src/services/agenda/icsRRuleMapper.ts` mappe `event.rrule` (wrapper de compatibilité node-ical
autour de rrule-temporal, `.options`/`.origOptions`) vers le `RecurrenceRule` de Synco — même
politique que `googleRRuleMapper.ts` : seuls FREQ/INTERVAL/UNTIL/COUNT sont supportés, tout le reste
(BYDAY, BYMONTHDAY, RDATE, **EXDATE**...) fait échouer le mapping plutôt que d'approximer ; l'event
racine est alors importé comme occurrence isolée (pas de perte, juste pas de récurrence).

**Piège daté (VALUE=DATE)** : node-ical construit les dates `VALUE=DATE` (événements toute la
journée) à **minuit local** (fuseau du serveur qui exécute le parsing), précisément pour que ses
getters *locaux* redonnent le bon jour quel que soit ce fuseau. `icsEventMapper.ts` reconstruit donc
explicitement un minuit UTC à partir des composantes **locales** (`dateOnlyToUtcMidnight`) plutôt que
d'utiliser le Date tel quel — sinon le jour stocké décale d'un jour dès que le serveur ne tourne pas
en UTC.

## Endpoints (ajoutés à `externalCalendarConnections.ts`, ex-`googleCalendarConnections.ts`)

- `POST /:orgId/agenda/external/ics/url` — `{ url, label?, color? }`, valide + fetch + parse avant
  de créer la connexion (jamais de connexion créée sur un lien mort), import initial synchrone.
- `POST /:orgId/agenda/external/ics/upload` — multipart (`icsFile`), fichier reçu en mémoire
  uniquement (`multer.memoryStorage()`, 2 Mo max) — jamais persisté sur disque, seuls les
  `CalendarEvent` qui en résultent comptent.
- `POST /:orgId/agenda/external/connections/:connectionId/replace-file` — ICS_FILE uniquement (409
  sinon), refait le diff complet.
- `.../:connectionId/sync` existant — 409 explicite pour ICS_FILE ("pas de resync auto").

## Cron

`src/scripts/icsCalendarSync.ts` (nouveau fichier, séparé de `googleCalendarSync.ts` — cadence et
modes d'échec différents) : `0 * * * *` (horaire), ne touche que `provider: 'ICS_URL'` — pas
d'équivalent à un canal push côté ICS, le polling horaire est le seul mécanisme de fraîcheur
possible. `ICS_FILE` n'est jamais synchronisé automatiquement.

## Bug latent corrigé au passage

`pushEventChangeToConnections`/`pushDeletedEventToConnections` (googleCalendar/syncService.ts) et le
cron `googleCalendarSync.ts` interrogeaient `ExternalCalendarConnection` sans filtrer par
`provider` — inoffensif tant que seul GOOGLE existait, mais aurait planté (client Google construit
sur une connexion ICS) dès la première connexion ICS d'un utilisateur. Filtré sur `provider: 'GOOGLE'`
dans les trois cas.

## Frontend

`ExternalCalendarsPanel.vue` : le bouton « + » ouvre `AddExternalCalendarModal.vue` (construit sur
`Popup.vue`, jamais de dialogue natif) au lieu de rediriger directement vers Google. Trois onglets
(Lien / Fichier / Google), Google devenant une option parmi d'autres. Icône et actions du menu
« ⋯ » par ligne adaptées au provider (`ICS_URL` : synchroniser + déconnecter ; `ICS_FILE` :
remplacer le fichier + déconnecter ; `GOOGLE` : inchangé).

## Limitations v1 assumées

- Comme pour Google : RRULE limité à FREQ/INTERVAL/UNTIL/COUNT, EXDATE non plus (fait échouer tout
  le mapping de récurrence plutôt que d'être ignoré silencieusement).
- ICS_FILE n'a aucune resynchronisation automatique par design (pas de source à repoller) —
  rafraîchir est une action manuelle.
- Pas de sélection de calendrier secondaire dans un flux multi-calendrier (VCALENDAR unique par
  connexion, comme pour Google v1).

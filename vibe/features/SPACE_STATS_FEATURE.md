# Statistiques (tâches et fichiers) — organisation et spaces

## Où

Paramètres > Statistiques (synco_app, `views/settings/views/StatsSettings.vue`). Sélecteur de
portée : « Toute l'organisation » ou un space ; onglets Tâches / Fichiers ; filtres dans l'URL
(`?scope=org|<spaceId>&tab=tasks|files&range=7d|30d|90d|12m&member=<id>&tags=<id,id>`).
Le menu ⋯ d'un space ouvre ses statistiques. Les paramètres s'ouvrent aussi à qui n'a que
`SPACE_STATS` (`composables/useSettingsAccess.ts`, qui interroge `/stats/scopes`).

## API — `src/routes/stats.ts`, monté sur `/api/orgs/:orgId/stats`

| Route | Garde |
|---|---|
| `GET /scopes` | membre de l'org → `{ org: boolean, spaces: [{ id, name, logo }] }` |
| `GET /tasks` | module Tâches (`checkTodoEnabled`) |
| `GET /files` | module Fichiers (`checkFilesEnabled`) |

Paramètres (Zod, `statsQuerySchema`) : `space` (absent = organisation), `from`, `to` (ISO,
30 j par défaut, 2 ans max, jamais dans le futur), `tz` (IANA), `members`, `tags` (« a,b »).
Granularité automatique : jour ≤ 31 j, semaine ≤ 186 j, mois au-delà.

Code : `src/services/spaceStats/` — `period.ts`, `tasksStats.ts` / `filesStats.ts` (calcul pur,
testé dans `spaceStats.test.ts`), `index.ts` (droits + requêtes Prisma, aucun SQL brut),
`types.ts` (miroir dans `synco_app/.../SpaceStats/statsTypes.ts`).

## Droits

| Permission | Niveau | Effet |
|---|---|---|
| `ORG_STATS` | organisation | portée organisation, détail par space et par membre |
| `SPACE_STATS` | space | portée space (membre du space requis) |
| `STATS_MEMBERS` | space | détail des autres membres en portée space (sinon : sa propre ligne ; filtrer sur autrui → 403) |
| `ORG_STORAGE` | organisation | quota de l'organisation (sinon `quota: null`) |

Toutes accordées par défaut à OWNER / ADMIN seulement.

- Portée space : `filterVisibleFileTree` appliqué (un dossier / fichier en « aucun accès » ne compte pas).
- Portée organisation : tout compte, mais titres de tâches, listes et noms de fichiers n'apparaissent
  que si l'utilisateur pourrait déjà les ouvrir (space dont il est membre ; tâche hors space dont il
  est créateur / assigné ; `canAccessStoredFile(..., 'READ')` pour les plus gros fichiers). Les pièces
  jointes de DM comptent avec les messages.

## Export (côté client, `SpaceStats/statsExport.ts`)

Excel `.xlsx` (SpreadsheetML écrit à la main + writer ZIP maison, une feuille par tableau, en-tête
gras et figé), CSV en `.zip` (un fichier par tableau, « ; », virgule décimale, BOM UTF-8) et JSON
(données brutes + portée + filtres). Valeurs brutes (octets, heures). Vérifié : le `.xlsx` s'ouvre
dans LibreOffice (11 feuilles).

## Historique des tâches (`TaskEvent`)

`Task.statusChangedAt` ne garde que le dernier changement. `task_events` (ajout seul) enregistre
CREATED, STATUS_CHANGED, ARCHIVED/UNARCHIVED, ASSIGNED/UNASSIGNED (`src/services/taskEvents.ts`,
appelé par `createTask`, `updateTask` et la création dans une liste). Sert au temps de cycle
(premier passage « en cours » → terminé) et aux réouvertures. Pas de rattrapage : l'interface
indique « historique enregistré depuis le … ». Supprimer une tâche supprime son historique.

## Indicateurs

Tâches : ouvertes / en cours / terminées / archivées, en retard (même règle que le Kanban :
`dueDate < maintenant`), échéance sous 7 j, non assignées, sans échéance, créées et terminées
sur la période (+ période précédente), délai de résolution (création → terminé, médiane et p90),
temps de cycle, part dans les temps, réouvertures, flux créées/terminées et backlog par tranche,
âge des tâches ouvertes, tâches bloquées « en cours » > 14 j, plus en retard, par membre, par tag
(+ sans tag), avancement des listes, sous-tâches, heatmap jour × heure (heure locale).

Fichiers : nombre, volume, dossiers, ajouts (+ période précédente), dormants (> 6 mois sans
modification), envois et volume cumulé par tranche, familles de type (MIME déclaré par le client),
par membre, dossiers de premier niveau (sous-dossiers compris), plus gros fichiers, origine
(gestionnaire / messages / tâches), lien avec les tâches, volume par tag (via les tâches liées).

## Limites connues

- Volume = taille chiffrée stockée ; le volume cumulé ne voit que les fichiers encore présents.
- Le calcul se fait en mémoire sur toutes les tâches / fichiers du space : à surveiller au-delà
  de quelques dizaines de milliers d'éléments par space.
- Déplacement de tâche entre spaces : les `TaskEvent` gardent le `spaceId` d'origine
  (à mettre à jour par `taskEvent.updateMany({ where: { taskId }, data: { spaceId } })`).

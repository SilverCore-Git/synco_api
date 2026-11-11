# Statistiques d'un space (tâches et fichiers)

## Où

Page dédiée `/:orgId/:spaceId/stats` (synco_app, `SpaceStats.vue`), ouverte depuis :
la barre du space (bouton « Statistiques » sous Fichiers / Tâches), le menu ⋯ du space,
et une icône dans les en-têtes Tâches et Fichiers (ouvre le bon onglet).
Pas dans Paramètres : c'est de la consultation, pas de la configuration, et une page
pleine largeur donne la place aux graphiques, un lien partageable et des filtres dans l'URL
(`?tab=tasks|files&range=7d|30d|90d|12m&member=<id>&tags=<id,id>`).

## API

| Route | Garde |
|---|---|
| `GET /api/tasks/:orgId/spaces/:spaceId/stats` | module Tâches (`checkTodoEnabled`) |
| `GET /api/spaces/:spaceId/stats/files` | module Fichiers (`checkFilesEnabled`) |

Paramètres (Zod, `statsQuerySchema`) : `from`, `to` (ISO, 30 j par défaut, 2 ans max,
jamais dans le futur), `tz` (IANA, Europe/Paris si invalide), `members`, `tags` (listes « a,b »).
Granularité automatique : jour ≤ 31 j, semaine ≤ 186 j, mois au-delà.

Code : `src/services/spaceStats/` — `period.ts` (période, tranches, fuseau),
`tasksStats.ts` / `filesStats.ts` (calcul pur, testé dans `spaceStats.test.ts`),
`index.ts` (droits + requêtes Prisma, aucun SQL brut), `types.ts` (miroir dans
`synco_app/src/views/OrgSpace/components/SpaceStats/statsTypes.ts`).

## Droits

- Membre du space + `VIEW` (comme le gestionnaire de fichiers).
- Détail des autres membres : nouvelle permission de space `STATS_MEMBERS` (OWNER/ADMIN par
  défaut). Sans elle, `members` ne contient que la ligne du demandeur et filtrer sur un autre
  membre renvoie 403.
- Quota de l'organisation : seulement avec `ORG_STORAGE` (sinon `quota: null`).
- Fichiers : `filterVisibleFileTree` appliqué, un dossier / fichier en « aucun accès » ne compte pas.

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

# SR5 — Accord de modèle « une fois » orphelin : encore servi au runtime après la révocation de « toujours », sans moyen de le voir

|  |  |
|---|---|
| **Gravité** | 🟢 Basse |
| **Angle** | Membre (contrôle de ses propres accords), jonction L17-model (cartes d'accord) × réglages IA |
| **Composant** | `synco_api` |
| **Fichiers** | `src/services/ai/modelGrants.ts:75-95` (création : un `once` reste en base quand un `always` suit) · `src/services/ai/modelGrants.ts:140-166` (servi au runtime : `consumedAt: null`, `sessionId` de la conversation **ou** `always`) · `src/services/ai/modelGrants.ts:104-119` (seuls les `always` sont listés et révocables) · `src/routes/aiModelGrants.ts:48-92` (aucune route `GET` par conversation) |
| **Statut** | 🆕 Point noté n° 12 confirmé |

---

## Description

L'utilisateur accorde un modèle « une fois » sur une carte, puis « toujours » sur une carte suivante, avant que
le premier accord soit consommé. Deux lignes coexistent. S'il révoque ensuite l'accord « toujours » dans les
réglages IA (`DELETE …/model-grants/:id`, réservé à `scope = 'always'`), la ligne `once` reste. La route du
runtime la sert encore (`GET /api/runtime/v1/conversations/:sessionId/model-grants`), et le superviseur l'accepte,
puisque sa portée est valide. L'utilisateur ne peut pas la voir : aucune route ne liste les accords d'une
conversation. La route `DELETE …/sessions/:sessionId/model-grants/:id` existe, mais l'app n'a aucun identifiant à
lui donner.

## Scénario

Un membre retire son accord « toujours » pour un modèle coûteux ou d'un fournisseur qu'il ne veut plus utiliser. Dans
la conversation concernée, un sous-agent est encore lancé une fois sur ce modèle.

## Impact

Une utilisation non voulue d'un modèle, dans une seule conversation, dans la liste courante de l'admin (le
filtre sur cette liste reste appliqué). Pas de franchissement de frontière entre utilisateurs.

## Correctif proposé

- À la création d'un `always`, supprimer dans la même transaction les `once` / `conversation` non consommés du
  même `(orgId, userId, provider, modelId)`. À la révocation d'un `always`, supprimer de même ces accords.
- Ajouter `GET …/sessions/:sessionId/model-grants` (propriétaire seulement) pour l'écran « Autorisations de
  cette conversation ».

## Test à ajouter

`modelGrants` (test `.db`) : créer `once` puis `always` pour le même modèle, révoquer `always`, et vérifier que
`runtimeGrants` ne rend plus rien pour la conversation. Le test doit échouer sur le code actuel.

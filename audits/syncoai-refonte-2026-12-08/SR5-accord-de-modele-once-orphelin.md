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

## Correctif

**Statut** : ✅ corrigé le 2026-12-08 (branche `syncoai/L20-cloture`), commit `synco_api` `93a2670`. Sans changement
de schéma Prisma.

- `revokeAlways` : dans la même transaction, la révocation d'un `always` supprime aussi les accords `once` non
  consommés et `conversation` du même `(org, utilisateur, fournisseur, modèle)`. Un `once` déjà consommé, un autre
  modèle ou un autre utilisateur ne sont pas touchés.
- Expiration avec la conversation : déjà assurée (`AiModelGrant.session`, `onDelete: Cascade`).
- `GET /api/orgs/:orgId/ai/sessions/:sessionId/model-grants` (propriétaire seulement, `404` sinon) : accords `once`
  et `conversation` de la conversation, avec `consumed`, bornés à 200. Les identifiants rendus servent à la route de
  retrait existante.

Écart : la création d'un `always` ne supprime pas les `once` de la conversation. La révocation suffit à fermer la faille,
et ce comportement garde le test des trois portées. L'écran « Autorisations de cette conversation » de l'app n'est pas
fait : seule la route existe.

Tests (`src/routes/aiModelGrants.test.ts`, « accord une fois orphelin (revue L20 SR5) ») : `once` puis `always`,
révocation, plus rien n'est servi au runtime (échoue sans le correctif, vérifié) ; périmètre de la révocation ; route
de lecture (propriétaire, `404` pour la conversation d'un autre).

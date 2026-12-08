# SR4 — Course résiduelle : une entrée d'index de recherche peut survivre à la suppression de son message

|  |  |
|---|---|
| **Gravité** | 🟢 Basse |
| **Angle** | Fuites, rétention RGPD (jonction R7 index de recherche × L21c verrou de ligne) |
| **Composant** | `synco_api` |
| **Fichiers** | `src/routes/searchIndexRouter.ts:190-200` (contrôle d'existence puis `create`, sous le verrou du **salon**) · `src/services/searchIndexCleanup.ts:39-42` (`deleteMessageAndIndex` : ne prend **pas** ce verrou) · `src/services/messagesService.ts:39` · `src/websocket/routes/thread.ts` (appel de `deleteMessageAndIndex`) |
| **Statut** | 🆕 Point noté n° 5 confirmé |

---

## Description

L'écriture d'une entrée d'index passe par `inGuardedWrite('thread', …)`. Cette garde verrouille la ligne
`Thread` (`updateMany … keyVersion: { increment: 0 }`), puis vérifie que le message existe avec un `findFirst`
avant de créer l'entrée. La suppression d'un message (`deleteMessageAndIndex`) supprime le message puis ses
entrées d'index, sans toucher à la ligne `Thread`. En `READ COMMITTED`, les deux transactions ne se
sérialisent donc pas :

```
T1 (index)   : lock Thread ; findFirst(message) → existe
T2 (suppr.)  :                                  delete message ; deleteMany index (0 ligne) ; COMMIT
T1 (index)   : create encryptedSearchIndex ; COMMIT            → entrée orpheline
```

## Scénario

Un membre indexe un message au moment où son auteur, ou un modérateur, le supprime : c'est le cas courant,
puisque chaque client indexe ce qu'il reçoit. L'entrée chiffrée (jetons de recherche sous la clé du salon)
reste en base sans message. Rien ne l'efface tant que le salon existe, sauf une rotation de clé
(`deleteStaleIndexForThread`).

## Impact

Rétention au-delà de la suppression demandée (RGPD R7, PC130). Le contenu est chiffré sous la clé du salon, il
ne fuit donc pas vers le serveur. Un membre qui garde la clé peut toutefois retrouver des jetons d'un message
supprimé. Pas d'élévation de droits.

## Correctif proposé

Prendre le même verrou des deux côtés : dans `deleteMessageAndIndex`, verrouiller d'abord la ligne `Thread`
(réutiliser l'helper de verrou de `keyRotationService.ts:69-76`, sans SQL brut) avant `message.delete`. Autre
option : faire suivre la création de l'entrée d'un second contrôle d'existence et supprimer l'entrée si le message a
disparu. Un balayage périodique des entrées orphelines (déjà possible dans
`privacy/searchIndexBackfill.ts`) sert de filet.

## Test à ajouter

`searchIndexRouter` (test `.db`) : ouvrir la transaction d'indexation, la suspendre après le `findFirst` (dépendance
injectée), supprimer le message dans une autre transaction, puis reprendre. Attendu : aucune ligne
`encryptedSearchIndex` pour ce `resourceId`. Le test doit échouer sur le code actuel.

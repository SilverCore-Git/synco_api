# NA6 — Bannissement d'organisation non appliqué au temps réel ni aux contrôles d'appartenance directs

|  |  |
|---|---|
| **Sévérité** | 🟡 Moyenne |
| **OWASP** | API5:2023 — Broken Function Level Authorization |
| **CWE** | CWE-285 — Improper Authorization · CWE-863 — Incorrect Authorization |
| **Fichiers** | [`src/websocket/ws.ts:196-206`](../../src/websocket/ws.ts) · [`src/websocket/routes/dm.ts:115-145`](../../src/websocket/routes/dm.ts) (`sharesOrgWith`) · [`src/routes/dmKeys.ts:26`](../../src/routes/dmKeys.ts) · [`src/websocket/routes/privateMeet.ts:98`](../../src/websocket/routes/privateMeet.ts) · [`src/routes/tasks.ts:241`](../../src/routes/tasks.ts) · [`src/routes/orgs.users.ts:419-555`](../../src/routes/orgs.users.ts) · [`src/index.ts:322-329`](../../src/index.ts) |
| **CVSS 3.1 (estimé)** | 4.3 — `AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:L/A:N` |
| **Statut** | ⚠️ confirmé par revue de code — fonctionnalité ajoutée après le 01/10 (commit `bb202c6`) |

---

## Description et localisation

Le bannissement d'organisation (`Organization.bannedAt`) n'est appliqué qu'à deux endroits :

1. `orgBanMiddleware`, monté sur `/api/orgs/:orgId` ([`index.ts:327`](../../src/index.ts)) ;
2. `resolvePermissionsFull`, qui renvoie `null` pour une org bannie ([`resolvePermission.ts:91`](../../src/utils/resolvePermission.ts)).

Tout chemin qui vérifie l'appartenance **sans passer par `getPermission()`** ignore le bannissement. `grep bannedAt` ne trouve aucune autre occurrence côté organisation. Chemins concernés :

| Chemin | Contrôle utilisé | Effet pour une org bannie |
|---|---|---|
| Connexion Socket.IO : auto-join de `org:<id>` pour **toutes** les adhésions ([`ws.ts:196-203`](../../src/websocket/ws.ts)) | `orgMember.findMany` | les membres reçoivent toujours les diffusions de room de l'org (présence, `member:*`, notifications de messages, événements fichiers…) |
| DM texte, appels, `privateMeet` | `sharesOrgWith()` ([`dm.ts:115`](../../src/websocket/routes/dm.ts)) | la messagerie privée et les appels entre membres d'une org bannie continuent |
| Clés de DM (`/api/dm/:peerId/key`) | `sharesOrgWith()` | idem pour les pièces jointes de DM |
| Tâches (`/api/tasks`, réordonnancement), sessions IA, mentions | `orgMember.findFirst` | selon la route, lecture et écriture restent possibles |
| `POST /api/orgs/users/inviteLink/accept` | aucun | rejoindre une org bannie via un lien existant (`/api/orgs/users/...` passe `orgBanMiddleware` avec `orgId = "users"`) |

Le commentaire d'`index.ts:322-326` affirme que « *les ressources sans orgId dans l'URL sont couvertes par le même refus posé dans resolvePermissionsFull* ». C'est vrai uniquement pour les routes qui l'appellent.

## Impact

- Une organisation bannie pour abus (spam, contenu illicite, fraude) **reste utilisable** pour la coordination temps réel : DM, appels P2P, réception des diffusions de room.
- Incohérence entre la promesse du panel admin (« intégralement bloquée ») et la réalité, d'où un risque juridique si le bannissement répond à une réquisition.

## Preuve de concept / scénario d'exploitation

```text
1. Admin : POST /api/admin/organizations/<O>/ban → 200.
2. Alice et Bob, membres de O uniquement, rechargent l'app : GET /api/orgs/<O> → 403 ORG_BANNED.
3. Leur client Socket.IO se reconnecte : le serveur les remet dans org:<O> (ws.ts:202).
4. Alice émet dm:send-message vers Bob → sharesOrgWith(Alice, Bob) = true → message livré.
5. Alice appelle Bob (call:* / privateMeet:*) → signalisation relayée.
```

## Recommandation de remédiation

1. Centraliser un prédicat `activeMembership(userId, orgId)` qui joint `organization.bannedAt: null`, et l'utiliser partout à la place de `orgMember.findFirst/findMany` nus (règle ESLint `no-restricted-syntax` sur `prisma.orgMember.find*` hors de ce module).
2. Dans `ws.ts`, filtrer l'auto-join : `where: { userId, organization: { bannedAt: null } }`.
3. `sharesOrgWith` : même filtre, et invalider `sharesOrgCache` au bannissement.
4. Au bannissement : `io.in('org:<id>').socketsLeave('org:<id>')` en plus de `notifyOrgBanned`, et refuser `inviteLink/accept` si l'org est bannie.
5. Test de non-régression : org bannie → DM, appel, join de room et acceptation d'invitation refusés.

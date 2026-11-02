# NA5 — Révocation incomplète : jetons LiveKit non coupés, clés de salon et d'espace jamais renouvelées après une expulsion

|  |  |
|---|---|
| **Sévérité** | 🟡 Moyenne |
| **OWASP** | API1:2023 — Broken Object Level Authorization · API2:2023 — Broken Authentication |
| **CWE** | CWE-613 — Insufficient Session Expiration · CWE-324 — Use of a Key Past its Expiration Date |
| **Fichiers** | [`src/services/membershipRevocation.ts:25-133`](../../src/services/membershipRevocation.ts) · [`src/routes/LiveKit.ts:61-82`](../../src/routes/LiveKit.ts) (TTL 2 h) · [`src/routes/ThreadInvites.ts:274-286`](../../src/routes/ThreadInvites.ts) (TTL 12 h) · [`src/routes/admin.ts:294-352`](../../src/routes/admin.ts) (bannissement) |
| **CVSS 3.1 (estimé)** | 5.4 — `AV:N/AC:H/PR:L/UI:N/S:U/C:H/I:N/A:N` |
| **Statut** | ⚠️ confirmé par revue de code — piste « non tranchée » de l'audit du 01/10, désormais confirmée |

---

## Description et localisation

Le service de révocation unifié (correctif QA2/QW3) nettoie bien `membersId`, `ThreadKey`, `WorkspaceKey`, les grants d'agenda, le flux iCal, les rooms Socket.IO et les tickets CDN. Deux angles restent ouverts.

### 1. Appels de groupe LiveKit

`revokeOrgMembership`, `revokeSpaceMembership` et le bannissement de compte (`POST /api/admin/users/:id/ban`) n'appellent jamais `roomService.removeParticipant()`, et ne tiennent aucune liste de jetons à invalider :

```ts
// src/routes/LiveKit.ts:61 — jeton membre
const at = new AccessToken(API_KEY, API_SECRET, { identity: userProfile.id, name: userProfile.name, ttl: '2h' });
// src/routes/ThreadInvites.ts:274 — jeton invité
const at = new AccessToken(API_KEY, API_SECRET, { identity: userProfile.id, name: userProfile.name, ttl: '12h' });
```

Un membre expulsé ou banni **reste dans l'appel en cours**, et peut s'y reconnecter avec le même jeton jusqu'à 2 h (12 h pour un invité) après la sanction. La clé média E2EE est la `ThreadKey` du salon, qu'il a déjà déchiffrée côté client : le chiffrement LiveKit (FC3) ne l'exclut donc pas.

### 2. Absence de rotation des clés symétriques

Supprimer les lignes `ThreadKey`/`WorkspaceKey` de l'utilisateur révoqué l'empêche seulement de **re-télécharger** sa copie. La clé elle-même ne change pas : aucune version 2 n'est générée et redistribuée aux membres restants (un `grep` de `rotat` dans les deux dépôts ne trouve aucun mécanisme ; `aiSessionKey.ts:92` le note explicitement). L'ancien membre conserve la clé en clair dans son client (cache, IndexedDB, mémoire).

## Impact

- **Écoute d'une réunion après expulsion** : un collaborateur licencié et expulsé pendant une réunion continue d'entendre et de voir la suite.
- **Absence de confidentialité persistante après révocation** : tout ciphertext futur du salon ou de l'espace qui parvient à l'ancien membre reste déchiffrable. Exemples : complicité d'un membre restant, fuite de base, sauvegarde, ou toute future régression d'autorisation (la classe dominante des audits précédents).
- Le bannissement « immédiat » promis par le panel admin ne s'applique pas à la voix ni à la vidéo.

## Preuve de concept / scénario d'exploitation

```text
1. Mallory est dans l'appel vocal du salon « CODIR » (jeton LiveKit valable 2 h).
2. L'admin expulse Mallory de l'organisation → 200 ; ses sockets quittent les rooms.
3. Mallory reste connectée au SFU : flux audio/vidéo toujours reçus et déchiffrés.
4. Si sa connexion tombe, son client se reconnecte avec le même jeton tant que `exp` n'est pas atteint.
```

## Recommandation de remédiation

1. Dans `revokeOrgMembership`, `revokeSpaceMembership` et le bannissement : lister les rooms LiveKit actives des salons concernés et appeler `roomService.removeParticipant(room, userId)` (et `RoomServiceClient.updateParticipant` pour retirer `canPublish` à défaut).
2. Raccourcir les TTL (5 à 10 min) et renouveler côté client via `POST /api/livekit/token`, qui revérifie l'accès. Le jeton invité de 12 h doit suivre la même règle.
3. **Rotation des clés** : après tout retrait de membre, marquer la clé « à renouveler » ; le prochain client membre actif génère la version `n+1`, la scelle pour les membres restants (avec enveloppe FC4 signée), et les nouveaux messages ne sont plus chiffrés qu'avec elle. Le schéma porte déjà `version` sur `WorkspaceKey` et `DMConversationKey` ; il faut l'ajouter à `ThreadKey`.
4. Côté LiveKit, utiliser `ExternalE2EEKeyProvider.setKey(newKey, keyIndex)` à la rotation pour que l'appel en cours change de clé.

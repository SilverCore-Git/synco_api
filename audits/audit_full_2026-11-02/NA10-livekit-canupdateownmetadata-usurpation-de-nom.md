# NA10 — Jetons LiveKit avec `canUpdateOwnMetadata` : un participant renomme son identité affichée en cours d'appel

|  |  |
|---|---|
| **Sévérité** | 🔵 Info |
| **OWASP** | API5:2023 — Broken Function Level Authorization |
| **CWE** | CWE-290 — Authentication Bypass by Spoofing (affichage) |
| **Fichiers** | [`src/routes/LiveKit.ts:76-82`](../../src/routes/LiveKit.ts) · [`src/routes/ThreadInvites.ts:280-286`](../../src/routes/ThreadInvites.ts) · `synco_app/src/composables/useLiveKit.ts:325` |
| **CVSS 3.1 (estimé)** | 2.6 — `AV:N/AC:H/PR:L/UI:R/S:U/C:N/I:L/A:N` |
| **Statut** | ⚠️ confirmé par revue de code (impact limité : l'UI s'appuie surtout sur `identity`) |

---

## Description et localisation

Les deux émetteurs de jetons LiveKit accordent `canUpdateOwnMetadata: true` :

```ts
at.addGrant({ roomJoin: true, room: threadId, canPublish, canSubscribe: true, canUpdateOwnMetadata: true });
```

Ce droit permet au participant d'appeler `localParticipant.setName()` / `setMetadata()` / `setAttributes()` et de remplacer le `name` signé dans le jeton par une valeur arbitraire, propagée à tous les participants. Côté app, l'affichage principal passe par `identity` (rapproché de l'annuaire). Mais certains messages utilisent `participant.name` directement, par exemple le toast « *X n'est pas chiffré de bout en bout* » (`useLiveKit.ts:325`), qui sert précisément à alerter sur un participant non chiffré.

## Impact

Un participant (ou un invité via lien) peut se faire passer pour quelqu'un d'autre dans les éléments d'interface qui lisent `name` ou `metadata`. En particulier, il peut faire porter l'alerte « non chiffré » sur le nom d'un autre membre. Impact faible tant que l'UI s'appuie sur `identity`, mais c'est un piège pour tout futur développement.

## Recommandation de remédiation

- Retirer `canUpdateOwnMetadata` des deux grants (aucune fonctionnalité Synco ne l'utilise), ou le restreindre via `canUpdateOwnMetadata: false` + attributs gérés côté serveur.
- Côté app : ne jamais afficher `participant.name` ; toujours résoudre `identity` dans l'annuaire de l'organisation.

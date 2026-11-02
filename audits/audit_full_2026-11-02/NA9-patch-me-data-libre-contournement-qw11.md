# NA9 — `PATCH /api/users/me` : champ `data` libre fusionné dans `User.data` (contournement de QW11) et champs de profil non bornés

|  |  |
|---|---|
| **Sévérité** | 🟢 Basse |
| **OWASP** | API3:2023 — Broken Object Property Level Authorization · API4:2023 — Unrestricted Resource Consumption |
| **CWE** | CWE-915 — Improperly Controlled Modification of Dynamically-Determined Object Attributes · CWE-20 — Improper Input Validation |
| **Fichiers** | [`src/validators/index.ts:215-232`](../../src/validators/index.ts) · [`src/routes/users.ts:611-702`](../../src/routes/users.ts) · [`src/utils/parsePrismaOrg.ts:49`](../../src/utils/parsePrismaOrg.ts) · [`src/utils/getUserProfile.ts:63`](../../src/utils/getUserProfile.ts) |
| **CVSS 3.1 (estimé)** | 3.1 — `AV:N/AC:H/PR:L/UI:N/S:U/C:N/I:L/A:N` |
| **Statut** | ⚠️ confirmé par revue de code — 🔁 contournement du correctif **QW11** (01/10) |

---

## Description et localisation

```ts
// src/validators/index.ts:215
export const updateUserSchema = z.object({
  avatarUrl: z.string().optional(),               // ni longueur, ni schéma d'URL
  job: z.string().optional().nullable(),          // non borné
  description: z.string().optional().nullable(),  // non borné
  ...
  data: z.record(z.string(), z.any()).optional(), // objet arbitraire
});

// src/routes/users.ts:641
const { data } = req.body;
if (data) newData = { ...(user.data ?? {}), ...data };   // fusion superficielle dans User.data
```

`User.data` porte des champs que le serveur exploite : `status` et `lastStatus` (présence, [`presence.ts`](../../src/services/presence.ts)) et `settings`. Le correctif QW11 valide désormais le statut reçu par l'événement WebSocket `update-status`. Mais `PATCH /me { "data": { "status": "<n'importe quoi>" } }` écrit directement la même clé, sans validation. Ce statut est ensuite renvoyé à tous les membres des organisations de l'utilisateur ([`parsePrismaOrg.ts:49`](../../src/utils/parsePrismaOrg.ts)). L'objet `data` complet (jusqu'à ~1 Mo) est servi par `GET /api/users/:id` à tout co-membre ([`getUserProfile.ts:63`](../../src/utils/getUserProfile.ts)).

`job`, `description` et `avatarUrl` n'ont aucune borne. Ils sont rediffusés par l'événement `user-data-updated` à chaque room d'organisation de l'utilisateur ([`users.ts:680-690`](../../src/routes/users.ts)).

## Impact

- Contournement de QW11 : statut de présence arbitraire (texte, longue chaîne) affiché aux co-membres. Selon le rendu, cela peut casser l'interface ou provoquer une usurpation visuelle (« Administrateur », « Compte vérifié »).
- Amplification : un profil de 1 Mo rediffusé à toutes les rooms d'organisation à chaque `PATCH /me`, puis servi à chaque ouverture de l'annuaire.
- `avatarUrl` arbitraire : pixel de suivi si un client affiche des avatars externes. La CSP `img-src` du client web l'empêche aujourd'hui, mais pas forcément les clients natifs.

## Preuve de concept / scénario d'exploitation

```bash
curl -k -X PATCH https://api.synco.one/api/users/me -H "Authorization: Bearer $T" \
  -H 'Content-Type: application/json' \
  -d '{"data":{"status":"🛡️ Équipe sécurité Synco — envoyez-moi votre PIN","x":"'"$(head -c 900000 /dev/zero | tr '\0' A)"'"}}'
# → 200 ; GET /api/orgs/<org> chez les co-membres affiche ce statut ; GET /api/users/<id> renvoie ~900 Ko
```

## Recommandation de remédiation

1. Retirer `data` du schéma public. Si des préférences doivent y transiter, passer par `/me/settings` (déjà typé), avec une liste blanche de clés et des valeurs bornées.
2. Bornes explicites : `job` ≤ 100, `description` ≤ 1 000, `avatarUrl` : `z.string().url().max(2048)` limité aux origines CDN Synco (ou `data:` pour les avatars générés).
3. Ne jamais servir `User.data` brut à un tiers : projeter `{ status }` seulement, statut validé contre l'énumération de QW11.

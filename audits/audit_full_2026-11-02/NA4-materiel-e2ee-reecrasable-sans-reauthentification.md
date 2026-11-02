# NA4 — Matériel cryptographique E2EE réécrasable avec un simple jeton d'accès (`initE2EE`, `pin/migrate`, `publicKey`, `signKey`)

|  |  |
|---|---|
| **Sévérité** | 🟡 Moyenne |
| **OWASP** | API2:2023 — Broken Authentication · API5:2023 — Broken Function Level Authorization |
| **CWE** | CWE-306 — Missing Authentication for Critical Function · CWE-345 — Insufficient Verification of Data Authenticity |
| **Fichiers** | [`src/routes/users.ts:135-174`](../../src/routes/users.ts) (`initE2EE`) · [`:242-264`](../../src/routes/users.ts) (`pin/migrate`) · [`:531-576`](../../src/routes/users.ts) (`publicKey`) · [`:585-608`](../../src/routes/users.ts) (`signKey`) |
| **CVSS 3.1 (estimé)** | 5.4 — `AV:N/AC:H/PR:L/UI:N/S:U/C:L/I:H/A:L` |
| **Statut** | ⚠️ confirmé par revue de code |

---

## Description et localisation

Quatre routes réécrivent l'identité cryptographique du compte. Toutes se contentent du jeton d'accès Keycloak :

| Route | Ce qui est écrasé | Garde existante |
|---|---|---|
| `POST /me/initE2EE` | `publicKey`, `encryptedPrivateKey`, `keyIv`, `pinSalt`, `UserPinSecret` | **aucune** : la route n'exige pas que le compte soit vierge, c'est un `resetE2EE` qui ne purge pas les `ThreadKey` |
| `POST /me/resetE2EE` | idem + purge des `ThreadKey` | aucune ré-authentification (le PIN est oublié par hypothèse, mais le mot de passe ne l'est pas) |
| `POST /me/pin/migrate` | `encryptedPrivateKey`, `keyIv`, `pinSalt`, `verifier`, `wrapSecret` | seulement « le compte est legacy » |
| `PATCH /me/publicKey` | clé publique RSA servie à tous les co-membres | aucune |
| `PATCH /me/signKey` | clé publique de signature FC4 (+ clé privée chiffrée) | aucune (commentaire : « la confiance est portée côté client ») |

```ts
// src/routes/users.ts:154 — initE2EE, sans condition préalable
await prisma.user.update({
  where: { id: userId },
  data: { keyIv: iv, pinSalt, publicKey, encryptedPrivateKey }
});
```

Le commentaire de `signKey` justifie l'absence de contrôle par le TOFU côté client. Or ce TOFU ne protège que les contacts qui ont **déjà** épinglé l'ancienne clé, sur l'appareil où ils l'ont épinglée (IndexedDB). Les nouveaux membres, les nouveaux appareils et les navigateurs purgés adoptent la clé de l'attaquant sans alerte (voir [NF2 côté app](../../../synco_app/audits/audit_full_2026-11-02/NF2-enveloppes-de-cles-fc4-verification-fail-open.md)).

## Impact

Avec un jeton volé (XSS, fuite), sans connaître ni le mot de passe ni le PIN :

- **Destruction de l'identité E2EE** de la victime : `initE2EE` ou `pin/migrate` remplacent `encryptedPrivateKey`, et la victime perd l'accès à tout son historique chiffré (DoS irréversible, aucune sauvegarde serveur de l'ancienne clé).
- **Substitution d'identité** : `publicKey` et `signKey` pointent vers des clés de l'attaquant. Les nouveaux contacts et appareils scellent leurs clés de salon et de DM pour l'attaquant et acceptent des enveloppes signées par lui. C'est le scénario FC1/FC4 du 01/10, à la portée de quiconque détient un jeton de 5 minutes, et plus seulement du serveur.
- Écrasement silencieux : aucune notification au propriétaire (contrairement au changement d'e-mail, qui alerte l'ancienne adresse).

## Preuve de concept / scénario d'exploitation

```bash
# Jeton d'accès de la victime ; paire de clés générée par l'attaquant
curl -k -X POST https://api.synco.one/api/users/me/initE2EE \
  -H "Authorization: Bearer $VICTIM_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"iv\":\"AAAAAAAAAAAAAAAA\",\"pinSalt\":\"v2:attackersalt0\",\"publicKey\":\"$ATTACKER_RSA_JWK\",\"encryptedPrivateKey\":\"$ATTACKER_BLOB\"}"
# → 200 « Security setup completed »
# Au prochain déverrouillage, la victime ne peut plus ouvrir sa clé (PIN de l'attaquant) ;
# un nouveau co-membre qui partage une clé d'espace avec elle la scelle pour l'attaquant.
```

## Recommandation de remédiation

1. `initE2EE` : refuser (`409`) si `publicKey` ou `encryptedPrivateKey` est déjà présent. Le seul chemin de remplacement doit être `resetE2EE`.
2. `resetE2EE`, `PATCH /me/publicKey`, `PATCH /me/signKey` : exiger une **ré-authentification récente**, par exemple un jeton Keycloak émis avec `max_age` court (vérifier `auth_time` < 5 min) ou le mot de passe courant, comme `/me/password`.
3. `pin/migrate` : exiger une preuve de possession de l'ancienne clé, par exemple une signature d'un défi serveur avec la clé privée RSA déverrouillée (la clé publique ne change pas lors d'une migration).
4. Notifier le propriétaire (e-mail + notification in-app) de tout changement de clé, et notifier les co-membres pour qu'ils re-vérifient l'identité.
5. Journaliser ces opérations dans un journal d'audit dédié (sans contenu sensible).

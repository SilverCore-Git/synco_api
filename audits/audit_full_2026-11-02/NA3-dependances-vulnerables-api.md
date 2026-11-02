# NA3 — Dépendances d'exécution vulnérables (body-parser, multer, nodemailer, zod, node-forge…) et `overrides` figés sur des versions désormais vulnérables

|  |  |
|---|---|
| **Sévérité** | 🟠 Élevée |
| **OWASP** | API8:2023 — Security Misconfiguration · A06:2021 — Vulnerable and Outdated Components |
| **CWE** | CWE-1395 — Dependency on Vulnerable Third-Party Component · CWE-400 — Uncontrolled Resource Consumption |
| **Fichiers** | [`package.json`](../../package.json) (`dependencies`, `overrides`) · `bun.lock` · [`src/index.ts:265`, `:296`](../../src/index.ts) (parseurs globaux) |
| **CVSS 3.1 (estimé)** | 7.5 — `AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H` (pire cas : DoS pré-authentification via le parseur JSON) |
| **Statut** | ⚠️ `bun audit --prod` du 02/11/2026 — exploitabilité de chaque avis non démontrée individuellement |

---

## Description et localisation

`bun audit --prod` remonte **79 vulnérabilités (1 critique, 34 hautes, 35 moyennes, 9 basses)** dans l'arbre de production. Le correctif QI3 du 01/10 avait mis à jour la pile Socket.IO/ws ; de nouveaux avis ont été publiés depuis, et certaines versions épinglées dans `overrides` sont elles-mêmes devenues vulnérables (`qs@6.16.0`).

Avis les plus pertinents pour synco_api :

| Paquet (version) | Avis | Chemin d'atteinte dans Synco | Pré-auth ? |
|---|---|---|---|
| `body-parser@2.2.2` (via `express`) | GHSA-27r3-jxmh-p828 — DoS via octets résiduels après un corps compressé | `express.json()` monté **globalement** ([`index.ts:296`](../../src/index.ts)) avant `authMiddleware`, et `express.urlencoded()` ([`index.ts:265`](../../src/index.ts)) ; `inflate` est actif par défaut | **Oui** |
| `multer@2.4.0`, `@fastify/busboy@3.2.0` | GHSA-q7qp-rjg7-q26m, GHSA-xjh9-v7x6-24jw, GHSA-x8mw-p69m-v3mx — DoS multipart | Import de fichier ICS en multipart (`externalCalendarConnections.ts:44`, `multer.memoryStorage()`) | Non (compte requis) |
| `nodemailer@9.1.1` | GHSA-v53p-9fqp-m79j, GHSA-prgh-xp8r-p3m5 (O(n²) addressparser), GHSA-8c8m-p3m8-cjg8 (destinataire libéré d'un commentaire) | `sendEmail({ to })` alimenté par des adresses fournies par l'utilisateur (invitations par e-mail, [NA8](./NA8-relais-d-e-mails-d-invitation-sans-quota.md)) ; Zod `.email()` filtre une grande partie des formes, pas toutes | Non (compte requis) |
| `zod@4.4.3` | GHSA-mrhx-c7xc-m3w5 — épuisement mémoire sur des collections bornées surdimensionnées | Tous les schémas `z.array(...).max(n)` appliqués au corps JSON (1 Mo) | Non |
| `proxy-addr@2.0.7` (critique) | GHSA-jqcg-44mw-7w3h — usurpation d'IP via sous-réseau IPv4-mappé | Seulement si `trust proxy` reçoit un sous-réseau ; ici `TRUST_PROXY_HOPS` est un **nombre** → probablement non exploitable | — |
| `node-forge@0.7.6` (via `apn`) | 13 avis, dont falsification de signature RSA PKCS#1 et contournement `basicConstraints` | Connexion TLS vers APNs (le client vérifie le certificat d'Apple) | Non (réseau) |
| `qs@6.16.0` (épinglé par `overrides`) | GHSA-6pq8-jhm2-2vcw — TypeError non capturée dans `stringify` | Faible | — |
| `form-data`, `fast-xml-parser`, `protobufjs`, `@grpc/grpc-js` | CRLF, entités XML, DoS | Dépendances transitives de `firebase-admin` / `googleapis` | Non |

## Impact

- **Indisponibilité de l'API entière** (REST, WebSocket et PeerJS partagent le même processus) si l'avis `body-parser` est exploitable sans authentification. C'est la même famille d'impact que QW1 et QI3.
- DoS authentifiés via multipart, nodemailer ou zod.
- Affaiblissement potentiel de la validation TLS du canal APNs (`node-forge` 0.7.6 a sept ans de retard).

## Preuve de concept / scénario d'exploitation

Non rejoué. Vérification à faire en environnement isolé pour l'avis le plus grave :

```bash
# Corps gzip valide suivi d'octets résiduels — à adapter selon le détail de l'avis GHSA-27r3-jxmh-p828
printf '{"a":1}' | gzip > body.gz && head -c 50000000 /dev/zero >> body.gz
curl -k -X POST https://localhost:9000/api/anything \
  -H 'Content-Type: application/json' -H 'Content-Encoding: gzip' --data-binary @body.gz
# Observer la consommation CPU/mémoire du processus bun.
```

## Recommandation de remédiation

1. Mettre à jour : `express`/`body-parser` (≥ 2.4.0), `multer` (≥ 2.5.0), `nodemailer` (≥ 10.1.4), `zod` (≥ 4.6.6), `firebase-admin`/`googleapis` (transitifs), et retirer de `overrides` les épinglages devenus obsolètes (`qs`).
2. Remplacer `apn` (abandonné, embarque `node-forge@0.7.6`) par `@parse/node-apn` ou un client HTTP/2 natif.
3. Désactiver la décompression si elle n'est pas utilisée : `express.json({ limit: '1mb', inflate: false })`, et de même pour `urlencoded`.
4. Ajouter `bun audit --prod --audit-level=high` en CI, bloquant, avec une liste d'exceptions justifiées (comme `proxy-addr` tant que `trust proxy` reste numérique).

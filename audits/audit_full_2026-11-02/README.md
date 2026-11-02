# 🔒 Audit de sécurité complet — Synco (`synco_api` + `synco_app`) — 2 novembre 2026

> **Date** : 2 novembre 2026
> **Référentiels** : OWASP API Security Top 10 (2023) · OWASP Top 10 (2021) · OWASP ASVS 4.0.3 (V2, V3, V6, V9) · bonnes pratiques E2EE (modèle de menace « serveur non fiable »)
> **Scope** : `synco_api/src` (≈ 5 400 lignes modifiées depuis le 01/10 sur 105 fichiers), `prisma/schema.prisma`, configuration, dépendances ; `synco_app/src` (≈ 17 300 lignes modifiées depuis le 01/10 sur 185 fichiers), `index.html`, `src-tauri/tauri.conf.json`, `capacitor.config.ts`, dépendances. Priorité au code ajouté après l'audit du 01/10 (aperçus de liens, enveloppes de clés signées FC4, migration PIN v3, tickets PeerJS, bannissement d'organisation, invitation par e-mail, outils IA, SAV côté app) et revérification des correctifs de cet audit.
> **Méthode** : revue de code boîte blanche, lecture des bibliothèques là où le comportement en dépendait (`peer@1.0.2`), audit des dépendances (`bun audit --prod`), exécution de la suite de régression `src/security` (partielle, voir [NA12](./NA12-suite-de-regression-securite-non-executable.md)). Aucune instance de production n'a été testée.
> **Auditeur** : Claude Code — audit autorisé par le propriétaire des dépôts. Branche `audit/full-2026-11-02` (créée depuis `main`) dans les deux dépôts.
> **Documents précédents** : [`../audit_pentest_full_2026-10-01/`](../audit_pentest_full_2026-10-01/README.md) (API) · [`synco_app/audits/audit_pentest_full_2026-10-01/`](../../../synco_app/audits/audit_pentest_full_2026-10-01/README.md) (app)
> **Volet frontend de cette campagne** : [`synco_app/audits/audit_full_2026-11-02/`](../../../synco_app/audits/audit_full_2026-11-02/README.md)

### Préfixes d'identifiants de cette campagne

| Préfixe | Dépôt | Périmètre |
|---|---|---|
| `NA` | `synco_api` | API REST, temps réel (Socket.IO, PeerJS, LiveKit), intégrations, configuration, dépendances |
| `NF` | `synco_app` | Cryptographie côté client (E2EE, PIN, clés), rendu, CSP, plateformes natives, dépendances |

---

## Synthèse exécutive

**18 constats : 1 critique, 3 élevés, 7 moyens, 3 bas, 4 informatifs.**

Le travail de remédiation depuis le 01/10 est conséquent et globalement de bonne qualité. L'historique montre un commit `fix(QA…/QW…/QI…)` ou `fix(FC…/FX…)` pour la quasi-totalité des fiches des deux audits. Plusieurs mécanismes sont désormais solides : révocation unifiée (`membershipRevocation.ts`), filet par handler WebSocket (`safeOn` + validation de payload), copies de clés « create-only », approbation serveur des outils IA mutants, garde SSRF réécrite avec `net.BlockList` et IP épinglée, jetons Keycloak natifs hors de `localStorage`, CSP sans `unsafe-eval`. Les tests statiques de la campagne précédente passent (43/43), de même que les tests WebSocket (9/9).

### Constat dominant

> **Les correctifs E2EE du 01/10 ont posé les bons mécanismes, mais les ont laissés « ouverts par défaut ».** Chaque protection cryptographique ajoutée accepte silencieusement le cas où elle ne s'applique pas, et ce cas reste à la main du serveur, qui est pourtant l'adversaire du modèle de menace.

| Protection ajoutée le 01/10 | Ce qui la rend inopérante face au serveur | Fiche |
|---|---|---|
| PIN v3 + verrou exponentiel | le serveur détient le vérificateur **et** le second facteur : force brute hors ligne en quelques minutes | [NF1](../../../synco_app/audits/audit_full_2026-11-02/NF1-pin-v3-force-brute-hors-ligne-par-le-serveur-persistante.md) |
| Enveloppes de clés signées (FC4 §2) | enveloppe absente, créateur hors annuaire ou première vue → clé acceptée sans vérification | [NF2](../../../synco_app/audits/audit_full_2026-11-02/NF2-enveloppes-de-cles-fc4-verification-fail-open.md) |
| Épinglage TOFU des clés d'identité (FC1) | aucune vérification hors bande ; nouveaux appareils et nouveaux membres épinglent ce que sert le serveur | [NF2](../../../synco_app/audits/audit_full_2026-11-02/NF2-enveloppes-de-cles-fc4-verification-fail-open.md) |
| Ticket PeerJS lié au compte (FC6 §4) | vérifié **après** l'enregistrement : la file de signalisation est livrée à l'imposteur | [NA2](./NA2-peerjs-ticket-verifie-apres-enregistrement.md) |
| Messages chiffrés de bout en bout | les URL qu'ils contiennent partent automatiquement au serveur (aperçus) | [NF3](../../../synco_app/audits/audit_full_2026-11-02/NF3-apercus-de-liens-fuite-des-url-des-messages-e2ee.md) |
| Révocation (QA2/QW3) | pas de rotation de clé, jetons LiveKit valides 2 h à 12 h | [NA5](./NA5-revocation-sans-coupure-livekit-ni-rotation-des-cles.md) |

Le second fil conducteur concerne **l'identité du compte**. Le changement de mot de passe est bien protégé, mais deux chemins équivalents ne le sont pas : le changement d'e-mail ([NA1](./NA1-changement-e-mail-sans-reauthentification-ni-verification.md)) et le remplacement des clés E2EE ([NA4](./NA4-materiel-e2ee-reecrasable-sans-reauthentification.md)). Un jeton d'accès volé de 5 minutes suffit dans les deux cas.

### Les trois urgences

1. **[NA1](./NA1-changement-e-mail-sans-reauthentification-ni-verification.md)** — exiger le mot de passe et un double opt-in sur le changement d'e-mail. C'est la prise de contrôle de compte la plus directe, et elle contourne la liaison nominative des invitations par e-mail ajoutée en octobre.
2. **[NF2](../../../synco_app/audits/audit_full_2026-11-02/NF2-enveloppes-de-cles-fc4-verification-fail-open.md)** — rendre la vérification des enveloppes **obligatoire** pour tout émetteur migré, puis afficher des empreintes vérifiables. Sans cela, FC4 reste ouvert.
3. **[NF1](../../../synco_app/audits/audit_full_2026-11-02/NF1-pin-v3-force-brute-hors-ligne-par-le-serveur-persistante.md)** — décision d'architecture à prendre sur le secret de déverrouillage (HSM/enclave, OPAQUE ou phrase secrète longue). Tant qu'elle n'est pas prise, la documentation et l'UI ne devraient pas affirmer que le serveur ne peut pas lire les messages.

Juste derrière : [NA3](./NA3-dependances-vulnerables-api.md) (DoS pré-authentification possible via `body-parser`, une simple mise à jour), [NA2](./NA2-peerjs-ticket-verifie-apres-enregistrement.md) et [NF3](../../../synco_app/audits/audit_full_2026-11-02/NF3-apercus-de-liens-fuite-des-url-des-messages-e2ee.md).

---

## Périmètre audité

| Zone | Éléments revus | Profondeur |
|---|---|---|
| Authentification & sessions | `authMiddleware` (RS256, issuer, `aud`), handshake et revalidation Socket.IO, routes `/me/*` (e-mail, mot de passe, PIN, clés), Keycloak côté app (stockage des jetons, déconnexion) | Approfondie |
| Contrôle d'accès | moteur `getPermission` / `resolvePermissionsFull`, bannissement compte et org, invitations (lien, e-mail, salon vocal), panel admin et hiérarchie | Approfondie sur le code neuf, échantillonnage sur l'existant |
| Temps réel | `ws.ts`, `wsSafety.ts`, salons/espaces/DM/appels, PeerJS (+ bibliothèque), LiveKit (jetons, E2EE, invités) | Approfondie |
| E2EE | PIN v1/v2/v3, enveloppes FC4, épinglage TOFU, clés de salon/espace/DM/IA, LiveKit E2EE, SAS P2P | Approfondie |
| Injection & rendu | Prisma (aucun `$queryRaw`), Zod (`validateRequest` réaffecte bien `req.body`), `v-html` (2, derrière DOMPurify), `innerHTML` des puces de références, mentions et horodatages, gabarits d'e-mail | Approfondie |
| SSRF & intégrations | aperçus de liens + proxy d'image, garde SSRF, ICS, proxy IA | Approfondie sur les aperçus, échantillonnage sur le reste |
| IA | registre d'outils, approbation des outils mutants, `ask_question` | Ciblée |
| Configuration | Helmet/CSP API, CORS REST et Socket.IO, limiteurs, `trust proxy`, CSP app/Tauri, Capacitor | Approfondie |
| Dépendances | `bun audit --prod` sur les deux dépôts | Automatisée |

**Hors périmètre / non couvert** : instance de production, `synco_cdn` (lu seulement pour les contrats), `Synco_AI_Gateway`, routes `/api/support` (absentes de l'API `main`, voir [NF6](../../../synco_app/audits/audit_full_2026-11-02/NF6-sav-frontend-sans-backend-sur-main.md)), configuration du realm Keycloak (auto-inscription, vérification d'e-mail, politique de mot de passe), binaires Android/iOS/Windows.

---

## Matrice des risques globale

| ID | Dépôt | Titre | Sévérité | CVSS (est.) | Vraisemblance | Statut |
|---|---|---|---|---|---|---|
| [NF1](../../../synco_app/audits/audit_full_2026-11-02/NF1-pin-v3-force-brute-hors-ligne-par-le-serveur-persistante.md) | app + api | PIN v3 : force brute hors ligne par le serveur | 🔴 Critique | 8.7 | Faible (serveur/dump requis) — impact total | ♻️ FC2 |
| [NF2](../../../synco_app/audits/audit_full_2026-11-02/NF2-enveloppes-de-cles-fc4-verification-fail-open.md) | app | Enveloppes FC4 « fail-open », TOFU non vérifiable | 🟠 Élevée | 7.4 | Faible (serveur requis) | ⚠️ FC4 incomplet |
| [NA3](./NA3-dependances-vulnerables-api.md) | api | Dépendances vulnérables (body-parser, multer, nodemailer, zod…) | 🟠 Élevée | 7.5 | Moyenne | ⚠️ |
| [NA1](./NA1-changement-e-mail-sans-reauthentification-ni-verification.md) | api | Changement d'e-mail sans ré-authentification ni vérification | 🟠 Élevée | 7.1 | Moyenne | ⚠️ |
| [NF4](../../../synco_app/audits/audit_full_2026-11-02/NF4-dependances-vulnerables-app.md) | app | Dépendances vulnérables (Capacitor critique, DOMPurify…) | 🟡 Moyenne | 6.1 | À confirmer | ⚠️ |
| [NF3](../../../synco_app/audits/audit_full_2026-11-02/NF3-apercus-de-liens-fuite-des-url-des-messages-e2ee.md) | app + api | Aperçus automatiques : URL des messages E2EE envoyées au serveur | 🟡 Moyenne | 5.7 | Élevée (systématique) | ⚠️ |
| [NA4](./NA4-materiel-e2ee-reecrasable-sans-reauthentification.md) | api | Clés E2EE réécrasables avec un simple jeton | 🟡 Moyenne | 5.4 | Moyenne | ⚠️ |
| [NA5](./NA5-revocation-sans-coupure-livekit-ni-rotation-des-cles.md) | api + app | Révocation sans coupure LiveKit ni rotation des clés | 🟡 Moyenne | 5.4 | Moyenne | ⚠️ |
| [NA2](./NA2-peerjs-ticket-verifie-apres-enregistrement.md) | api | PeerJS : ticket vérifié après l'enregistrement | 🟡 Moyenne | 4.8 | Moyenne (sans compte) | ⚠️ FC6 contourné |
| [NA6](./NA6-bannissement-d-organisation-contournable.md) | api | Bannissement d'org non appliqué au temps réel | 🟡 Moyenne | 4.3 | Moyenne | ⚠️ |
| [NA7](./NA7-apercu-de-lien-oracle-reseau-et-proxy-image-public.md) | api | Aperçus de liens : oracle de scan réseau, proxy d'image public | 🟡 Moyenne | 4.3 | Élevée | ⚠️ |
| [NA8](./NA8-relais-d-e-mails-d-invitation-sans-quota.md) | api | Invitations par e-mail : relais sans quota | 🟢 Basse | 3.5 | Élevée | ⚠️ |
| [NA9](./NA9-patch-me-data-libre-contournement-qw11.md) | api | `PATCH /me` : `data` libre, contournement de QW11 | 🟢 Basse | 3.1 | Élevée | 🔁 QW11 |
| [NF5](../../../synco_app/audits/audit_full_2026-11-02/NF5-csp-connect-src-canaux-d-exfiltration.md) | app | CSP `connect-src` : canaux d'exfiltration | 🟢 Basse | 3.1 | Faible | ⚠️ |
| [NA10](./NA10-livekit-canupdateownmetadata-usurpation-de-nom.md) | api | LiveKit `canUpdateOwnMetadata` : usurpation de nom | 🔵 Info | 2.6 | Faible | ⚠️ |
| [NA11](./NA11-uncaughtexception-processus-maintenu.md) | api | `uncaughtException` avalé | 🔵 Info | — | — | ⚠️ |
| [NA12](./NA12-suite-de-regression-securite-non-executable.md) | api | Suite de régression sécurité non exécutable | 🔵 Info | — | — | ✅ constaté |
| [NF6](../../../synco_app/audits/audit_full_2026-11-02/NF6-sav-frontend-sans-backend-sur-main.md) | app | SAV livré côté app sans API | 🔵 Info | — | — | ⚠️ |

Statuts : ✅ constaté/rejoué · ⚠️ confirmé par revue de code (à valider dynamiquement) · ♻️ persistant depuis un audit précédent · 🔁 contournement d'un correctif antérieur.

### Décompte par sévérité

| Sévérité | NA (api) | NF (app) | Total |
|---|---|---|---|
| 🔴 Critique | 0 | 1 | **1** |
| 🟠 Élevée | 2 | 1 | **3** |
| 🟡 Moyenne | 5 | 2 | **7** |
| 🟢 Basse | 2 | 1 | **3** |
| 🔵 Info | 3 | 1 | **4** |
| **Total** | 12 | 6 | **18** |

### Couverture OWASP API Security Top 10 (2023) / Top 10 (2021)

| Catégorie | Fiches |
|---|---|
| API1 — Broken Object Level Authorization | NA5 |
| API2 — Broken Authentication | NA1, NA2, NA4, NA5 |
| API3 — Broken Object Property Level Authorization | NA9 |
| API4 — Unrestricted Resource Consumption | NA7, NA8, NA9 |
| API5 — Broken Function Level Authorization | NA4, NA6, NA10 |
| API6 — Unrestricted Access to Sensitive Business Flows | NA1, NA8 |
| API7 — Server Side Request Forgery | NA7 |
| API8 — Security Misconfiguration | NA3, NA11 |
| API9 — Improper Inventory Management | NA12, NF6 |
| A02:2021 — Cryptographic Failures | NF1, NF2, NF3 |
| A04:2021 — Insecure Design | NF1, NF3, NF6 |
| A05:2021 — Security Misconfiguration | NF5 |
| A06:2021 — Vulnerable and Outdated Components | NA3, NF4 |

### Points examinés sans constat

- **Injection SQL / Prisma** : aucun `$queryRaw`/`$executeRaw` ; aucun spread de `req.body` vers Prisma (le middleware de validation réaffecte la sortie Zod).
- **JWT** : `RS256` imposé, `issuer` vérifié, `aud` obligatoire en production (fail-fast au démarrage), jeton jamais accepté en query string. Pas d'`alg: none` ni de confusion HS/RS possible.
- **XSS** : deux `v-html` derrière DOMPurify (listes blanches strictes, `class`/`style`/`id` interdits) ; les puces de références n'injectent que des identifiants `[a-zA-Z0-9_-]` et des libellés échappés ; les gabarits d'e-mail échappent tout contenu utilisateur ; le proxy d'image détermine le type par signature binaire (pas de SVG) et pose `nosniff` + `sandbox`.
- **CSRF** : authentification par en-tête `Authorization: Bearer` uniquement (pas de cookie de session), CORS par liste blanche. Les seules routes publiques (webhooks, callbacks OAuth, flux iCal, image d'aperçu) portent leur propre secret.
- **Outils IA** : les outils mutants exécutés côté serveur passent par un état `awaiting_confirmation` côté serveur ; il ne s'agit pas d'une simple confirmation dans l'UI.
- **Invitations vocales** : un invité est refusé d'un salon chiffré s'il n'a pas de clé (FC3 respecté côté serveur).
- **Stockage des jetons** : plus aucun jeton Keycloak dans `localStorage` (seul `userId` y figure).

---

## État des correctifs de l'audit du 01/10

Les fiches du 01/10 ont, pour la quasi-totalité, un commit de correction sur `main`. Vérification par revue de code ciblée (et, quand c'était possible, par les tests existants) :

| Fiches | Constat au 02/11 |
|---|---|
| QA1, QA4 (projection `User`) | ✅ tiennent — tests statiques `pentest-2026-09-20.static` verts |
| QW1 (plantage WS) | ✅ tient (`wsSafety.ts`) — effet de bord : [NA11](./NA11-uncaughtexception-processus-maintenu.md) |
| QA2 / QW3 (révocation) | ✅ en grande partie — reste LiveKit et la rotation : [NA5](./NA5-revocation-sans-coupure-livekit-ni-rotation-des-cles.md) |
| QW5 / QW6 (écrasement de clés) | ✅ tiennent (`createMany({ skipDuplicates: true })` pour `ThreadKey` et `AiSessionKey`, plus d'`upsert` écrasant) |
| QI14 (garde SSRF) | ✅ tient — nouvelle surface d'aperçus : [NA7](./NA7-apercu-de-lien-oracle-reseau-et-proxy-image-public.md) |
| QI3 (dépendances) | 🔁 de nouveaux avis depuis : [NA3](./NA3-dependances-vulnerables-api.md) |
| QW11 (statut de présence) | 🔁 contourné par `PATCH /me` : [NA9](./NA9-patch-me-data-libre-contournement-qw11.md) |
| QA17 (invitations d'org) | ✅ tient — la nouvelle invitation nominative est contournable via [NA1](./NA1-changement-e-mail-sans-reauthentification-ni-verification.md) |
| FC2 (PIN) | ⚠️ partiel : comptes legacy migrés, mais le cœur reste : [NF1](../../../synco_app/audits/audit_full_2026-11-02/NF1-pin-v3-force-brute-hors-ligne-par-le-serveur-persistante.md) |
| FC1 / FC4 (authentification des clés) | ⚠️ partiel : mécanismes en place, mais « fail-open » : [NF2](../../../synco_app/audits/audit_full_2026-11-02/NF2-enveloppes-de-cles-fc4-verification-fail-open.md) |
| FC3 (E2EE LiveKit) | ✅ activé, avec échec fermé côté serveur (`e2eeRequired`) |
| FC6 (identité des pairs) | ⚠️ handshake MAC en place ; ticket contournable : [NA2](./NA2-peerjs-ticket-verifie-apres-enregistrement.md) |
| FC9, FX2, FX4, FX5 | ✅ vérifiées (jetons hors `localStorage`, `FORBID_ATTR` du Markdown, `CapacitorHttp` désactivé, CSP sans `unsafe-eval`) — détail des autres FC/FX dans le [volet app](../../../synco_app/audits/audit_full_2026-11-02/README.md#état-des-fiches-de-laudit-du-0110) |
| FX7 (dépendances app) | 🔁 nouveaux avis : [NF4](../../../synco_app/audits/audit_full_2026-11-02/NF4-dependances-vulnerables-app.md) |
| Autres QA/QW/QI/FX | commits présents ; **non revérifiés dynamiquement**, les tests DB ne s'exécutent pas ([NA12](./NA12-suite-de-regression-securite-non-executable.md)) |

---

## Recommandations prioritaires

**Immédiat (avant la prochaine mise en production)**
1. **NA1** — mot de passe courant + double opt-in pour le changement d'e-mail ; révoquer les sessions après le changement ; ne plus se fier à `User.email` non vérifié (invitations nominatives).
2. **NA3 / NF4** — `bun update` ciblé (`express`/`body-parser`, `multer`, `nodemailer`, `zod`, `@capacitor/*`, `dompurify`, `socket.io-client`) ; `express.json({ inflate: false })` ; `bun audit` bloquant en CI.
3. **NA2** — vérifier le ticket PeerJS sur l'`upgrade` HTTP, avant tout enregistrement.
4. **NA12** — migration Prisma pour les fichiers hérités, puis `src/security` en CI sur base éphémère. Sans cela, aucune régression des correctifs précédents n'est détectable.

**Court terme**
5. **NF2** — enveloppe obligatoire pour les émetteurs migrés ; résolution explicite des créateurs inconnus ; empreintes d'identité vérifiables dans l'UI.
6. **NA4** — ré-authentification récente (`auth_time`) pour `resetE2EE`, `publicKey`, `signKey` ; `initE2EE` refusé sur un compte déjà initialisé ; notification au propriétaire.
7. **NF3** — aperçus désactivés par défaut (au minimum en DM), puis générés côté expéditeur et chiffrés avec le message ; carte liée à l'URL écrite, pas à `og:url`.
8. **NA5** — `removeParticipant` LiveKit dans la révocation, TTL courts, rotation des clés de salon/espace après chaque retrait.
9. **NA6** — prédicat d'appartenance active unique (org non bannie) partout, y compris pour l'auto-join WS et `sharesOrgWith`.

**Moyen terme**
10. **NF1** — décision d'architecture sur le secret de déverrouillage (HSM/enclave avec limitation de débit, OPAQUE, ou phrase secrète Argon2id + clé de récupération).
11. **NA7, NA8, NA9, NF5** — erreurs génériques et ports restreints pour les aperçus ; quotas d'invitation ; schéma `PATCH /me` resserré ; `connect-src` limité aux origines Synco.
12. **NA10, NA11, NF6** — durcissements et gouvernance (grants LiveKit minimaux, arrêt propre sur exception, fusion coordonnée des fonctionnalités entre les deux dépôts).

---

## Méthodologie

1. **Cartographie** : `git log`/`git diff` depuis le dernier commit antérieur au 01/10 (`d4dd43c`) dans les deux dépôts, puis lecture des points d'entrée (`src/index.ts`, montage des routeurs et middlewares, `ws.ts`, `peer.ts`) et des fichiers ajoutés ou fortement modifiés.
2. **Revue boîte blanche** par thème (authentification, contrôle d'accès, temps réel, E2EE, injection/rendu, SSRF, configuration). Pour chaque contrôle serveur, vérification que le client l'appelle réellement et qu'aucun chemin parallèle ne le contourne (leçon de N6/FC2). Pour chaque contrôle client, vérification de ce qui se passe quand la donnée attendue est absente.
3. **Lecture des dépendances** quand la sécurité en dépendait : ordre des événements dans `peer@1.0.2` (NA2).
4. **Outillage** : `bun audit --prod` (deux dépôts), `bun test src/security`. Les dépendances locales ont été resynchronisées (`bun install --frozen-lockfile`, `prisma generate`), sans modification des fichiers suivis. Le `prisma db push` a été **refusé volontairement** : il aurait supprimé des données de la base de développement.
5. **Cotation** : CVSS 3.1 estimé ; quand l'impact E2EE l'impose, la sévérité peut dépasser le score (NF1, NF2), comme lors des campagnes précédentes.

**Limites** : aucune exploitation sur instance réelle ; les constats ⚠️ restent à confirmer dynamiquement. Le comportement du realm Keycloak (réinitialisation vers une adresse non vérifiée, auto-inscription) conditionne la sévérité réelle de NA1 et doit être vérifié sur la configuration de production.

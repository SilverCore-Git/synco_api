# Signature électronique des PDF — conception

Statut : **spec validée** (§11), en cours d'implémentation sur `feat/e-signature`. Dépôts concernés : synco_api, synco_app
(app + page share.synco.one). synco_cdn : pas de code prévu (tickets `up`
existants).

Objectif : dans l'éditeur PDF de Synco,

1. **signer soi-même** un PDF (signature dessinée) ;
2. **préparer une demande** : placer des zones de signature sur les pages,
   générer un **lien public** (sans compte, sans authentification), l'envoyer
   à quelqu'un ; il ouvre le lien, signe, et le PDF signé **remplace
   automatiquement** la version du fichier dans Synco.

Décisions prises (2026-12-24) :

- signature **la plus fiable possible, avec scellement** : chaque signature
  est une vraie signature **PAdES** (ISO 32000 / ETSI EN 319 142), horodatée
  (RFC 3161), complétée pour la vérification long terme (**PAdES-B-LTA**) ;
- lien de signature **public, sans authentification** du signataire ;
- setup : **placement de zones** (un signataire par demande) ;
- création de sa signature : **dessin** seulement (pas de mémorisation).

---

## 1. Rappel de l'existant

- Éditeur PDF : `synco_app/src/components/pdfEditor/` (EmbedPDF 3.7, PDFium
  WASM dans un worker). Le PDF arrive déchiffré en mémoire, ressort en octets,
  le parent rechiffre et envoie (`savePdf`). Sauvegarde **incrémentale** : les
  signatures déjà présentes sont conservées.
- EmbedPDF embarque `@embedpdf/core-signature` et `@embedpdf/plugin-signature` :
  `sign(doc, { field, key, signer, timestampAuthority })` prépare le PDF,
  calcule l'**empreinte** (digest sur le `/ByteRange`), la confie à un
  `CmsSigner` et installe le CMS rendu. **La clé ne voit jamais le PDF, seulement
  l'empreinte.** Validation (`SignatureVerdict`, `LongTermVerdict`) incluse.
  `pkijs`/`asn1js` sont déjà dans `node_modules`.
- Liens de téléchargement (`DOWNLOAD_LINKS_FEATURE.md`) : `ShareLink`, secret
  `S` dans le fragment `#`, `KEK_lien`/`AUTH_lien` par HKDF, DEK ré-emballée
  pour le lien, page anonyme sur `share.synco.one` (origine séparée, CSP
  stricte). **On réutilise toute cette mécanique.**
- Remplacement de contenu : nouveau blob puis bascule de `StoredFile.blobId`
  (§5.1 des liens).

## 2. Ce que « fiable » veut dire ici

Contrainte E2EE : le serveur ne lit jamais le PDF. Il ne peut donc ni poser
la signature, ni vérifier le contenu de ce qu'il signe. Il **peut** en
revanche signer une empreinte, ce qui est exactement le modèle PAdES de
signature à distance.

| Élément | Ce qui le garantit |
|---|---|
| Intégrité : le PDF n'a pas changé depuis la signature | Signature PAdES (CMS CAdES-B sur le `/ByteRange`) |
| Date | Jeton d'horodatage RFC 3161 d'une autorité tierce (TSA) sur la signature, puis horodatage de document |
| Vérifiable dans 10 ans (certificats expirés/révoqués) | DSS (certificats, OCSP/CRL) + horodatage de document → **B-LTA** |
| Qui a signé | Signataire Synco : compte Keycloak authentifié. Signataire externe : identité **déclarée** (nom saisi), détention du lien, journal de preuve (§7) |
| Lisible partout | Acrobat / Foxit / pdfsig affichent la signature et son état |

**Clé de scellement** : un **cachet serveur Synco** (clé privée côté API,
idéalement HSM/KMS plus tard). Chaque signature est émise par ce cachet, avec
le nom du signataire dans `/Name`, le motif (`/Reason`) et l'identifiant de
la demande. Juridiquement, c'est une signature électronique **simple** au sens
eIDAS, scellée et horodatée par Synco. Elle devient un **cachet avancé**
(voire qualifié) si le certificat du cachet est délivré par un prestataire de
confiance (QTSP, liste AATL/EUTL) : c'est une question de certificat, pas de
code (§11, Q1).

Limite assumée du lien sans authentification : quiconque possède l'URL
complète peut signer. La preuve d'identité du signataire externe repose donc
sur la confidentialité du canal par lequel on lui a envoyé le lien. Une
vérification de l'e-mail par OTP pourra être ajoutée plus tard sans toucher
au reste.

## 3. Parcours

### 3.1 Signer soi-même (app)

1. Dans l'éditeur, outil **« Signer »** (icône `bi-pen`), visible si
   `canWrite`.
2. Pad de dessin (pointeur : souris, doigt, stylet ; épaisseur constante,
   effacer, valider). Le tracé sort en PNG transparent, en mémoire seulement.
3. On clique une zone de signature existante, ou on trace un rectangle
   n'importe où (le champ de signature est alors créé).
4. Confirmation : « Je signe ce document en tant que *Nom Prénom* ».
5. `sign()` avec le `CmsSigner` authentifié (§6.1, `self/sign`), et l'API
   horodateur pour la TSA. Ensuite DSS + horodatage de document (§5.3).
6. Les octets signés deviennent la nouvelle version (`savePdf`), annoncée
   comme **nouvelle base** à la session en direct (`onBase`). Les pairs
   rouvrent le PDF signé.

### 3.2 Préparer une demande (app)

1. Bouton **« Demander une signature »** dans la barre de l'éditeur (droit
   d'écriture **et** droit de partage du fichier : mêmes règles que les liens,
   propriétaire ou rang strictement supérieur).
2. Mode placement : on trace une ou plusieurs zones sur les pages. Chaque zone
   devient un **champ de signature AcroForm** dans le PDF
   (`synco-sig-<requestId>-<n>`). Les zones font partie du PDF : aucune
   position n'est stockée côté serveur.
3. Dialogue : libellé de la demande (chiffré, visible du créateur seulement),
   message pour le signataire (scellé sous `KEK_lien`), expiration (défaut
   14 j, max 90 j).
4. Le client enregistre le PDF avec ses champs (sauvegarde normale), tire `S`
   et `requestId`, dérive les clés (§4), ré-emballe la DEK, puis
   `POST /api/orgs/:orgId/signatures`.
5. Le lien `https://share.synco.one/s/<requestId>#<S>` s'affiche avec un
   bouton « Copier ». **Synco n'envoie pas l'e-mail lui-même** : le serveur
   verrait l'URL complète, donc le secret. Le créateur envoie le lien par le
   canal de son choix (même règle que les liens de téléchargement).
6. Tant que la demande est **en attente**, le fichier est **verrouillé** :
   éditeur en lecture seule, toute écriture refusée par l'API (`409
   file_locked_for_signature`). Le signataire signe ainsi exactement le PDF
   préparé. Annuler la demande déverrouille le fichier.

### 3.3 Signer par le lien (share.synco.one)

1. `/s/<requestId>#<S>` : la page dérive `AUTH`/`KEK`, prouve `AUTH`
   (`/open`), reçoit DEK emballée, métadonnées scellées et un ticket CDN
   `down`, télécharge et déchiffre le PDF. Contrôle du manifeste v3 (pas de
   substitution de fichier).
2. Affichage en lecture seule (EmbedPDF, mêmes paquets que l'app), zones à
   signer mises en évidence, message du créateur, nom de l'organisation.
3. Le signataire saisit **nom et prénom** (obligatoire) et dessine sa
   signature. Case : « J'ai lu le document et je le signe électroniquement ».
4. Toutes les zones de la demande reçoivent l'apparence (remplissage visuel),
   puis **une seule signature PAdES** sur la dernière zone scelle le tout.
   `CmsSigner` = `/sign` public (§6.2), TSA = `/timestamp`. Puis DSS +
   horodatage de document.
5. Le PDF signé est rechiffré **sous la même DEK** (nouveaux IV), envoyé par un
   ticket `up` propre à la demande, puis `/complete`. L'API bascule
   `StoredFile.blobId` vers le blob signé, garde l'ancien (`baseBlobId`), passe
   la demande à `SIGNED` et déverrouille le fichier.
6. Le créateur reçoit une notification « *Nom* a signé *fichier* ».
7. Écran final : téléchargement du PDF signé pour le signataire (déjà en
   clair dans sa page).

### 3.4 Ouvrir un PDF signé (app)

À l'ouverture, l'éditeur valide les signatures (`doc.signatures.list()` +
verdicts) et affiche un **bandeau** : « Signé par *Nom* le *date*, document
intact ✓ ». En cas d'échec, un avertissement rouge propose de **restaurer la
version d'avant signature**. Pour une demande, il contrôle aussi que le PDF
signé **commence octet pour octet** par la base préparée (`baseSha256` +
`baseLength`) : le signataire n'a fait qu'ajouter des révisions.

Après une signature, l'éditeur passe le fichier **en lecture seule** :
annoter un PDF signé le ferait apparaître « modifié après signature ». Le
signataire Synco est certifiant (DocMDP P=2 : remplissage de formulaires et
autres signatures seulement).

## 4. Cryptographie

Reprise telle quelle de `DOWNLOAD_LINKS_FEATURE.md` §3, avec des `info`/`aad`
propres à la signature, pour qu'aucun matériel ne passe d'un lien de
téléchargement à une demande de signature :

```
KEK_sig  = HKDF-SHA256(S, info = "synco-sign-kek-v1|"  + requestId)
AUTH_sig = HKDF-SHA256(S, info = "synco-sign-auth-v1|" + requestId)
wrappedDek = "s1:" + b64(iv ‖ AES-GCM(KEK_sig, DEK ; aad = "synco-sign-dek-v1|" + requestId + "|" + fileUid))
```

- Le serveur stocke `SHA-256(AUTH_sig)` (comparaison en temps constant).
- `S` est aussi emballé par la clé de l'espace (`wrappedSecret`) pour que le
  créateur puisse réafficher le lien.
- `requestId` : 16 octets aléatoires en base64url, tiré par le client.

## 5. Signature côté serveur

### 5.1 Service de cachet (`src/services/signature/sealSigner.ts`)

- Interface `SealSigner { certificateChain(): Uint8Array[]; signDigest(digest, algorithm): Promise<Uint8Array /* CMS */> }`,
  implémentée avec `@embedpdf/core-signature/server` (construction du CMS
  CAdES-B détaché) et WebCrypto.
- Clé : `SIGN_SEAL_KEY_PATH` (PKCS#8, ECDSA P-256), chaîne :
  `SIGN_SEAL_CERT_CHAIN_PATH`. L'interface permet de brancher un HSM/KMS sans
  toucher aux routes.
- Dev : script `scripts/sign-dev-ca.ts` qui crée une AC de test + certificat
  de cachet (Acrobat dira « identité inconnue », c'est attendu).

### 5.2 Horodatage (`src/services/signature/tsaClient.ts`)

- Proxy RFC 3161 : le client envoie l'empreinte, l'API interroge la TSA
  (`SIGN_TSA_URLS`, essayées dans l'ordre) et rend le jeton. Seule
  l'empreinte sort.
- **Tiers européens et non commerciaux uniquement** (règle projet). Défaut :
  `http://tss.accv.es:8318/tsa` (ACCV, agence publique de la Generalitat
  Valenciana, ES), puis `http://zeitstempel.dfn.de` (DFN-Verein, réseau de la
  recherche allemand, association). Les deux testées le 2026-12-24
  (`Granted`). FreeTSA écartée (exploitée par un particulier). Vérifier le
  statut qualifié d'ACCV sur la liste de confiance UE avant la prod.
- Le client passe `timestampTrust` avec l'ancre de la TSA, ce qui rejette un
  jeton forgé par l'API.

### 5.3 Long terme (B-LTA)

Après la signature, le client ajoute le DSS (chaîne du cachet, chaîne TSA,
réponses OCSP/CRL relayées par l'API : `/revocation`, mêmes contraintes que la
TSA), puis un horodatage de document. Repli si la révocation n'est pas
joignable : B-T (signature horodatée), et le verdict l'indique.

## 6. API

### 6.1 Authentifiées (app)

| Méthode | Route | Rôle |
|---|---|---|
| `POST` | `/api/orgs/:orgId/signatures` | Créer une demande (fichier, wrappedDek, wrappedSecret, authHash, baseSha256, baseLength, sealedMeta, expiresAt) |
| `GET` | `/api/orgs/:orgId/signatures?fileId=` | Demandes d'un fichier (état, dates, nom du signataire) |
| `GET` | `/api/signatures/:id/secret` | `wrappedSecret` pour réafficher le lien (gestionnaires) |
| `POST` | `/api/signatures/:id/cancel` | Annuler (déverrouille) |
| `GET` | `/api/signatures/:id/proof` | Dossier de preuve (JSON + PDF à venir) |
| `POST` | `/api/signatures/self/sign` | `{ fileId, digest, algorithm }` → CMS. Droit d'écriture sur le fichier revérifié (`getPermission`), fichier non verrouillé |
| `POST` | `/api/signatures/timestamp` | Empreinte → jeton RFC 3161 |
| `POST` | `/api/signatures/revocation` | Relais OCSP/CRL pour le DSS (URL issues des certificats connus seulement) |

### 6.2 Publiques (share.synco.one, sans compte)

Toutes prennent `AUTH_sig` et revérifient : demande `PENDING`, non expirée,
non suspendue, fichier existant, créateur toujours membre avec les droits.

| Méthode | Route | Rôle |
|---|---|---|
| `POST` | `/api/public/signatures/:id/open` | → wrappedDek, sealedMeta, ticket `down`, nom de l'organisation |
| `POST` | `/api/public/signatures/:id/sign` | `{ digest, algorithm, signerName }` → CMS. **3 appels au plus** par demande |
| `POST` | `/api/public/signatures/:id/timestamp` | Empreinte → jeton |
| `POST` | `/api/public/signatures/:id/revocation` | Relais OCSP/CRL |
| `POST` | `/api/public/signatures/:id/upload` | → ticket `up` (taille ≤ base + 5 Mio) |
| `POST` | `/api/public/signatures/:id/complete` | `{ blobId }` → bascule, `SIGNED`, notification |

Limitations : rate limit par IP et par demande. 10 preuves `AUTH` fausses
suspendent la demande (comme `ShareLink`). Corps Zod stricts : empreinte de
32/48/64 octets, algorithmes en liste blanche.

## 7. Modèle de données et preuve

```prisma
enum SignatureRequestStatus { PENDING SIGNED CANCELLED EXPIRED SUSPENDED }

model SignatureRequest {
  id            String   @id            // 16 octets base64url, tiré par le client
  orgId         String
  fileId        String
  createdById   String
  workspaceId   String
  keyVersion    Int
  wrappedSecret String   @db.Text /// @encrypted
  authHash      String
  wrappedDek    String   @db.Text /// @encrypted
  sealedMeta    String   @db.Text      // {label, message, fileName} sous KEK_sig
  baseBlobId    String                 // version préparée, conservée
  baseSha256    String                 // déclaré par le client du créateur
  baseLength    Int
  status        SignatureRequestStatus @default(PENDING)
  expiresAt     DateTime
  signerName    String?  /// @encrypted
  signedBlobId  String?
  signedAt      DateTime?
  signCalls     Int      @default(0)
  failedAuth    Int      @default(0)
  createdAt     DateTime @default(now())
  events        SignatureEvent[]
  @@index([fileId, status])
}

model SignatureEvent {
  id        String   @id @default(uuid())
  requestId String?                   // null pour une signature directe
  fileId    String
  userId    String?                   // signataire Synco
  type      String                    // created, opened, digest_signed, timestamped, completed, cancelled, expired, self_signed
  digest    String?                   // hex de l'empreinte signée
  ip        String?  /// @encrypted
  userAgent String?  /// @encrypted
  at        DateTime @default(now())
}
```

Le **dossier de preuve** = événements horodatés + empreintes signées + chaîne
du cachet + jetons TSA. RGPD : IP et user-agent conservés pour la preuve,
durée à fixer (§11, Q3), purge par le job existant.

Verrou : `StoredFile` est « verrouillé » s'il existe une `SignatureRequest`
`PENDING` non expirée sur lui. Toutes les routes d'écriture de contenu
(remplacement de blob, renommage du contenu, suppression) le vérifient. Un job
passe les demandes expirées à `EXPIRED`.

## 8. Frontend

- `components/pdfEditor/signature/SignaturePad.vue` : pad canvas (pointer
  events, lissage, PNG transparent), réutilisé par l'app et share.
- `services/pdfEditor/pdfSigning.ts` : orchestration commune (remplissage des
  zones, `sign()`, DSS, horodatage de document, contrôle de préfixe),
  paramétrée par les ports (`CmsSigner` authentifié ou public).
- `components/pdfEditor/signature/SignatureRequestDialog.vue`,
  `SignatureZonesLayer.vue` (placement), `SignatureBanner.vue` (verdicts).
- `pdfTools.ts` : outil `sign` ; plugins `signature` + `form` dans
  `PdfEditor.vue`. Le scope lecture seule reste inchangé.
- `share/src` : route `/s/:id` (le build share importe déjà la crypto des
  liens ; on y ajoute EmbedPDF, WASM compris, et `pdfSigning.ts`).
- Styles : variables de `style.css` (thème clair/sombre).

## 9. Sécurité, points vérifiés

- Le serveur ne reçoit que des empreintes, jamais de clair ni `S`.
- Le cachet signe n'importe quelle empreinte qu'on lui présente avec le bon
  `AUTH`. Garde-fous : nombre d'appels plafonné, demande `PENDING` seulement,
  empreinte journalisée, et contrôle de préfixe + validation à chaque
  ouverture côté client (§3.4). Un blob signé non conforme est signalé et
  restaurable.
- Aucune donnée personnelle en clair dans les logs (empreintes en hex
  autorisées).
- Page share : origine séparée, CSP inchangée sauf ce qu'exige le WASM
  (`'wasm-unsafe-eval'`).
- Tests : intégration API (`bun test`) pour création/verrou/annulation/expiration,
  `AUTH` faux et suspension, plafond `sign`, bascule `complete`, droits
  `self/sign`. Côté front : `pdfSigning` (préfixe, validation) sur un PDF de
  test signé par l'AC de dev.

## 10. Découpage

1. **API** : modèle, service de cachet + AC de dev, proxy TSA/révocation,
   routes §6, verrou sur les écritures, job d'expiration, tests.
2. **App, signature directe** : pad, outil « Signer », `pdfSigning.ts`, nouvelle
   base en session, bandeau de vérification.
3. **App, demande** : zones, dialogue, lien, liste/annulation, notification.
4. **share.synco.one** : parcours `/s/:id` complet.
5. **Long terme et preuve** : DSS + horodatage de document (B-LTA), export du
   dossier de preuve en PDF.

## 11. Décisions (2026-12-24)

- **Q1. Certificat du cachet** : AC interne d'abord (script de dev) ; un
  certificat de cachet QTSP **européen** se branchera par configuration.
- **Q2. TSA** : configurable, tiers européens non commerciaux (§5.2).
- **Q3. Après signature** : le PDF passe en **lecture seule** dans Synco
  (re-signer ou nouvelle demande restent possibles).
- **Q4. Conservation de la preuve** : **tant que le fichier existe**
  (cascade à la suppression du `StoredFile`).
- **Q5.** Plusieurs signataires / ordre imposé : hors périmètre pour
  l'instant. Le modèle le permet (plusieurs demandes successives sur un même
  fichier).

## 12. Écarts de l'implémentation (2026-12-24)

Ce qui a été construit diffère du texte ci-dessus sur les points suivants ;
ce paragraphe fait foi.

- **Pas de route `/complete`.** Le signataire finalise l'envoi auprès du CDN
  (`POST {cdn}/v1/uploads/:tid/complete`) : la finalisation de remplacement
  (`completeReplace`) bascule `blobId`, passe la demande `PENDING → SIGNED`
  dans la même transaction (sinon `signature_request_closed`), garde la base
  (`baseBlobId`, hors balayage des orphelins) et notifie le créateur
  (`onSignedPdfStored`). Le ticket `up` est ouvert par `/upload`, seulement
  après au moins un appel `/sign`, avec même `fileUid` et même DEK emballée
  (`sameDataKey`) ; croissance ≤ base + 8 Mio.
- **Zones = champs de signature AcroForm non signés**, posés avec l'outil
  `form-signature` du plugin de formulaires d'EmbedPDF ; pas de nommage
  `synco-sig-…`. Le signataire signe toutes les zones encore vides
  (`listUnsignedFields()`). Pas de tracé à la volée au moment de signer :
  on pose d'abord une zone. Les zones se posent **avant** la première
  signature (DocMDP P=2 interdit d'en ajouter ensuite).
- **Signature directe refusée pendant une session à plusieurs** (et si le
  fichier a changé entre-temps) : une signature scelle une révision précise.
  Le PDF signé est enregistré aussitôt (`save(true)`) ; les pairs qui
  arrivent rouvrent la nouvelle version. Une demande de signature suit la
  même règle.
- **Base exacte d'une demande** : l'éditeur rend les octets de la version
  enregistrée (`prepareSignatureBase`, enregistrement forcé si besoin) ;
  FileViewer relit les métadonnées et refuse si `blobId` a bougé.
- **Demande réservée aux fichiers d'espace** (le secret du lien est gardé
  sous la clé d'espace) ; l'org est celle ouverte.
- **Verrou côté app** : FileViewer lit `GET /api/orgs/:orgId/signatures` à
  l'ouverture ; demande en attente → bandeau (copier le lien, annuler) et
  éditeur remonté sans écriture. `writable = canWrite ∧ droit de session`.
- **Lecture seule après signature** : outils d'annotation, menu et
  raccourcis masqués dès qu'une signature (non horodatage) est présente ;
  signer les zones restantes reste possible.
- **Page share** : `/s/<id>` charge `SignPage.vue` à la demande (le moteur
  PDF n'alourdit pas `/l/<id>`). CSP : `'wasm-unsafe-eval'`, `connect-src
  'self'` (binaire WASM), `img-src blob:`. Le contenu servi est vérifié deux
  fois : manifeste v3 (taille) puis SHA-256 contre `baseSha256`.
  **Déploiement** : l'origine de share doit figurer dans les origines CORS
  du CDN (déjà le cas pour les téléchargements, la liste vaut pour les
  envois aussi).
- **Fichiers** : `SignatureRequestPanel.vue` (bandeau + dialogue) remplace
  `SignatureRequestDialog.vue` ; pas de `SignatureZonesLayer.vue` (le
  `FormLayer` d'EmbedPDF suffit) ; `publicSigning.ts` porte le parcours sans
  compte (tests d'aller-retour dans `publicSigning.test.ts`).
- **Suspension** : après 100 preuves fausses en 24 h (le limiteur de débit
  coupe à 10 par 15 min et par adresse).
- **Pas encore fait** : restauration de la version d'avant signature depuis
  le bandeau, export du dossier de preuve en PDF.

## 13. Multisignature et notification (2026-12-24)

Une zone = un signataire. Une signature ne remplit jamais plusieurs zones.

- **Demande = une zone** : `SignatureRequest.fieldName` (nom du champ,
  chiffré) et `signerLabel` (pour qui, chiffré) ; la méta scellée du lien
  porte aussi `field` et `signerLabel`. Plusieurs demandes en attente sur un
  même fichier, jamais deux sur la même zone (`409 zone_already_requested`).
- **Verrou** : toute demande en attente bloque les modifications ordinaires.
  Restent permis : le PDF signé d'une demande, et la signature d'un membre
  (`POST /api/signatures/self/upload`, événement `SELF_SIGNED` de moins de
  15 min, transfert `selfSigned`). Les deux gardent la DEK (`sameDataKey`)
  et doivent prolonger la version courante : `expectedBlobId` = blob actuel,
  sinon `409 file_changed` (le signataire rouvre et resigne sa zone).
- **Ouverture publique** : la version servie est la version courante ; elle
  doit commencer par la base de la demande (empreinte du préfixe
  `baseLength`), d'autres signataires ayant pu ajouter leurs révisions. Le
  PDF envoyé doit prolonger octet pour octet la version ouverte.
- **Blobs** : une version intermédiaire est supprimée à la bascule, sauf si
  elle est la base d'une demande. 5 appels `sign` par demande.
- **App** : zones numérotées sur la page (`SignatureZoneControl` passé à
  `FormLayer :controls`) : « Signer ici », « Réservée à … » ; bandeau listant
  chaque demande (zone, signataire, copier, annuler) ; dialogue de demande
  avec choix de la zone libre et nom du signataire. Sous verrou, l'éditeur
  s'ouvre en lecture seule plus `doc.sign` / `doc.sign.certify`.
  `sameKeyUpload.ts` (rechiffrement sous la même DEK + envoi CDN) sert à la
  page publique et à l'app.
- **Notification** : à chaque PDF signé par lien, notification `CUSTOM` au
  demandeur : « Document signé — encore N signature(s) en attente » ou
  « Document entièrement signé », `data.route` vers le fichier
  (`/files?select=<id>`), bouton « Ouvrir le PDF ».
- **Limite** : les zones se placent avant le premier lien (sous verrou, plus
  d'ajout de zone).

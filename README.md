# Synco — API

Backend de **Synco**, plateforme de collaboration française et souveraine, chiffrée de bout en bout (E2EE). Il expose l'API REST, le WebSocket temps réel et le serveur PeerJS utilisés par le client [synco_app](../synco_app).

Le serveur ne voit jamais le contenu des messages, des fichiers ni des appels : il stocke des clés publiques, des enveloppes chiffrées et des métadonnées.

## Ce que fait l'API

- **Organisations, espaces, catégories, salons et fils (threads)** : rôles et permissions par espace, invitations, bannissements (utilisateurs et organisations).
- **Messagerie** : messages, réactions, mentions, messages privés (DM), transfert de messages, aperçus de liens (protégés contre le SSRF).
- **E2EE v4 multi-appareil** : enregistrement et liaison d'appareils, enveloppes de clés, retrait d'appareil avec rotation, clé de récupération, rotation d'identité. Récupération par PIN via [synco_keyguard](../synco_keyguard).
- **Fichiers** : métadonnées, quotas et tickets signés (Ed25519) pour les transferts, qui passent par [synco_cdn](../synco_cdn).
- **Tâches** : tableaux Kanban, étiquettes, pièces jointes, archives.
- **Agenda** : calendriers, calendriers externes (ICS), synchronisation bidirectionnelle Google Calendar (OAuth), flux d'agenda, rappels.
- **Assistant IA** : sessions chiffrées, proxy vers les fournisseurs configurés par l'organisation (dont [Synco_AI_Gateway](../Synco_AI_Gateway)), index de recherche.
- **Webhooks** : réception authentifiée, secrets chiffrés, journal d'audit, limitation de débit. Voir [doc/webhook/](doc/webhook/webhook_for_dev.md).
- **Notifications** : push (Firebase Cloud Messaging, APNs), e-mails à la charte Synco, rapports d'activité, présence.
- **SAV (support)** : tickets, modérateurs, notes internes.
- **Administration** : quotas, gestion des organisations et des utilisateurs.
- **Appels** : jetons LiveKit pour les salons vocaux, serveur PeerJS pour le P2P.

## Pile technique

| Domaine | Technologies |
|---|---|
| Runtime | [Bun](https://bun.sh) (Node.js 22+ compatible) |
| Serveur | Express 5, Socket.IO 4, PeerJS server |
| Langage | TypeScript strict |
| Base de données | PostgreSQL 15 + Prisma 6 |
| Chiffrement | Web Crypto / `@noble/curves`, `prisma-field-encryption` (chiffrement au repos) |
| Authentification | Keycloak (JWT vérifiés via JWKS, client d'administration pour les comptes) |
| Validation | Zod |
| Appels | LiveKit (SFU), PeerJS (P2P) |
| E-mail | Nodemailer (SMTP) |
| Tâches planifiées | node-cron |
| Tests | `bun test` |

Sécurité HTTP : Helmet, CORS strict (`ALLOWED_ORIGINS`), limiteurs de débit par famille de routes, garde SSRF, comparaisons à temps constant.

## Démarrage

### Prérequis

- [Bun](https://bun.sh)
- Docker (pour PostgreSQL en local)
- Une instance Keycloak, un serveur LiveKit
- [synco_cdn](../synco_cdn) : **requis**, le serveur refuse de démarrer sans lui
- OpenSSL (pour générer les secrets et le certificat de dev)

### Installation

```bash
bun install
cp .env.example .env       # puis renseigner les valeurs (voir plus bas)
docker compose up -d       # PostgreSQL (127.0.0.1:5432)
bunx prisma migrate dev    # schéma de la base
bun run dev                # API avec rechargement à chaud
```

Le script [setup.sh](setup.sh) automatise l'initialisation d'un poste local. Le certificat HTTPS de dev (autorité locale + certificat serveur) se génère avec [certs/generate_certs.sh](certs/generate_certs.sh) : importez `certs/dev-ca.crt` sur les clients. WebAuthn l'exige.

### Configuration

Toute la configuration passe par `.env`. [.env.example](.env.example) est commenté variable par variable. Les groupes :

| Groupe | Variables |
|---|---|
| Base de données | `DATABASE_URL`, `POSTGRES_*`, `PRISMA_FIELD_ENCRYPTION_KEY` |
| Keycloak | `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `KEYCLOAK_CLIENT_ID`, `KEYCLOAK_ADMIN_*`, `KEYCLOAK_PUBLIC_CLIENT_ID` |
| Administration | `SUPER_ADMIN_ID` |
| Fichiers et CDN | `CDN_URL`, `CDN_INTERNAL_URL`, `CDN_INTERNAL_SECRET`, `CDN_TICKET_*`, `CDN_CALLBACK_LISTEN`, `FM_DATA_DIR` |
| Appels | `LIVEKIT_*`, `PEER_PORT`, `PEER_PUBLISHABLE_KEY`, `PEER_TICKET_SECRET`, `PEER_IS_PROXIED` |
| Webhooks | `SYNCO_WEBHOOK_MASTER_KEY`, `WEBHOOK_MAX_BODY_BYTES` |
| Agenda Google | `SYNCO_GOOGLE_OAUTH_MASTER_KEY`, `GOOGLE_CALENDAR_CLIENT_*`, `API_PUBLIC_URL` |
| Notifications | `FIREBASE_*`, `APNS_*`, `SMTP_*` |
| Réseau | `PORT` (9000), `SOCKETIO_PORT` (3467), `FRONTEND_URL`, `ALLOWED_ORIGINS`, `TRUST_PROXY_HOPS` |
| IA | `AI_GATEWAY_ALLOWED_ORIGINS` |

**Obligatoires en production** (le serveur refuse de démarrer sans) : `NODE_ENV=production`, `KEYCLOAK_CLIENT_ID` (vérification de l'audience des JWT), `TRUST_PROXY_HOPS`, `ALLOWED_ORIGINS`, la configuration CDN et `SUPER_ADMIN_ID`.

> Le port PeerJS ne partage aucun middleware avec l'API (ni JWT, ni CORS, ni limitation de débit) : ne jamais le publier hors du réseau interne.

## Scripts

```bash
bun run dev               # serveur de dev, rechargement à chaud
bun run build             # bundle de production (dist/)
bun run start             # lancer le bundle
bun run type-check        # tsc --noEmit
bun run lint              # ESLint
bun test                  # tests

bun run prisma:migrate    # migrations (dev)
bun run prisma:generate   # client Prisma
bun run prisma:push       # pousser le schéma sans migration
bun run prisma:studio     # interface Prisma Studio

bun run email:preview     # prévisualiser les gabarits d'e-mail (email-previews/)
```

Les tests `*.db.test.ts` (dans `src/security/`) exigent une base PostgreSQL de test. Ceux de `src/security/` rejouent les failles des pentests pour éviter les régressions.

## Structure

```
src/
├── index.ts          # Point d'entrée : middlewares, montage des routes, démarrage
├── routes/           # Routes REST (orgs, spaces, threads, messages, e2eeV4, tasks, agenda, support, ...)
├── websocket/        # Socket.IO : temps réel, présence, notifications de messages
├── middleware/       # Authentification, bannissements, permissions, modules, limiteurs de débit
├── services/         # Logique métier (E2EE v4, e-mails, notifications, agenda, IA, support, ...)
├── cdn/              # Intégration synco_cdn : tickets, transferts, quotas, maintenance
├── controllers/      # Webhooks
├── security/         # Tests de non-régression des audits et pentests
├── scripts/          # Tâches planifiées et migrations ponctuelles
├── peer-server/      # Serveur PeerJS
├── config/           # Permissions, administrateurs, FCM, APNs
├── lib/              # Clients Prisma et Keycloak
├── schemas/ validators/ types/ utils/
prisma/schema.prisma  # Modèle de données (PostgreSQL)
doc/webhook/          # Documentation des webhooks (développeurs et utilisateurs)
audits/               # Rapports d'audit et de correction
vibe/                 # Règles, guide et journal de développement
docker/               # Entrypoint (prisma generate + migrate deploy)
```

## Routes principales

Toutes les routes `/api` passent par la limitation de débit, l'authentification Keycloak et le contrôle des bannissements, sauf celles de réception des webhooks, du CDN (authentification propre) et des intégrations.

| Préfixe | Rôle |
|---|---|
| `/api/users` | Profil, mot de passe, préférences |
| `/api/orgs` | Organisations, membres, rôles, agenda, IA, calendriers |
| `/api/spaces`, `/api/categories`, `/api/threads` | Espaces, catégories, salons et fils |
| `/api/messages`, `/api/reactions`, `/api/mentions` | Messagerie |
| `/api/dm` | Clés et conversations privées |
| `/api/e2ee/v4` | E2EE v4 : appareils, enveloppes, récupération |
| `/api/cdn` | Tickets et transferts de fichiers |
| `/api/tasks` | Tâches |
| `/api/livekit` | Jetons des salons vocaux |
| `/api/notifications`, `/api/activity-reports` | Notifications et rapports |
| `/api/webhooks` | Gestion et réception des webhooks |
| `/api/integrations` | Google Calendar, flux d'agenda |
| `/api/support` | SAV |
| `/api/admin` | Administration |
| `/api/search-index`, `/api/link-preview` | Recherche et aperçus de liens |

Le WebSocket (Socket.IO, chemin `/socket`) diffuse les messages, la présence, les événements de tickets et les notifications d'appareils.

## Déploiement

- **Docker** : le [Dockerfile](Dockerfile) a une cible dev (rechargement à chaud) et une cible de production. [docker/entrypoint.sh](docker/entrypoint.sh) exécute `prisma generate` puis `prisma migrate deploy` avant de lancer le serveur. [docker-compose.yml](docker-compose.yml) fournit PostgreSQL.
- **CI** : [docker_publish.yml](.github/workflows/docker_publish.yml) construit et publie l'image de production sur GitHub Container Registry à chaque push sur `main`. [test_build_on_pr.yml](.github/workflows/test_build_on_pr.yml) vérifie les pull requests.
- **Reverse proxy** : renseigner `TRUST_PROXY_HOPS` à la profondeur réelle du proxy, sinon les limiteurs de débit deviennent des quotas globaux.

## Sécurité

- Chiffrement de bout en bout côté client : le serveur ne détient aucune clé permettant de lire les contenus. Voir la documentation de sécurité de `synco_app` : [doc/securite/](../synco_app/doc/securite/README.md).
- Chiffrement au repos des champs sensibles (`prisma-field-encryption`), secrets de webhooks et jetons Google chiffrés par clés maîtresses dédiées.
- Audits et correctifs : [audits/](audits/).
- Aucune requête SQL brute : tout passe par le constructeur de requêtes Prisma.

## Contribuer

- Pas de travail direct sur `main` : branches `feat/…`, `fix/…`, `refactor/…`, `docs/…`, commits atomiques.
- TypeScript strict, aucun `any`. Entrées validées avec Zod.
- Pas de SQL brut (`$queryRaw`, `$executeRaw`).
- Tout e-mail passe par `buildEmail()` ([emailBuilder.ts](src/services/emailBuilder.ts)), jamais du texte brut ni du HTML écrit à la main.
- Règles et guide de développement : [vibe/RULES.md](vibe/RULES.md) et [vibe/guide.md](vibe/guide.md).

## Dépôts liés

| Dépôt | Rôle |
|---|---|
| [synco_app](../synco_app) | Client web, bureau et mobile |
| [synco_cdn](../synco_cdn) | Stockage des fichiers |
| [synco_keyguard](../synco_keyguard) | Récupération par PIN |
| [synco_extension](../synco_extension) | Extension de navigateur (coffre de clés) |
| [Synco_AI_Gateway](../Synco_AI_Gateway) | Passerelle IA auto-hébergée |

## Support

Pour un problème de sécurité, contactez immédiatement l'équipe SilverCore.

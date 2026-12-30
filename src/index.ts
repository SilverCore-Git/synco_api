// Polyfill to safely serialize BigInts to JSON when returning Prisma models
// This avoids "Do not know how to serialize a BigInt" errors in Express responses
(BigInt.prototype as any).toJSON = function () {
  const num = Number(this);
  return Number.isSafeInteger(num) ? num : this.toString();
};

// Filet de sécurité global : un handler Socket.IO async qui lève sort de
// tout try/catch de l'appelant (Socket.IO ignore la valeur de retour d'un
// handler), et Bun — comme Node ≥ 15 — arrête le processus entier sur un
// rejet non géré. REST, WebSocket et PeerJS partagent ce même processus : un
// seul paquet malformé suffisait à tout arrêter (audit QW1). Journaliser
// plutôt que planter est le choix correct ici : un handler qui lève a déjà
// échoué sans effet de bord persistant (la mutation, elle, est dans la
// transaction/l'await qui a levé).
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException:', err);
});

import https from "https";
import http from "http";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

// `__dirname` n'existe pas en ESM et Bun le fige à la valeur résolue au
// moment du build (bun build --format=esm) plutôt qu'à l'exécution — un
// dist construit sur une machine et déployé sur une autre pointe alors vers
// un chemin qui n'existe pas sur le serveur. `import.meta.url`, lui, reste
// dynamique au runtime même une fois bundlé (cf. incident ENOENT certs/).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
import express from 'express';
import 'dotenv/config';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createCdnAuthFailureLimiter, createCdnUserLimiters } from './middleware/cdnRateLimits.js';

import { handleErrors } from './middleware/auth.js';
import { orgLinksRouter, publicLinksRouter, receivedLinksRouter } from './routes/shareLinks.js';
import { orgSignaturesRouter, publicSignaturesRouter, signaturesRouter } from './routes/signatures.js';

import orgsRouter from './routes/orgs.js';
import { createOrgMemberSearchRouter } from './routes/orgMemberSearch.js';
import aiProxyRouter from './routes/aiProxy.js';
import orgsUsersRouter from './routes/orgs.users.js';
import spacesRouter from './routes/spaces.js';
import dmKeysRouter from './routes/dmKeys.js';
import categoriesRouter from './routes/categories.js';
import threadsRouter from './routes/threads.js';
import threadInvitesRouter from './routes/ThreadInvites.js';
import messagesRouter from './routes/messages.js';
import linkPreviewRouter from './routes/linkPreview.js';
import linkPreviewImageRouter from './routes/linkPreviewImage.js';
import pushActionsRouter from './routes/pushActions.js';
import privacyTombstonesRouter from './routes/privacyTombstones.js';
import usersRouter from './routes/users.js';
import e2eeV4Router from './routes/e2eeV4.js';
import e2eeV5Router from './routes/e2eeV5.js';
import keyRotationsRouter from './routes/keyRotations.js';
import reactionsRouter from './routes/reactions.js';
import LiveKitRouter from './routes/LiveKit.js';
import callTranscriptionsRouter from './routes/callTranscriptions.js';
import CDNRouter from './cdn/cdnRoutes.js';
import systemRouter from './routes/system.js';
import appMinVersionRouter from './routes/appMinVersion.js';
import webhookReceptionRouter from './routes/webhookReception.js';
import { redactWebhookPath } from './middleware/webhookAuth.js';
import { isWebhookReceptionPath } from './utils/webhookRouting.js';
import webhooksRouter from './routes/webhooks.js';
import notificationsRouter from './routes/notifications.js';
import tasksRouter from './routes/tasks.js';
import statsRouter from './routes/stats.js';
import searchIndexRouter from './routes/searchIndex.js';
import adminRouter from './routes/admin.js';
import adminPrivacyRouter from './routes/adminPrivacy.js';
import adminE2eeRouter from './routes/adminE2ee.js';
import mePrivacyRouter from './routes/mePrivacy.js';
import aiSessionsRouter from './routes/aiSessions.js';
import whiteboardsRouter from './routes/whiteboards.js';
import { checkWhiteboardEnabled } from './middleware/whiteboardModule.js';
import aiSessionKeyRouter from './routes/aiSessionKey.js';
import aiChatRouter from './routes/aiChat.js';
import rolesRouter from './routes/roles.js';
import itemAccessRouter from './routes/itemAccess.js';
import agendaRouter from './routes/agenda.js';
import calendarAccessRouter from './routes/calendarAccess.js';
import externalCalendarConnectionsRouter from './routes/externalCalendarConnections.js';
import googleCalendarIntegrationRouter from './routes/googleCalendarIntegration.js';
import agendaFeedRouter from './routes/agendaFeed.js';
import mentionsRouter from './routes/mentions.js';
import activityReportsRouter from './routes/activityReports.js';
import supportRouter from './routes/support.js';
import { isAiRuntimeChannelApiPath, mountAiRuntimeBeforeAuth, mountAiRuntimeUserRoutes } from './routes/aiRuntimeMounts.js';
import { attachRuntimeStream } from './services/aiRuntime/runtimeStream.js';
import { AI_LIMIT_PER_MIN, aiLimitBucket, createAiKeySyncLimiters, isAiKeySyncExpressRequest, isAuthenticatedAiApiRequest, isRuntimeChannelPath, runtimeChannelLogPath } from './services/aiRuntime/runtimeHttpPolicy.js';
import { startAiRuntimeMaintenance } from './services/aiRuntime/runtimeMaintenance.js';

import './websocket/ws.js';
import './peer-server/peer.js';
import './scripts/agendaReminders.js';
import './scripts/googleCalendarSync.js';
import './scripts/icsCalendarSync.js';
import './scripts/activityReports.js';
import authMiddleware from './middleware/authMiddleware.js';
import adminMiddleware from './middleware/adminMiddleware.js';
import banMiddleware from './middleware/banMiddleware.js';
import orgBanMiddleware from './middleware/orgBanMiddleware.js';
import { fileManager } from './cdn/FileManager.js';
import { cdnConfig } from './cdn/cdnConfig.js';
import { startCdnCallbackServer } from './cdn/cdnInternalServer.js';
import { startCdnMaintenance } from './cdn/cdnMaintenance.js';
import { startCallTranscriptMaintenance } from './services/callTranscripts/callTranscriptMaintenance.js';
import { startPrivacyPurges } from './privacy/purgeEngine.js';
import { PURGE_TASKS } from './privacy/purgeTasks.js';
import { startPqUpgradePlanner } from './services/keyRotation/pqUpgradePlanner.js';
import { startPrivacyMaintenance } from './privacy/privacyMaintenance.js';


const app = express();

// Needed as soon as a reverse proxy (nginx, Traefik, load balancer) sits in
// front of this API: without it, req.ip returns the proxy's IP for every
// request and IP-based rate limiting is effectively shared across all
// clients (see audit M2). A bounded number of trusted hops — never `true`,
// which would trust the whole client-supplied X-Forwarded-For chain.
if (process.env.TRUST_PROXY_HOPS) {
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));
}

// Tous les fichiers passent par synco_cdn : configuration incomplète =
// démarrage refusé (cf. src/cdn/cdnConfig.ts et .env.example).
cdnConfig();

const PORT = Number(process.env.PORT) || 3000;
const USE_HTTPS = process.env.API_USE_HTTPS !== 'false';

// NODE_ENV=development expose les messages d'erreur internes bruts (voir
// middleware/auth.ts::handleErrors) — un rappel explicite au démarrage plutôt
// qu'une découverte silencieuse en déploiement (cf. audit LOW-A). Le code de
// bascule lui-même est déjà fail-safe : toute valeur autre que 'development'
// (y compris NODE_ENV absent) retombe sur le message générique de production.
if (process.env.NODE_ENV === 'development') {
  console.warn('[API] NODE_ENV=development — les erreurs internes détaillées sont exposées. Ne jamais utiliser en dehors du développement local.');
}

// Fail-fast plutôt qu'avertissement : les correctifs M2 (trust proxy) et M4
// (claim `aud`) sont tous deux conditionnés à une variable d'environnement,
// donc silencieusement INACTIFS si elle manque — le code se comporte alors
// exactement comme avant le correctif. Un démarrage qui échoue est visible ;
// un warn noyé dans un flux de logs ne l'est pas (audit P14).
if (process.env.NODE_ENV === 'production') {
  const REQUIRED_IN_PRODUCTION = [
    'TRUST_PROXY_HOPS',    // sans elle, tous les quotas par IP deviennent globaux
    'KEYCLOAK_CLIENT_ID',  // sans elle, le claim `aud` n'est pas vérifié
    'ALLOWED_ORIGINS',
    'SUPER_ADMIN_ID',      // sans elle, repli sur un UUID codé en dur
  ];
  const missing = REQUIRED_IN_PRODUCTION.filter(v => !process.env[v]);
  if (missing.length > 0) {
    throw new Error(
      `Variables d'environnement requises en production : ${missing.join(', ')} — voir .env.example`
    );
  }
}

// Create HTTP or HTTPS server based on configuration
let server;
if (USE_HTTPS) {
  try {
    const sslOptions = {
      key: fs.readFileSync(path.join(__dirname, '../certs/server.key')),
      cert: fs.readFileSync(path.join(__dirname, '../certs/server.crt'))
    };
    server = https.createServer(sslOptions, app);
    console.log('[API] Using HTTPS server');
  } catch (error) {
    console.log('[API] SSL certificates not found, using HTTP server');
    server = http.createServer(app);
  }
} else {
  server = http.createServer(app);
  console.log('[API] Using HTTP server');
}

// Flux de notifications du Synco AI Runtime (WebSocket sortant du runtime, GET /api/runtime/v1/stream).
attachRuntimeStream(server);

// Middleware
// Le format 'dev' loggue l'URL complète, query string incluse. On redéfinit
// le token `:url` pour ne jamais logger la query string, quelle que soit la
// route (secrets de liens, cf. audit MED-C), ni le token d'un webhook dans
// le chemin lui-même — seul segment de `req.originalUrl` qui porte un secret
// hors query string (audit QI15).
// Canal interne du Synco AI Runtime : gabarit de route seulement, jamais les identifiants (docs/plan/04 §7).
morgan.token('url', (req: express.Request) => {
  const path = (req.originalUrl ?? req.url ?? '').split('?')[0];
  return isRuntimeChannelPath(path) ? runtimeChannelLogPath(path) : redactWebhookPath(path);
});
app.use(morgan('dev'));
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  // COOP/COEP restent désactivés délibérément : cette API sert des ressources
  // (appels LiveKit) intégrées cross-origin par synco_app, qui n'envoient pas
  // les en-têtes CORP nécessaires pour survivre à un COEP strict (cf. audit
  // HIGH-C).
  crossOriginOpenerPolicy: false,
  crossOriginEmbedderPolicy: false,
  // API JSON pure : aucune page HTML n'est censée être servie ni chargée dans
  // une frame, donc une CSP minimale et frameguard n'ont aucun coût fonctionnel.
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
  frameguard: { action: 'deny' }
}));

// Configuration CORS sécurisée
const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || frontendUrl.split(',') || [frontendUrl];
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      console.warn(`[CORS] Origine refusée: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  // X-Synco-Plan : en-tête facultatif des routes de création pour l'exécution d'un plan d'action (12 §8.5).
  // X-Synco-App-Version : version de l'app (D59). À déployer AVANT l'app qui l'envoie, sinon le navigateur bloque tout.
  // X-Synco-Reauth : réauthentification récente exigée par l'app pour les actions RGPD destructrices (R11, PC167).
  // X-Link-Auth : preuve d'accès d'un lien de téléchargement (share.synco.one).
  // X-Signature-Auth : preuve d'accès d'une demande de signature (même page).
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Synco-Plan', 'X-Synco-Reauth', 'X-Link-Auth', 'X-Signature-Auth', 'X-Synco-App-Version'],
  // Sans ça, le navigateur masque Retry-After au front (cross-origin), qui ne
  // pourrait alors pas afficher le décompte d'un 429.
  exposedHeaders: ['Retry-After', 'RateLimit-Reset'],
  optionsSuccessStatus: 200
}));

// Rate Limiting pour protéger contre les attaques par force brute et DoS
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // Limite raisonnable pour une utilisation normale
  // Le CDN a ses propres quotas (cf. middleware/cdnRateLimits.ts) ; le canal interne du Synco AI
  // Runtime aussi (par runtimeId, runtimeChannelGuards) : un runtime légitime dépasserait 300 / 15 min.
  // La synchro des clés du mode runtime (P11) est comptée par utilisateur (aiKeySyncLimiters) : derrière
  // un NAT, tout un bureau partageait sinon ce quota (PC19).
  // Les requêtes IA authentifiées sont comptées par utilisateur (aiLimiter), pas par IP.
  skip: (req) => req.path.startsWith('/cdn/') || isAiRuntimeChannelApiPath(req.path) || isAiKeySyncExpressRequest(req) || isAuthenticatedAiApiRequest(req),
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// CDN : échecs d'authentification par IP avant authMiddleware, puis quotas
// par utilisateur (ouvertures comptées, morceaux seulement plafonnés).
const cdnAuthFailureLimiter = createCdnAuthFailureLimiter();
// Synchro des clés du mode runtime (P11) : échecs d'authentification par IP, puis quota par utilisateur.
const aiKeySyncLimiters = createAiKeySyncLimiters();
const cdnUserLimiters = createCdnUserLimiters();

// Brute-force du mot de passe courant : la route délègue la vérification à
// Keycloak (grant ROPC), et le quota /api global (300/15 min) est un quota de
// confort, pas une protection — contraste avec /me/pin/unlock, qui a son
// propre verrou exponentiel. Une prise de contrôle réussie change ensuite le
// mot de passe ET révoque toutes les sessions SSO de la victime (audit P15).
const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { error: 'Trop de tentatives de changement de mot de passe, réessayez plus tard.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Le proxy IA et le chat IA relaient vers le fournisseur avec la clé API — et
// donc le budget — de l'organisation, facturé au tenant à chaque requête.
// Quota par utilisateur authentifié plutôt que par IP (audit P15). Doit être
// monté APRÈS authMiddleware pour disposer de req.user.
// Les routes utilisateur du mode runtime (registre, délégations, synchro P11, bascules, tickets) ont
// leur propre compteur, plus large (docs/plan/09 §4) : elles ne consomment pas le quota du chat.
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  // Trois compteurs (aiLimitBucket) : appels au modèle (budget de l'org), outils de la boucle, routes runtime.
  max: (req) => AI_LIMIT_PER_MIN[aiLimitBucket(req.path)],
  keyGenerator: (req) => `${req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown')}:${aiLimitBucket(req.path)}`,
  message: { error: 'Trop de requêtes IA, réessayez dans un instant.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Chaque lien pasté déclenche un fetch SSRF-vérifié côté serveur (resolveAndPinHost) —
// un quota par utilisateur plutôt que par IP borne l'abus (sondage d'hôtes internes
// via des URLs variées) sans gêner une conversation normale.
const linkPreviewLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 40,
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  message: { error: 'Trop de requêtes d\'aperçu de lien, réessayez dans un instant.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// E2EE v4 : liaison d'appareils, rotation, récupération. Quota par utilisateur authentifié. La lecture de la chaîne
// publique d'un contact n'y compte pas (limite générale seulement) : une par contact migré, elle bloquait le compte.
const e2eeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  skip: (req) => req.method === 'GET' && /^\/users\/[^/]+\/transitions$/.test(req.path),
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  message: { error: 'Trop de requêtes, réessayez dans un instant.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api', apiLimiter);
app.use('/api', aiKeySyncLimiters.authFailures);
app.use('/api/users/me/password', passwordLimiter);
app.use('/api/cdn', cdnAuthFailureLimiter);

// Synco AI Runtime : canal interne /api/runtime/v1 (signature Ed25519 du runtime, PAS de jeton
// Keycloak, corps brut lu par la vérification de signature) et clés publiques des tickets IA
// (publiques). Doit rester AVANT tout analyseur de corps et avant authMiddleware (cf.
// routes/aiRuntimeMounts.ts et son test).
mountAiRuntimeBeforeAuth(app);

app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.use('/api/cdn', authMiddleware, banMiddleware, ...cdnUserLimiters, CDNRouter);

// Route de réception des webhooks (PUBLIQUE - avant authMiddleware et avant express.json)
// Cette route doit être accessible sans authentification JWT
// On la place AVANT express.json() car extractRawBody() a besoin du stream brut
app.use('/api/webhooks', (req, res, next) => {
  if (!isWebhookReceptionPath(req.path)) return next();
  webhookReceptionRouter(req, res, next);
});

// Callback OAuth Google (redirection navigateur, sans JWT) + récepteur de
// notifications push Google Calendar — publiques au même titre que les
// webhooks ci-dessus, montées avant authMiddleware pour la même raison.
app.use('/api/integrations', googleCalendarIntegrationRouter);
// Flux iCal en lecture seule d'un agenda personnel (lien secret dans l'URL,
// jamais de JWT — un client calendrier externe ne peut pas se logger).
app.use('/api/integrations', agendaFeedRouter);

// Proxy de l'image og:image d'un aperçu de lien, appelé par <img src> — donc
// forcément public, au même titre que les routes ci-dessus (une balise <img>
// ne porte aucun en-tête Authorization). Protégé par un ticket HMAC signé
// par /api/link-preview (authentifié), lié à cette URL précise — voir
// utils/imagePreviewTicket.ts.
app.use('/api/link-preview-image', linkPreviewImageRouter);

// Actions d'une notification push dessinée par l'app Android (avatar de l'expéditeur, « Marquer comme
// lu ») : appelées hors WebView, sans JWT, donc publiques. Chaque URL porte un ticket HMAC lié à sa
// cible exacte — voir utils/pushTicket.ts. Quota par IP : rien d'autre ne peut identifier l'appelant.
const pushActionsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/push', pushActionsLimiter, pushActionsRouter);

// Liste signée des tombstones pour synco_keyguard (R2) : sans JWT, la confiance repose sur la
// signature Ed25519 ; seulement des empreintes. Le keyguard la lit une fois par jour.
const privacyTombstonesLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  keyGenerator: (req) => (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/internal/privacy', privacyTombstonesLimiter, privacyTombstonesRouter);

// Tableaux blancs personnels : AVANT express.json (1 Mo), le routeur parse lui-même jusqu'à 30 Mo une fois la
// garde de membre passée (une scène Excalidraw chiffrée, images comprises). Quota par compte : l'app enregistre
// au plus toutes les ~1,5 s par tableau ouvert.
const whiteboardsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/orgs/:orgId/whiteboards', authMiddleware, banMiddleware, orgBanMiddleware, whiteboardsLimiter, checkWhiteboardEnabled, whiteboardsRouter);

// Couvre /proxy (aiProxyRouter, monté ci-dessous avant express.json) et
// /chat, /tools (aiChatRouter, monté plus bas) — cf. audit P15.
app.use('/api/orgs/:orgId/ai', authMiddleware, orgBanMiddleware, aiLimiter, aiKeySyncLimiters.perUser);
app.use('/api/orgs', authMiddleware, banMiddleware, aiProxyRouter);
app.use(express.json({ limit: '1mb' })); 

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'OK' });
});


// Version minimale de l'app (PC107) : publique, lecture seule, avant authMiddleware.
app.use('/api/app', appMinVersionRouter);

// Liens de téléchargement ouverts sur share.synco.one, sans compte : la
// preuve d'accès (X-Link-Auth) remplace le JWT. Le secret du lien ne quitte
// jamais le navigateur (DOWNLOAD_LINKS_FEATURE.md §3).
app.use('/api/public/links', publicLinksRouter);
// Demandes de signature ouvertes sur share.synco.one, sans compte : preuve X-Signature-Auth
// (E_SIGNATURE_FEATURE.md §6.2).
app.use('/api/public/signatures', publicSignaturesRouter);

// Auth middleware for all /api routes
app.use('/api', authMiddleware);

// Bannissement : monté immédiatement après l'authentification, donc AVANT
// toute route métier, pour qu'un compte banni ne puisse contourner sa
// sanction par aucun appel d'API (cf. middleware/banMiddleware.ts). Les
// routes publiques montées plus haut (réception de webhooks, callbacks
// Google, flux iCal) n'ont pas d'utilisateur authentifié et ne sont donc
// pas concernées.
// SEULE exception (PC123) : « Mes données » (/api/me/privacy) reste ouverte à un compte banni, avant ce
// contrôle. Le droit d'accès, d'export et d'effacement ne se perd pas avec une sanction ; rien d'autre n'en sort.
app.use('/api/me/privacy', mePrivacyRouter);
app.use('/api', banMiddleware);

// Routes de gestion des webhooks (PRIVÉES - après authMiddleware)
// Ces routes nécessitent une authentification JWT valide
app.use('/api', webhooksRouter);

app.use('/api/orgs/:orgId/ai/sessions', aiSessionsRouter);
app.use('/api/orgs/:orgId/ai/key', aiSessionKeyRouter);
app.use('/api/orgs/:orgId/ai', aiChatRouter);
// Synco AI Runtime, routes utilisateur : APRÈS les routeurs IA existants, qui ne peuvent donc pas
// être masqués (cf. routes/aiRuntimeMounts.ts et son test).
mountAiRuntimeUserRoutes(app);

// Bannissement d'organisation : toute route dont l'URL porte directement
// :orgId (ouvrir l'organisation, ses réglages, ses rôles, son agenda...) est
// refusée ici avant d'atteindre son routeur. Les ressources sans orgId dans
// l'URL (espaces, salons, messages, tâches, fichiers...) sont couvertes par
// le même refus posé dans resolvePermissionsFull (utils/resolvePermission.ts).
app.use('/api/orgs/:orgId', orgBanMiddleware);
// Transcription des appels (L19a) : une phrase définitive par orateur toutes les quelques secondes au plus.
const callTranscriptionsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/orgs/:orgId/threads/:threadId/call-transcriptions', callTranscriptionsLimiter, callTranscriptionsRouter);
app.use('/api/orgs/:orgId/stats', statsRouter);
app.use('/api/orgs/:orgId/members/search', createOrgMemberSearchRouter());
app.use('/api/orgs/:orgId/links', orgLinksRouter);
app.use('/api/links', receivedLinksRouter);
app.use('/api/orgs/:orgId/signatures', orgSignaturesRouter);
app.use('/api/signatures', signaturesRouter);
app.use('/api/orgs', orgsRouter);
app.use('/api/orgs/users', orgsUsersRouter);
app.use('/api/spaces', spacesRouter);
app.use('/api/dm', dmKeysRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/threads', threadInvitesRouter);
app.use('/api/threads', threadsRouter);
app.use('/api/messages', messagesRouter);
app.use('/api/link-preview', linkPreviewLimiter, linkPreviewRouter);
app.use('/api/users', usersRouter);
app.use('/api/e2ee/v4', e2eeLimiter, e2eeV4Router);
// E2EE v5 : seule la publication d'un certificat est limitée comme la v4 ; les lectures (chargement
// des salons) suivent la limite générale de l'API.
app.post('/api/e2ee/v5/message-keys', e2eeLimiter);
app.use('/api/e2ee/v5', e2eeV5Router);
// Rotation des clés de salon et d'espace (docs/plan/14 §5.1) : limites propres à chaque route.
app.use('/api/e2ee', keyRotationsRouter);
app.use('/api/reactions', reactionsRouter);
app.use('/api/livekit', LiveKitRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/mentions', mentionsRouter);
app.use('/api/activity-reports', activityReportsRouter);
app.use('/api/search-index', searchIndexRouter);
app.use('/api/orgs', rolesRouter);
app.use('/api/orgs', itemAccessRouter);
app.use('/api/orgs', agendaRouter);
app.use('/api/orgs', calendarAccessRouter);
app.use('/api/orgs', externalCalendarConnectionsRouter);
app.use('/api/support', supportRouter);
// État des services pour la vue « Développeur » de synco_app (versions, latences).
app.use('/api/system', systemRouter);

// Routes Admin
// RGPD (C2 §6, PC63) : avant /api/admin, même chaîne de droits.
app.use('/api/admin/privacy', authMiddleware, banMiddleware, adminMiddleware, adminPrivacyRouter);
// Migration E2EE v5 (D12) : avant /api/admin, même chaîne de droits.
app.use('/api/admin/e2ee', authMiddleware, banMiddleware, adminMiddleware, adminE2eeRouter);
app.use('/api/admin', authMiddleware, banMiddleware, adminMiddleware, adminRouter);

// Error handling
app.use(handleErrors);

// Start server
server.listen(PORT, process.env.HOST, async () => {
  try {
    await fileManager.init();
    // Rappels de synco_cdn (fin d'envoi, abandon), sur leur propre port.
    // Sans eux, aucun envoi ne peut aboutir : échec fatal.
    await startCdnCallbackServer().catch((error) => {
      console.error('❌ Écouteur des rappels du CDN (CDN_CALLBACK_LISTEN) :', error);
      process.exit(1);
    });
    startCdnMaintenance();
    // Transcription des appels : arrêt après 4 h ou salle vide.
    startCallTranscriptMaintenance();
    // Synco AI Runtime : expirations de délégations, délais d'attente, purge de la boîte de réception.
    startAiRuntimeMaintenance();
    // Purges RGPD (C2 §5) : durées du catalogue, lots bornés, un bail par tâche.
    startPrivacyPurges(PURGE_TASKS);
    // Tableau de bord RGPD : mesure de taille nocturne, récapitulatif d'alertes, reprise des exports interrompus.
    startPrivacyMaintenance();
    // E2EE v5 (D14) : demande la rotation des clés de salon et d'espace encore scellées en RSA.
    startPqUpgradePlanner();

    // Migration automatique : créer les rôles système pour les orgs existantes
    const { migrateExistingOrgs } = await import('./services/roleService.js');
    await migrateExistingOrgs();

    const protocol = USE_HTTPS ? 'HTTPS' : 'HTTP';
    console.log(`🚀 Server running on ${protocol}://192.168.1.200:${PORT}`);
  } catch (error) {
    console.error("❌ Erreur lors de l'initialisation du serveur:", error);
  }
});

export default app;

// Polyfill to safely serialize BigInts to JSON when returning Prisma models
// This avoids "Do not know how to serialize a BigInt" errors in Express responses
(BigInt.prototype as any).toJSON = function () {
  const num = Number(this);
  return Number.isSafeInteger(num) ? num : this.toString();
};

import https from "https";
import http from "http";
import path from "path";
import fs from "fs";
import express from 'express';
import 'dotenv/config';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

import { handleErrors } from './middleware/auth.js';

import orgsRouter from './routes/orgs.js';
import aiRouter from './routes/ai.js';
import aiProxyRouter from './routes/aiProxy.js';
import orgsUsersRouter from './routes/orgs.users.js';
import spacesRouter from './routes/spaces.js';
import dmKeysRouter from './routes/dmKeys.js';
import categoriesRouter from './routes/categories.js';
import threadsRouter from './routes/threads.js';
import threadInvitesRouter from './routes/ThreadInvites.js';
import messagesRouter from './routes/messages.js';
import usersRouter from './routes/users.js';
import reactionsRouter from './routes/reactions.js';
import LiveKitRouter from './routes/LiveKit.js';
import CDNRouter from './cdn/cdnRoutes.js';
import webhookReceptionRouter from './routes/webhookReception.js';
import { isWebhookReceptionPath } from './utils/webhookRouting.js';
import webhooksRouter from './routes/webhooks.js';
import notificationsRouter from './routes/notifications.js';
import tasksRouter from './routes/tasks.js';
import searchIndexRouter from './routes/searchIndex.js';
import adminRouter from './routes/admin.js';
import aiSessionsRouter from './routes/aiSessions.js';
import aiSessionKeyRouter from './routes/aiSessionKey.js';
import aiChatRouter from './routes/aiChat.js';
import rolesRouter from './routes/roles.js';
import agendaRouter from './routes/agenda.js';
import calendarAccessRouter from './routes/calendarAccess.js';
import externalCalendarConnectionsRouter from './routes/externalCalendarConnections.js';
import googleCalendarIntegrationRouter from './routes/googleCalendarIntegration.js';
import agendaFeedRouter from './routes/agendaFeed.js';
import mentionsRouter from './routes/mentions.js';
import activityReportsRouter from './routes/activityReports.js';

import './websocket/ws.js';
import './peer-server/peer.js';
import './scripts/agendaReminders.js';
import './scripts/googleCalendarSync.js';
import './scripts/icsCalendarSync.js';
import './scripts/activityReports.js';
import authMiddleware from './middleware/authMiddleware.js';
import adminMiddleware from './middleware/adminMiddleware.js';
import banMiddleware from './middleware/banMiddleware.js';
import { fileManager } from './cdn/FileManager.js';


const app = express();

// Needed as soon as a reverse proxy (nginx, Traefik, load balancer) sits in
// front of this API: without it, req.ip returns the proxy's IP for every
// request and IP-based rate limiting is effectively shared across all
// clients (see audit M2). A bounded number of trusted hops — never `true`,
// which would trust the whole client-supplied X-Forwarded-For chain.
if (process.env.TRUST_PROXY_HOPS) {
  app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));
}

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
  const sslOptions = {
    key: fs.readFileSync(path.join(__dirname, '../certs/server.key')),
    cert: fs.readFileSync(path.join(__dirname, '../certs/server.crt'))
  };
  server = https.createServer(sslOptions, app);
  console.log('[API] Using HTTPS server');
} else {
  server = http.createServer(app);
  console.log('[API] Using HTTP server');
}

// Middleware
// Le format 'dev' loggue l'URL complète, query string incluse — or certaines
// routes (ex. /cdn/download/:id) acceptent un token JWT en query string (cf.
// authMiddleware.ts). On redéfinit le token `:url` pour ne jamais logger la
// query string, quelle que soit la route (cf. audit MED-C).
morgan.token('url', (req: express.Request) => (req.originalUrl ?? req.url ?? '').split('?')[0]);
app.use(morgan('dev'));
app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" },
  // COOP/COEP restent désactivés délibérément : cette API sert des ressources
  // (fichiers CDN, éditeur OnlyOffice, appels LiveKit) intégrées cross-origin
  // par synco_app et par le Document Server OnlyOffice, qui n'envoient pas les
  // en-têtes CORP nécessaires pour survivre à un COEP strict (cf. audit HIGH-C).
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
  // Range : téléchargement des fichiers E2EE par morceaux en parallèle.
  allowedHeaders: ['Content-Type', 'Authorization', 'Range'],
  optionsSuccessStatus: 200
}));

// Rate Limiting pour protéger contre les attaques par force brute et DoS
// Lectures de fichiers (GET /cdn/meta, /cdn/download…) : l'aperçu en ligne
// des médias joints aux messages en émet deux par pièce jointe dès
// l'ouverture d'un fil. Elles ont leur propre quota ci-dessous et ne doivent
// consommer ni le quota d'upload (30/15 min — une quinzaine d'images
// suffisait à bloquer tout téléchargement), ni le quota /api global.
const isCdnRead = (req: express.Request) => req.method === 'GET' || req.method === 'HEAD';

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 300, // Limite raisonnable pour une utilisation normale
  // Le CDN a ses propres quotas (lectures, écritures, parts d'upload).
  skip: (req) => req.path.startsWith('/cdn/'),
  message: { error: 'Too many requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Écritures CDN par IP, AVANT authentification : ne borne que le volume
// brut (y compris les requêtes au token invalide). Chaque part d'un upload
// par morceaux est une requête : l'ancienne limite (30 / 15 min) interdisait
// tout envoi de plus de 30 parts, et derrière un NAT tout un bureau
// partageait ce quota. Les limites fines sont par utilisateur, ci-dessous.
const cdnLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20000,
  skip: isCdnRead,
  message: { error: 'Too many uploads, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Écritures CDN par utilisateur authentifié (monté après authMiddleware).
// Les parts d'un upload par morceaux ont leur propre quota : elles sont
// déjà bornées par la session (taille déclarée, quota de stockage réservé,
// nombre de sessions par utilisateur).
const isUploadPart = (req: express.Request) => req.method === 'PUT' && /^\/uploads\/[^/]+\/parts\/\d+$/.test(req.path);

const cdnUserWriteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  skip: (req) => isCdnRead(req) || isUploadPart(req),
  message: { error: 'Trop d\'envois, réessayez plus tard.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// 10 Go en parts de 4 Mo ≈ 2 560 requêtes : large marge pour plusieurs
// gros fichiers et les renvois de parts en échec.
const cdnUserPartLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10000,
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  skip: (req) => !isUploadPart(req),
  message: { error: 'Trop d\'envois, réessayez plus tard.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Chaque lecture reste authentifiée et soumise à canAccessStoredFile : ce
// quota ne borne que le volume (bande passante) par IP.
const cdnReadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1500,
  skip: (req) => !isCdnRead(req),
  message: { error: 'Too many file requests, please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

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
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user?.sub || (req.ip ? ipKeyGenerator(req.ip) : 'unknown'),
  message: { error: 'Trop de requêtes IA, réessayez dans un instant.' },
  standardHeaders: true,
  legacyHeaders: false,
});

app.use('/api', apiLimiter);
app.use('/api/users/me/password', passwordLimiter);
app.use('/cdn', cdnLimiter, cdnReadLimiter);
app.use('/api/cdn', cdnLimiter, cdnReadLimiter);

app.use(express.urlencoded({ extended: true, limit: '1mb' }));

app.use('/cdn', authMiddleware, banMiddleware, cdnUserWriteLimiter, cdnUserPartLimiter, CDNRouter);
app.use('/api/cdn', authMiddleware, banMiddleware, cdnUserWriteLimiter, cdnUserPartLimiter, CDNRouter);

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

// Couvre /proxy (aiProxyRouter, monté ci-dessous avant express.json) et
// /chat, /tools (aiChatRouter, monté plus bas) — cf. audit P15.
app.use('/api/orgs/:orgId/ai', authMiddleware, aiLimiter);
app.use('/api/orgs', authMiddleware, banMiddleware, aiProxyRouter);
app.use(express.json({ limit: '1mb' })); 

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'OK' });
});

// Auth middleware for all /api routes
app.use('/api', authMiddleware);

// Bannissement : monté immédiatement après l'authentification, donc AVANT
// toute route métier, pour qu'un compte banni ne puisse contourner sa
// sanction par aucun appel d'API (cf. middleware/banMiddleware.ts). Les
// routes publiques montées plus haut (réception de webhooks, callbacks
// Google, flux iCal) n'ont pas d'utilisateur authentifié et ne sont donc
// pas concernées.
app.use('/api', banMiddleware);

// Routes de gestion des webhooks (PRIVÉES - après authMiddleware)
// Ces routes nécessitent une authentification JWT valide
app.use('/api', webhooksRouter);

app.use('/api/orgs/:orgId/ai/sessions', aiSessionsRouter);
app.use('/api/orgs/:orgId/ai/key', aiSessionKeyRouter);
app.use('/api/orgs/:orgId/ai', aiChatRouter);
app.use('/api/orgs', aiRouter);
app.use('/api/orgs', orgsRouter);
app.use('/api/orgs/users', orgsUsersRouter);
app.use('/api/spaces', spacesRouter);
app.use('/api/dm', dmKeysRouter);
app.use('/api/categories', categoriesRouter);
app.use('/api/threads', threadInvitesRouter);
app.use('/api/threads', threadsRouter);
app.use('/api/messages', messagesRouter);
app.use('/api/users', usersRouter);
app.use('/api/reactions', reactionsRouter);
app.use('/api/livekit', LiveKitRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api/tasks', tasksRouter);
app.use('/api/mentions', mentionsRouter);
app.use('/api/activity-reports', activityReportsRouter);
app.use('/api/search-index', searchIndexRouter);
app.use('/api/orgs', rolesRouter);
app.use('/api/orgs', agendaRouter);
app.use('/api/orgs', calendarAccessRouter);
app.use('/api/orgs', externalCalendarConnectionsRouter);

// Routes Admin
app.use('/api/admin', authMiddleware, banMiddleware, adminMiddleware, adminRouter);

// Error handling
app.use(handleErrors);

// Start server
server.listen(PORT, process.env.HOST, async () => {
  try {
    // Initialisation de votre gestionnaire de fichiers
    await fileManager.init();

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

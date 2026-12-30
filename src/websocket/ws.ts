import { Server } from "socket.io";
import { createServer } from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import routes from "./routes/index.js";
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { prisma } from "@/lib/prisma.js";
import { LRUCache } from 'lru-cache';
import * as presence from "@/services/presence.js";
import { isValidWsPayload, safeOn } from "./wsSafety.js";
import { APP_TOO_OLD, appTooOldBody, isAppTooOld } from "@/utils/appVersion.js";
import "dotenv/config";

// Keyed by userId rather than per-socket: a client opening several
// simultaneous connections with the same token must not multiply its
// effective event quota (see audit M8). Local to this process — a
// multi-instance deployment would need a shared store (e.g. Redis) to close
// the gap across instances.
const userRateLimits = new LRUCache<string, { count: number; resetTime: number }>({
    max: 5000,
    ttl: 1000 * 90,
});

// Deux quotas séparés plutôt qu'un compteur unique : avec un seul compteur à
// 120/min, les indicateurs de frappe et les instantanés vocaux (un par salon
// vocal à chaque ouverture d'org) suffisaient à l'épuiser, et le
// dm:send-message suivant était jeté en silence — le message ne partait
// jamais, sans aucune erreur côté client.
// - 'light' : événements éphémères ou en lecture seule, dont la perte ne se
//   voit pas (un indicateur de frappe manqué est remplacé par le suivant).
// - 'default' : tout le reste, avec un quota large ; un refus est signalé
//   via l'accusé de réception quand l'émetteur en attend un.
const LIGHT_EVENTS = new Set([
    // Lecture seule : état d'un sondage à l'affichage, liste des votants.
    'poll:get',
    'poll:voters',
    'dm:typing',
    'typing',
    'presence:foreground',
    'presence:background',
    'presence:attention',
    'voc:get-update',
    'auth:refresh',
]);
const RATE_LIMITS = { light: 600, default: 300 } as const; // événements / minute / utilisateur
const RATE_LIMIT_ERROR = "Trop de requêtes, réessayez dans quelques secondes.";

// `__dirname` n'existe pas en ESM et Bun le fige à la valeur résolue au
// moment du build plutôt qu'à l'exécution (cf. src/index.ts) — on reconstruit
// via `import.meta.url`, qui reste dynamique même une fois bundlé.
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Use HTTPS only if explicitly enabled and SSL certificates are available
// Uses the same configuration as the main API server
let httpServer;
let isHTTPS = false;

const useHTTPS = process.env.API_USE_HTTPS !== 'false';

if (useHTTPS) {
    try {
        const sslOptions = {
            key: fs.readFileSync(path.join(__dirname, '../../certs/server.key')),
            cert: fs.readFileSync(path.join(__dirname, '../../certs/server.crt'))
        };
        httpServer = https.createServer(sslOptions);
        isHTTPS = true;
        console.log('[WS] Using HTTPS server');
    } catch (error) {
        console.log('[WS] SSL certificates not found, using HTTP server');
        httpServer = createServer();
    }
} else {
    console.log('[WS] Using HTTP server (API_USE_HTTPS=false)');
    httpServer = createServer();
}

const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
const corsOrigins = process.env.ALLOWED_ORIGINS?.split(',') || frontendUrl.split(',') || [frontendUrl];

const io = new Server(httpServer, {
    cors: {
        origin: corsOrigins,
        methods: ['GET', 'POST'],
        credentials: true
    },
    path: "/socket",
    transports: ["websocket", "polling"]
});

const client = jwksClient({
    jwksUri: `${process.env.KEYCLOAK_URL || 'https://auth.silvercore.fr'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}/protocol/openid-connect/certs`
});


const getKey = (header: any, callback: any) => {
    if (!header || !header.kid) {
        console.error("[WS] Token header missing 'kid'");
        return callback(new Error("Token header missing 'kid'"));
    }
    client.getSigningKey(header.kid, (err, key) => {
        if (err) {
            console.error("[WS] Error getting signing key:", err.message);
            return callback(err);
        }
        callback(null, key?.getPublicKey());
    });
};

// Extracted so both the handshake middleware and the auth:refresh handler
// (used to keep a session alive past the JWT's short expiry without
// reconnecting) share the exact same verification logic — see H6.
function verifyToken(rawToken: string): Promise<{ sub: string; exp: number }> {
    const cleanToken = rawToken.startsWith('Bearer ') ? rawToken.split(' ')[1] : rawToken;
    return new Promise((resolve, reject) => {
        jwt.verify(cleanToken, getKey, {
            issuer: `${process.env.KEYCLOAK_URL || 'https://auth.silvercore.fr'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}`,
            algorithms: ['RS256'],
            // See audit M4 — same opt-in audience check as authMiddleware.ts.
            ...(process.env.KEYCLOAK_CLIENT_ID ? { audience: process.env.KEYCLOAK_CLIENT_ID } : {})
        }, (err, decoded: any) => {
            if (err || !decoded?.sub || !decoded?.exp) {
                return reject(err ?? new Error('Invalid token'));
            }
            resolve({ sub: decoded.sub, exp: decoded.exp });
        });
    });
}

io.use((socket: any, next: any) => {

    const token = socket.handshake.auth.token;

    if (!token) {
        return next(new Error("Unauthorized: No token provided"));
    }

    // App trop ancienne (D59) : `data` est transmis au client dans son `connect_error`.
    if (isAppTooOld(socket.handshake.auth.appVersion)) {
        return next(Object.assign(new Error(APP_TOO_OLD), { data: appTooOldBody() }));
    }

    verifyToken(token).then(async ({ sub, exp }) => {
        try {
            // select explicite : sans lui, chaque connexion déchiffrait tous les
            // champs @encrypted de l'utilisateur (clé privée chiffrée, sel du
            // PIN...) pour n'en utiliser aucun.
            const dbUser = await prisma.user.findUnique({ where: { id: sub }, select: { id: true, bannedAt: true, deletedAt: true } });
            // Compte supprimé (accountDeletion.ts) : la fiche anonyme reste en base.
            if (!dbUser || dbUser.deletedAt) {
                console.error("[WS] User not found:", sub);
                return next(new Error("Unauthorized: User not found in database"));
            }
            // Un compte banni garde un jeton Keycloak valide : sans ce
            // contrôle, le temps réel (messages, présence, appels) resterait
            // un contournement complet du bannissement appliqué côté HTTP.
            if (dbUser.bannedAt) {
                console.log("[WS] Refus handshake, compte banni:", sub);
                return next(new Error("Unauthorized: Account banned"));
            }
            socket.data.userId = dbUser.id;
            // The handshake token expires; without revalidation the session
            // would outlive it indefinitely regardless of expiry or
            // revocation (see audit H6).
            socket.data.tokenExp = exp;
            next();
        } catch (dbErr: any) {
            console.error("[WS] DB error:", dbErr.message);
            next(new Error("Unauthorized: Internal error"));
        }
    }).catch((error: any) => {
        console.error("[WS] Auth error:", error?.message);
        next(new Error("Unauthorized: Invalid token"));
    });

});

io.on("connection", (socket) => {

    const userId = socket.data.userId;
    const connectedAt = Date.now();
    // Logged with reason/duration on disconnect (see below) to correlate
    // client-reported drops ("transport close", reconnect timeouts) with
    // server/proxy-side events (deploys, restarts, upstream timeouts).
    console.log(`[WS] connect user=${userId} socket=${socket.id}`);

    if (userId) {
        socket.join(`user:${userId}`);
        
        // Active membership (WorkSpace.membersId) governs room joins, not mere
        // possession of a WorkspaceKey — key distribution can lag or fail
        // (new member not yet keyed) and a removed member's key isn't
        // guaranteed to be cleaned up, either way leaving the socket out of
        // sync with real membership (same class of issue as audit L4 below).
        prisma.workSpace.findMany({
            where: { membersId: { has: userId } },
            select: { id: true }
        }).then(spaces => {
            spaces.forEach(s => socket.join(`space:${s.id}`));
        }).catch(err => console.error("[WS] Error auto-joining spaces:", err));

        // Active membership (OrgMember) governs room joins, not mere
        // historical possession of an encryption key (OrgKey) — a kicked
        // member's OrgKey isn't guaranteed to be cleaned up (see audit L4).
        prisma.orgMember.findMany({
            where: { userId },
            select: { organizationId: true }
        }).then(async (memberships) => {
            const orgIds = memberships.map(m => m.organizationId);
            orgIds.forEach(orgId => socket.join(`org:${orgId}`));

            // Registers this connection and restores the user's last manual
            // status (online/idle/dnd/offline) across all their orgs.
            await presence.registerConnection(io, socket);
        }).catch(err => console.error("[WS] Error auto-joining orgs:", err));
    }

    // Periodically re-check the session: the handshake token expires and
    // revocation (kicked from an org, account disabled, JWKS rotation) must
    // eventually close the socket instead of leaving it open forever (H6).
    //
    // REVALIDATE_GRACE_SECONDS: the client refreshes its token proactively
    // (90s before real expiry, checked every 20s — see setupTokenRefresh()
    // in keycloak.ts) and pushes the new expiry here via auth:refresh below,
    // but that refresh is still a network round-trip racing against this
    // tick, worse on a backgrounded tab where browsers throttle timers. A
    // hard cutoff at the exact expiry second turned that latency into a
    // spurious disconnect of an otherwise-healthy connection — this grace
    // window absorbs it without meaningfully weakening the expiry
    // enforcement (a socket now closes at most ~90s after real expiry
    // instead of at most ~60s).
    const REVALIDATE_GRACE_SECONDS = 30;
    const revalidate = setInterval(async () => {
        if (Date.now() / 1000 >= socket.data.tokenExp + REVALIDATE_GRACE_SECONDS) {
            socket.emit('auth:expired');
            socket.disconnect(true);
            return;
        }
        // .catch(() => null) traitait un simple accroc transitoire de la BDD
        // (timeout, reconnexion pool, ...) exactement comme "cet utilisateur
        // n'existe plus" — coupant une session par ailleurs saine sur un
        // problème qui n'a rien à voir avec sa validité. On ne coupe
        // désormais que sur une réponse confirmée (requête réussie, aucun
        // utilisateur trouvé), jamais sur un échec de la requête elle-même.
        let dbCheckFailed = false;
        const stillValid = await prisma.user.findUnique({
            where: { id: socket.data.userId },
            select: { id: true, bannedAt: true, deletedAt: true },
        }).catch((err) => {
            console.error(`[WS] Revalidation DB check failed for user=${socket.data.userId}:`, err?.message);
            dbCheckFailed = true;
            return undefined;
        });
        if (dbCheckFailed) return;
        if (!stillValid || stillValid.deletedAt) {
            socket.disconnect(true);
            return;
        }
        // Filet de sécurité si le bannissement a été posé hors du panel admin
        // (script, base) : dans le parcours normal, disconnectBannedUser()
        // ci-dessous a déjà coupé la connexion à l'instant du bannissement.
        if (stillValid.bannedAt) {
            socket.emit('auth:banned', { bannedAt: stillValid.bannedAt });
            socket.disconnect(true);
        }
    }, 60_000);

    socket.on('disconnect', (reason) => {
        clearInterval(revalidate);
        console.log(`[WS] disconnect user=${userId} socket=${socket.id} reason=${reason} durationMs=${Date.now() - connectedAt}`);
    });

    // Lets a legitimate client renew its session before expiry without
    // dropping the connection.
    socket.on('auth:refresh', async (token: string, ack?: (r: unknown) => void) => {
        try {
            const fresh = await verifyToken(token);
            if (fresh.sub !== socket.data.userId) {
                // A refresh must not change identity — that's a genuine
                // security signal, not a network hiccup: reject and close.
                socket.disconnect(true);
                return;
            }
            socket.data.tokenExp = fresh.exp;
            ack?.({ ok: true });
        } catch (err) {
            // Do NOT disconnect here: verifyToken can fail because the
            // token really is invalid/expired (in which case the periodic
            // revalidate() above, with its grace period, will catch it on
            // its own next tick) — or because of a transient JWKS/network
            // hiccup reaching Keycloak, in which case killing an otherwise
            // healthy session would be exactly the false-positive disconnect
            // bug this session already fixed elsewhere. The client retries
            // on its own 20s later (proactive refresh, keycloak.ts).
            console.error(`[WS] auth:refresh failed for user=${socket.data.userId}:`, (err as Error)?.message);
            ack?.({ ok: false });
        }
    });

    // Rate Limiting and Payload Size Validation (MED-02)
    socket.use(([event, ...args], next) => {
        const now = Date.now();
        // Tableau blanc : curseurs jusqu'à 40/s, bien au-delà de ces budgets par minute ; board/boardHub.ts
        // applique ses propres limites, par socket et par type de message. La taille reste bornée plus bas.
        const ownLimits = typeof event === 'string' && event.startsWith('board:');
        const eventClass = LIGHT_EVENTS.has(event) ? 'light' : 'default';
        // Keyed by userId, shared across every connection of that user
        // (falls back to socket.id if somehow unauthenticated, which
        // shouldn't happen past io.use()).
        const rateLimitKey = `${userId || socket.id}:${eventClass}`;
        let bucket = userRateLimits.get(rateLimitKey);
        if (!bucket || bucket.resetTime < now) {
            bucket = { count: 0, resetTime: now + 60000 }; // 1 minute window
        }
        if (!ownLimits) {
            bucket.count++;
            userRateLimits.set(rateLimitKey, bucket);
        }

        if (!ownLimits && bucket.count > RATE_LIMITS[eventClass]) {
            // Un refus passé à next() est simplement jeté par socket.io (pas
            // de déconnexion, rien renvoyé au client) : sans cet accusé de
            // réception explicite, un client qui attend une réponse (ex.
            // dm:send-message) resterait bloqué indéfiniment.
            const ack = args[args.length - 1];
            if (typeof ack === 'function') ack({ error: RATE_LIMIT_ERROR });
            return next(new Error("Rate limit exceeded"));
        }

        // Payload size validation (approximate via JSON stringify)
        try {
            const payloadString = JSON.stringify(args);
            if (payloadString.length > 500000) { // ~500KB max
                return next(new Error("Payload too large"));
            }
        } catch (e) {
            return next(new Error("Invalid payload format"));
        }

        // Forme du payload (audit QW1) : tout événement hors de la petite
        // liste à payload non objet doit recevoir soit rien, soit un objet
        // — jamais une chaîne/nombre/null/undefined qu'un `({ x }) => …`
        // ferait planter à la déstructuration (reproduit dans l'audit).
        if (!isValidWsPayload(event, args)) {
            const ack = args[args.length - 1];
            if (typeof ack === 'function') ack({ error: 'Payload invalide.' });
            return next(new Error('Invalid payload'));
        }

        next();
    });

    routes.forEach((registerRoutes: Function) => {
        registerRoutes(io, safeOn(socket));
    });

});


/**
 * Coupe immédiatement toutes les connexions temps réel d'un compte qui vient
 * d'être banni, après leur avoir dit pourquoi — sans cet événement, le client
 * ne verrait le bannissement qu'au prochain appel HTTP (ou au prochain tick de
 * revalidation, jusqu'à 60s plus tard).
 */
export const disconnectBannedUser = async (userId: string, bannedAt: Date, reason: string | null): Promise<void> => {
    io.to(`user:${userId}`).emit('auth:banned', { bannedAt, reason });
    const sockets = await io.in(`user:${userId}`).fetchSockets();
    sockets.forEach(s => s.disconnect(true));
};

/**
 * Prévient en temps réel les membres connectés d'une organisation qui vient
 * d'être bannie — sans cet événement, ils ne le verraient qu'au prochain
 * appel HTTP sur cette organisation. Contrairement à disconnectBannedUser,
 * on ne coupe pas les sockets : un même utilisateur peut être membre d'autres
 * organisations non bannies, pour lesquelles sa connexion doit rester valide.
 */
export const notifyOrgBanned = (orgId: string, bannedAt: Date, reason: string | null): void => {
    io.to(`org:${orgId}`).emit('org:banned', { orgId, bannedAt, reason });
};

/** Lève le bannissement d'une organisation côté clients déjà connectés. */
export const notifyOrgUnbanned = (orgId: string): void => {
    io.to(`org:${orgId}`).emit('org:unbanned', { orgId });
};

console.log("Socket.IO server running...");

// Users left "online"/"dnd"/"idle" from a previous process (crash, forced
// restart) are no longer actually connected — reset their live status
// without touching their saved preference (lastStatus).
presence.reconcileStaleStatuses().catch(err => console.error("[Presence] Reconciliation failed:", err));

const port = parseInt(process.env.SOCKETIO_PORT || '3467', 10);
const host = process.env.SOCKETIO_HOST || '0.0.0.0';

httpServer.listen(port, host, () => {
    console.log(`WebSocket server is running on ${isHTTPS ? 'HTTPS' : 'HTTP'}://${host}:${port}`);
});

export { io };
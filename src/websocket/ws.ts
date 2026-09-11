import { Server } from "socket.io";
import { createServer } from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import routes from "./routes/index.js";
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { prisma } from "@/lib/prisma.js";
import { LRUCache } from 'lru-cache';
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

    verifyToken(token).then(async ({ sub, exp }) => {
        try {
            const dbUser = await prisma.user.findUnique({ where: { id: sub } });
            if (!dbUser) {
                console.error("[WS] User not found:", sub);
                return next(new Error("Unauthorized: User not found in database"));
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

    if (userId) {
        socket.join(`user:${userId}`);
        
        // Auto-join all authorized workspaces and organizations to ensure global notifications
        prisma.workspaceKey.findMany({
            where: { userId },
            select: { workspaceId: true }
        }).then(keys => {
            keys.forEach(k => socket.join(`space:${k.workspaceId}`));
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
            
            // Restore status globally on connection
            const user = await prisma.user.findUnique({ where: { id: userId }, select: { data: true } });
            if (user && user.data) {
                let lastStatus = (user.data as { lastStatus?: string }).lastStatus || 'online';
                if (lastStatus === 'offline') lastStatus = 'online';

                await prisma.user.update({
                    where: { id: userId },
                    data: { data: { ...user.data as Object, status: lastStatus } }
                });
                
                // Broadcast restored status to all joined orgs
                orgIds.forEach(orgId => {
                    io.to(`org:${orgId}`).emit('user-status-changed', { userId, status: lastStatus });
                });
            }
        }).catch(err => console.error("[WS] Error auto-joining orgs:", err));
    }

    // Periodically re-check the session: the handshake token expires and
    // revocation (kicked from an org, account disabled, JWKS rotation) must
    // eventually close the socket instead of leaving it open forever (H6).
    const revalidate = setInterval(async () => {
        if (Date.now() / 1000 >= socket.data.tokenExp) {
            socket.emit('auth:expired');
            socket.disconnect(true);
            return;
        }
        const stillValid = await prisma.user.findUnique({
            where: { id: socket.data.userId },
            select: { id: true },
        }).catch(() => null);
        if (!stillValid) socket.disconnect(true);
    }, 60_000);

    socket.on('disconnect', () => clearInterval(revalidate));

    // Lets a legitimate client renew its session before expiry without
    // dropping the connection.
    socket.on('auth:refresh', async (token: string, ack?: (r: unknown) => void) => {
        try {
            const fresh = await verifyToken(token);
            if (fresh.sub !== socket.data.userId) {
                // A refresh must not change identity — reject and close.
                socket.disconnect(true);
                return;
            }
            socket.data.tokenExp = fresh.exp;
            ack?.({ ok: true });
        } catch {
            socket.disconnect(true);
        }
    });

    // Rate Limiting and Payload Size Validation (MED-02)
    socket.use(([_event, ...args], next) => {
        const now = Date.now();
        // Keyed by userId, shared across every connection of that user
        // (falls back to socket.id if somehow unauthenticated, which
        // shouldn't happen past io.use()).
        const rateLimitKey = userId || socket.id;
        let bucket = userRateLimits.get(rateLimitKey);
        if (!bucket || bucket.resetTime < now) {
            bucket = { count: 0, resetTime: now + 60000 }; // 1 minute window
        }
        bucket.count++;
        userRateLimits.set(rateLimitKey, bucket);

        if (bucket.count > 120) { // Max 120 events per minute per user, all connections combined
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

        next();
    });

    routes.forEach((registerRoutes: Function) => {
        registerRoutes(io, socket);
    });

});


console.log("Socket.IO server running...");

const port = parseInt(process.env.SOCKETIO_PORT || '3467', 10);
const host = process.env.SOCKETIO_HOST || '0.0.0.0';

httpServer.listen(port, host, () => {
    console.log(`WebSocket server is running on ${isHTTPS ? 'HTTPS' : 'HTTP'}://${host}:${port}`);
});

export { io };
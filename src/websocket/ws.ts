import { Server } from "socket.io";
import { createServer } from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import routes from "./routes/index.js";
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { prisma } from "@/lib/prisma.js";
import "dotenv/config";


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

io.use((socket: any, next: any) => {

    const token = socket.handshake.auth.token;

    if (!token) {
        return next(new Error("Unauthorized: No token provided"));
    }

    const cleanToken = token.startsWith('Bearer ') ? token.split(' ')[1] : token;

    try {

        jwt.verify(cleanToken, getKey, {
            issuer: `${process.env.KEYCLOAK_URL || 'https://auth.silvercore.fr'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}`,
            algorithms: ['RS256']
        }, async (err, decoded: any) => {

            if (err) {
                console.error("[WS] Auth error:", err.message);
                return next(new Error("Unauthorized: Invalid token"));
            }

            try {
                const keycloakId = decoded.sub;

                const dbUser = await prisma.user.findUnique({
                    where: { id: keycloakId }
                });

                if (!dbUser) {
                    console.error("[WS] User not found:", keycloakId);
                    return next(new Error("Unauthorized: User not found in database"));
                }

                socket.data.userId = dbUser.id;
                next();
            } catch (dbErr: any) {
                console.error("[WS] DB error:", dbErr.message);
                next(new Error("Unauthorized: Internal error"));
            }

        });

    }
    catch (error: any) {
        console.error("Erreur d'auth Socket.io :", error.message);
        next(new Error("Unauthorized: Authentication failed"));
    }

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

        prisma.orgKey.findMany({
            where: { userId },
            select: { orgId: true }
        }).then(async (keys) => {
            const orgIds = keys.map(k => k.orgId);
            // Stocker les orgIds dans socket.data pour les utiliser à la déconnexion
            socket.data.orgIds = orgIds;
            orgIds.forEach(orgId => socket.join(`org:${orgId}`));
            
            // Restore status globally on connection
            const user = await prisma.user.findUnique({ where: { id: userId }, select: { data: true } });
            if (user && user.data) {
                // Utiliser lastStatus si disponible, sinon 'online' par défaut
                let lastStatus = (user.data as { lastStatus?: string }).lastStatus || 'online';
                // ❌ Ne pas forcer 'online' si lastStatus === 'offline' (l'utilisateur peut vouloir rester invisible)

                await prisma.user.update({
                    where: { id: userId },
                    data: { data: { ...user.data as Object, status: lastStatus } }
                });
                
                // ❌ Ne pas émettre user-status-changed ici : le client n'est pas encore dans les rooms
                // Le client émettra 'request-status-sync' après avoir rejoint les rooms
            }
        }).catch(err => console.error("[WS] Error auto-joining orgs:", err));
    }

    // Écouteur pour la synchronisation des statuts après que le client ait rejoint les rooms
    socket.on('request-status-sync', async ({ orgId }: { orgId: string }) => {
        const userId = socket.data.userId;
        if (!userId) return;
        
        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { data: true }
        });
        
        if (user?.data) {
            const status = (user.data as { status?: string }).status || 'online';
            io.to(`org:${orgId}`).emit('user-status-changed', { userId, status });
        }
    });

    // Rate Limiting and Payload Size Validation (MED-02)
    socket.use(([event, ...args], next) => {
        const now = Date.now();
        // Initialize rate limit data for this socket if not present
        if (!socket.data.rateLimit || socket.data.rateLimit.resetTime < now) {
            socket.data.rateLimit = { count: 0, resetTime: now + 60000 }; // 1 minute window
        }

        socket.data.rateLimit.count++;

        if (socket.data.rateLimit.count > 120) { // Max 120 events per minute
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
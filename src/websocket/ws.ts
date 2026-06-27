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

const frontendUrl = process.env.FRONTEND_URL || 'https://192.168.1.73:5174';
const corsOrigins = frontendUrl.split(',');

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
    client.getSigningKey(header.kid, (err, key) => {
        if (err) return callback(err);
        callback(null, key?.getPublicKey());
    });
};

io.use(async (socket: any, next: any) => {
    
    const token = socket.handshake.auth.token;

    if (!token) 
    {
        return next(new Error("Unauthorized: No token provided"));
    }

    const cleanToken = token.startsWith('Bearer ') ? token.split(' ')[1] : token;

    try {
        
        jwt.verify(cleanToken, getKey, {
            issuer: `${process.env.KEYCLOAK_URL || 'https://auth.silvercore.fr'}/realms/${process.env.KEYCLOAK_REALM || 'master-dev'}`,
            algorithms: ['RS256']
        }, async (err, decoded: any) => {

            if (err) 
            {
                return next(new Error("Unauthorized: Invalid token"));
            }

            const keycloakId = decoded.sub;

            const dbUser = await prisma.user.findUnique({ 
                where: { id: keycloakId } 
            });

            if (!dbUser) 
            {
                return next(new Error("Unauthorized: User not found in database"));
            }

            socket.data.userId = dbUser.id;
            
            next();

        });

    } 
    catch (error) 
    {
        console.error("Erreur d'auth Socket.io :", error);
        next(new Error("Unauthorized: Authentication failed"));
    }
    
});

io.on("connection", (socket) => {

    const userId = socket.data.userId;

    if (userId) 
    {
        socket.join(`user:${userId}`);
    }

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
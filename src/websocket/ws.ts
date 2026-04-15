import { Server } from "socket.io";
import { createServer } from 'http';
import routes from "./routes/index";
import { prisma } from "@/lib/prisma";


const httpServer = createServer();


const io = new Server(httpServer, {
    cors: { origin: process.env.FRONTEND_URL || 'http://localhost:5174' },
    path: "/socket",
    transports: ["websocket", "polling"]
});


Pour porter ton middleware Socket.io de Clerk vers Keycloak, on va utiliser la même logique que pour ton middleware Express : valider le jeton avec jsonwebtoken et jwks-rsa.

Voici la version TypeScript adaptée pour ton serveur de sockets.
1. Installation des outils

Assure-toi d'avoir ces paquets (ce sont les mêmes que pour l'API) :
Bash

npm install jsonwebtoken jwks-rsa

2. Le middleware Socket.io pour Keycloak
TypeScript

import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { Socket } from 'socket.io';

const client = jwksClient({
  jwksUri: 'https://auth.silvercore.fr/realms/SilverTeams/protocol/openid-connect/certs'
});


const getKey = (header: any, callback: any) => {
    client.getSigningKey(header.kid, (err, key) => {
        if (err) return callback(err);
        callback(null, key?.getPublicKey());
    });
};

io.use(async (socket: Socket, next: any) => {
    
    const token = socket.handshake.auth.token;

    if (!token) 
    {
        return next(new Error("Unauthorized: No token provided"));
    }

    const cleanToken = token.startsWith('Bearer ') ? token.split(' ')[1] : token;

    try {
        
        jwt.verify(cleanToken, getKey, {
            issuer: 'https://auth.silvercore.fr/realms/SilverTeams',
            algorithms: ['RS256']
        }, async (err, decoded: any) => {

            if (err) 
            {
                return next(new Error("Unauthorized: Invalid token"));
            }

            const keycloakId = decoded.sub;

            const dbUser = await prisma.user.findUnique({ 
                where: { keycloakId: keycloakId } 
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

    routes.forEach((registerRoutes) => {
        registerRoutes(io, socket);
    });

});


console.log("Socket.IO server running...");

httpServer.listen(process.env.SOCKETIO_PORT || 3434, () => {
  console.log(`WebSocket server is running on port ${process.env.SOCKETIO_PORT || 3434}`);
});
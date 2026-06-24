import { Server } from "socket.io";
import { createServer } from 'http';
import routes from "./routes/index.js";
import jwt from 'jsonwebtoken';
import jwksClient from 'jwks-rsa';
import { prisma } from "@/lib/prisma.js";
import "dotenv/config";


const httpServer = createServer();

const io = new Server(httpServer, {
    cors: { origin: process.env.FRONTEND_URL || 'http://localhost:5174' },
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

httpServer.listen(process.env.SOCKETIO_PORT || 3434, () => {
  console.log(`WebSocket server is running on port ${process.env.SOCKETIO_PORT || 3434}`);
});

export { io };
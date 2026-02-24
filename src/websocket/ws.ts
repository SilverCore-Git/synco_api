import { Server } from "socket.io";
import { createServer } from 'http';
import routes from "./routes/index";
import { clerkClient } from "@clerk/express";


const httpServer = createServer();


const io = new Server(httpServer, {
    cors: { origin: '*' },
    path: "/socket/space",
    transports: ["websocket", "polling"]
});



io.use(async (socket, next) => {
    
    const token = socket.handshake.auth.token;

    if (!token)
    {
        return next(new Error("Unauthorized: No token provided"));
    }

    try {
        
        const sessionClaims = await clerkClient.verifyToken(token);
        
        socket.data.userId = sessionClaims.sub;

        next();

    } 
    catch (error) 
    {
        console.error("Erreur d'auth Socket.io :", error);
        next(new Error("Unauthorized: Invalid token"));
    }

});

io.on("connection", (socket) => {

    routes.forEach((registerRoutes) => {
        registerRoutes(io, socket);
    });

});


console.log("Socket.IO server running...");

httpServer.listen('3434', () => {
  console.log(`Serveur WebSocket sur le port 3434`);
});
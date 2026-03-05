import { Server } from "socket.io";
import { createServer } from 'http';
import routes from "./routes/index";
import { verifyToken } from "@clerk/backend";
import { prisma } from "@/lib/prisma";


const httpServer = createServer();


const io = new Server(httpServer, {
    cors: { origin: process.env.FRONTEND_URL || 'http://localhost:5174' },
    path: "/socket",
    transports: ["websocket", "polling"]
});



io.use(async (socket, next) => {
    
    const token = socket.handshake.auth.token;

    if (!token)
    {
        return next(new Error("Unauthorized: No token provided"));
    }

    try {
        
        const sessionClaims = await verifyToken(token, {
            jwtKey: process.env.CLERK_JWT_KEY as string
        });
        
        const dbUser = await prisma.user.findUnique({ where: { clerkId: sessionClaims.sub } });
        socket.data.userId = dbUser.id;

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

httpServer.listen(process.env.SOCKETIO_PORT || 3434, () => {
  console.log(`WebSocket server is running on port ${process.env.SOCKETIO_PORT || 3434}`);
});
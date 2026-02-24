import { Server } from "socket.io";
import { createServer } from 'http';


const httpServer = createServer();


const io = new Server(httpServer, {
    cors: { origin: '*' },
    path: "/socket/space",
    transports: ["websocket", "polling"]
});


io.on("connection", (socket) => {



});

console.log("Socket.IO server running...");

httpServer.listen('3434', () => {
  console.log(`Serveur WebSocket sur le port 3434`);
});
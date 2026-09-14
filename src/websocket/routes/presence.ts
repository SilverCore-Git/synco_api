import { Server, Socket } from "socket.io";
import * as presence from "@/services/presence.js";


export default (io: Server, socket: Socket) => {

    // Emitted by the mobile app (Capacitor) once it has been backgrounded
    // past the idle delay. No-op if the user's manual preference isn't
    // "online" (a manual dnd/idle/offline is never overridden).
    socket.on('presence:background', async () => {
        await presence.setBackground(io, socket);
    });

    // Emitted when the mobile app returns to the foreground, if it had
    // previously gone idle from presence:background.
    socket.on('presence:foreground', async () => {
        await presence.setForeground(io, socket);
    });

};

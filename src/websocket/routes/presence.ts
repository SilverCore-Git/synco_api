import { Server, Socket } from "socket.io";
import * as presence from "@/services/presence.js";


export default (io: Server, socket: Socket) => {

    // Emitted by the mobile app (Capacitor) once it has been backgrounded
    // past the idle delay. No-op if the user's manual preference isn't
    // "online" (a manual dnd/idle/offline is never overridden).
    socket.on('presence:background', async () => {
        await presence.setBackground(io, socket);
    });

    // Emitted by every client (web, desktop, mobile) whenever the screen starts or stops being
    // really looked at, and on each (re)connection. Only gates pushes/e-mails for the
    // conversation this socket has open (presence.isWatchingRoom), never the visible status.
    socket.on('presence:attention', (attentive: unknown) => {
        if (typeof attentive !== 'boolean') return;
        presence.setAttention(socket, attentive);
    });

    // Emitted when the mobile app returns to the foreground, if it had
    // previously gone idle from presence:background.
    socket.on('presence:foreground', async () => {
        await presence.setForeground(io, socket);
    });

};

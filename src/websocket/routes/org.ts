import getPermission from "@/utils/getPermission.js";
import { Server, Socket } from "socket.io";
import * as presence from "@/services/presence.js";


export default (io: Server, socket: Socket) => {

    socket.on('join-org', async ({ orgId }: { orgId: string }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation.');
        
        socket.join(`org:${orgId}`);

        console.log(`[WS] User ${userId} joined org ${orgId}`);

        return 0;

    });


    socket.on('disconnecting', async () => {

        const userId = socket.data.userId;
        if (!userId) return;

        // Marks the user offline only once this was their last connection,
        // after a short grace period (see services/presence.ts). lastStatus
        // (their manual preference) is left untouched so it's restored on
        // the next connection.
        await presence.unregisterConnection(io, socket);

        console.log(`[WS] User ${userId} disconnected.`);

    });
    
};
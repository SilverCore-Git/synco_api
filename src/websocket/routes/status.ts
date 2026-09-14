import { Server, Socket } from "socket.io";
import * as presence from "@/services/presence.js";
import type { UserStatus } from "@/types/types.js";


export default (io: Server, socket: Socket) => {

    // orgId is no longer needed to target the broadcast: a manual status
    // change is now reflected to every org the user belongs to, not just
    // the one currently open in the UI. Kept in the payload for backward
    // compatibility with the existing client emit.
    socket.on('update-status', async ({ status }: { orgId?: string, status: UserStatus }) => {
        await presence.setManualStatus(io, socket, status);
    });

};
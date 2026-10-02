import { Server, Socket } from "socket.io";
import * as presence from "@/services/presence.js";
import type { UserStatus } from "@/types/types.js";


export default (io: Server, socket: Socket) => {

    // orgId is no longer needed to target the broadcast: a manual status
    // change is now reflected to every org the user belongs to, not just
    // the one currently open in the UI. Kept in the payload for backward
    // compatibility with the existing client emit.
    const VALID_STATUSES = new Set<UserStatus>(['online', 'dnd', 'idle', 'offline']);
    socket.on('update-status', async (payload: { status?: unknown }) => {
        const status = payload?.status;
        // `UserStatus` n'est qu'un type TypeScript : sans ce contrôle
        // d'exécution, n'importe quelle valeur JSON (chaîne longue, objet
        // ~500 Ko) était écrite dans User.data puis diffusée à toutes les
        // organisations de l'utilisateur (audit QW11).
        if (typeof status !== 'string' || !VALID_STATUSES.has(status as UserStatus)) return;
        await presence.setManualStatus(io, socket, status as UserStatus);
    });

};
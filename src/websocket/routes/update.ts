import getPermission from "@/utils/getPermission.js";
import { Server, Socket } from "socket.io";


export default (_io: Server, socket: Socket) => {


    socket.on('update-org-data', async ({ orgId, data }: { orgId: string, data: { logo: string, name: string } }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId });

        // `role === 'ADMIN'` n'était jamais écrit (audit QA20) : permission
        // ORG_GENERAL, comme la route REST de mise à jour de l'org.
        if (!perm || (!perm.isOwner && !perm.permissions['ORG_GENERAL'])) return socket.emit('error', 'Accès refusé à cette organisation.');

        socket.to(`org:${orgId}`).emit('org-data-updated', {
            orgId,
            data
        });

        return 0;
    
    })
    
};
import getPermission from "@/utils/getPermission";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma";


export default (io: Server, socket: Socket) => {


    socket.on('update-org-data', async ({ orgId, data }: { orgId: string, data: { logo: string, name: string } }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId });

        if (!perm || (perm.role !== 'OWNER' && perm.role !== 'ADMIN')) return socket.emit('error', 'Accès refusé à cette organisation.');

        socket.to(`org:${orgId}`).emit('org-data-updated', {
            orgId,
            data
        });
    
    })

    
};
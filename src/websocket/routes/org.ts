import getPermission from "@/utils/getPermission.js";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";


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

        // Récupérer les rooms 'org:*' avant que le client ne les quitte
        const rooms = Array.from(socket.rooms).filter((r: any) => r.startsWith('org:'));
        if (rooms.length === 0) return;

        const userData = await prisma.user.findUnique({
            where: { id: userId },
            select: { data: true }
        });

        if (!userData) return;

        await prisma.user.update({
            where: { id: userId },
            data: {
                data: {
                    ...userData.data as Object,
                    status: 'offline',
                    lastStatus: (userData.data as { status?: string }).status || 'online'
                }
            }
        });

        // Émettre UNE SEULE FOIS vers toutes les organisations
        rooms.forEach(orgRoom => {
            io.to(orgRoom).emit('user-status-changed', {
                userId: userId,
                status: 'offline'
            });
        });

        console.log(`[WS] User ${userId} disconnected.`);

    });
    
};
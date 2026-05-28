import getPermission from "@/utils/getPermission.js";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";


export default (io: Server, socket: Socket) => {

    socket.on('join-org', async ({ orgId }: { orgId: string }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation.');
        
        socket.join(`org:${orgId}`);

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { data: true }
        });

        if (!user) return;

        const lastStatus = (user.data as { lastStatus?: string }).lastStatus || 'online';

        await prisma.user.update({
            where: { id: userId },
            data: { 
                data: { 
                    ...user.data as Object, 
                    status: lastStatus
                } 
            }
        });

        io.to(`org:${orgId}`).emit('user-status-changed', {
            userId: userId,
            status: lastStatus
        });

        console.log(`[WS] User ${userId} joined org ${orgId}`);

        return 0;

    });


    socket.on('disconnecting', async () => {

        const userId = socket.data.userId;
        if (!userId) return;

        const orgRoom = Array.from(socket.rooms).find((r: any) => r.startsWith('org:'));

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

        const rooms = Array.from(socket.rooms).filter((r: any) => r.startsWith('org:'));
        rooms.forEach(orgRoom => {
            socket.to(orgRoom).emit('user-status-changed', {
                userId: userId,
                status: 'offline'
            });
        });

        console.log(`[WS] User ${userId} disconnected.`);

        if (!orgRoom) return 404;
        io.to(orgRoom).emit('user-status-changed', {
            userId: userId,
            status: 'offline'
        });

        return 0;

    });
    
};
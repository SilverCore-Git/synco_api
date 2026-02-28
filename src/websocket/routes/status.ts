import getPermission from "@/utils/getPermission";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma";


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

        console.log(user.data)
        const lastStatus = user.data?.lastStatus || 'online';

        await prisma.user.update({
            where: { id: userId },
            data: { 
                data: { 
                    ...user.data, 
                    status: lastStatus
                } 
            }
        });

        io.to(`org:${orgId}`).emit('user-status-changed', {
            userId: userId,
            status: lastStatus
        });

        console.log(`[WS] User ${userId} joined org ${orgId}`);

    });

    socket.on('update-status', async ({ orgId, status }: { orgId: string, status: string }) => {

        const userId = socket.data.userId;

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { data: true }
        });

        if (!user) return;

        await prisma.user.update({
            where: { id: userId },
            data: { 
                data: { 
                    ...user.data, 
                    status: status,
                    lastStatus: status
                } 
            }
        });

        io.to(`org:${orgId}`).emit('user-status-changed', {
            userId: userId,
            status: status
        });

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
                    ...userData.data,
                    status: 'offline',
                    lastStatus: userData.data?.status || 'online'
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

        io.to(orgRoom).emit('user-status-changed', {
            userId: userId,
            status: 'offline'
        });

    });
    
};
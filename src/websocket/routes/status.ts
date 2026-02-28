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
            select: { data: { select: { lastStatus: true } } }
        });


        await prisma.user.update({
            where: { id: userId },
            data: { data: { status: user.data.lastStatus || 'online' } }
        });

        io.to(`org:${orgId}`).emit('user-status-changed', {
            userId: userId,
            status: user.data.lastStatus || 'online'
        });

        console.log(`[WS] User ${userId} joined org ${orgId} and is online`);

    });

    socket.on('update-status', async ({ orgId, status }: { orgId: string, status: string }) => {

        const userId = socket.data.userId;

        await prisma.user.update({
            where: { id: userId },
            data: { data: { status: status } }
        });

        io.to(`org:${orgId}`).emit('user-status-changed', {
            userId: userId,
            status: status
        });

    });

    socket.on('disconnecting', async () => {

        const userId = socket.data.userId;
        
        const rooms = Array.from(socket.rooms).filter((r: any) => r.startsWith('org:'));

        const user = await prisma.user.findUnique({
            where: { id: userId },
            select: { data: { select: { status: true } } }
        });

        await prisma.user.update({
            where: { id: userId },
            data: { data: { status: 'offline', lastStatus: user.data.status || 'online' } }
        });

        rooms.forEach(orgRoom => {
            socket.to(orgRoom).emit('user-status-changed', {
                userId: userId,
                status: 'offline'
            });
        });

    });
    
};
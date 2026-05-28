import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";


export default (io: Server, socket: Socket) => {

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
                    ...user.data as Object, 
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
    
};
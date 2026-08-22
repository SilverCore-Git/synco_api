import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";


export default (io: Server, socket: Socket) => {

    socket.on('update-status', async ({ orgId, status }: { orgId: string, status: string }) => {

        const userId = socket.data.userId;
        
        // Valider le statut
        const validStatuses = ['online', 'idle', 'dnd', 'offline'];
        if (!validStatuses.includes(status)) {
            return socket.emit('error', 'Statut invalide. Les valeurs autorisées sont : online, idle, dnd, offline.');
        }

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
                    status: status
                    // ❌ Ne pas mettre à jour lastStatus ici (géré dans org.ts à la déconnexion)
                } 
            }
        });

        io.to(`org:${orgId}`).emit('user-status-changed', {
            userId: userId,
            status: status
        });

    });
    
};
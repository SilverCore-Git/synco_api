import getPermission from "@/utils/getPermission";
import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma";
import { Category } from "@/types/types";


export default (io: Server, socket: Socket) => {


    socket.on('join-space', async ({ orgId, spaceId }: { orgId: string, spaceId: string }) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        socket.join(`space:${spaceId}`);

    })


    socket.on('update-category', async (
        { orgId, spaceId, category }: 
        { orgId: string, spaceId: string, category: Category }
    ) => {

        const userId = socket.data.userId;
        const perm = await getPermission(userId, { orgId, spaceId });
        
        if (!perm) return socket.emit('error', 'Accès refusé à cette organisation ou espace.');

        if (!category.threads || !Array.isArray(category.threads)) return;

        try {

            const updatePromises = category.threads.map((thread: any) => 
                prisma.thread.update({
                    where: { 
                        id: thread.id,
                        categoryId: category.id
                    },
                    data: { 
                        index: thread.index,
                    }
                })
            );

            await prisma.$transaction(updatePromises);

            io.to(`space:${spaceId}`).emit('category-updated', { category, spaceId, orgId });

        }
        catch (err) 
        {
            console.error("[WS] Erreur update-category:", err);
            socket.emit('error', 'Erreur lors de la mise à jour des threads.');
        }

    })
    
};
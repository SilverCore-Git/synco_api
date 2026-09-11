import { Server, Socket } from "socket.io";
import { prisma } from "@/lib/prisma.js";

export default (_io: Server, socket: Socket) => {

    socket.on('privateMeet:call', async ({ recipientId }: { recipientId: string }) => {

        const userId = socket.data.userId;

        // Only ring a user with whom the caller shares at least one
        // organization — otherwise anyone can make any other user's client
        // ring with no prior relationship (see audit M11).
        const sharedOrg = await prisma.orgMember.findFirst({
            where: { userId, organization: { members: { some: { userId: recipientId } } } },
            select: { id: true },
        });
        if (!sharedOrg) {
            socket.emit('error', "Impossible d'appeler cet utilisateur.");
            return 0;
        }

        console.log(`[WS] privateMeet:call from ${userId} to ${recipientId}`);
        socket.to(`user:${recipientId}`).emit('privateMeet:incomingCall', {
            callerId: userId,
        });

        return 0;

    })

    socket.on('privateMeet:accept', async ({ callerId }: { callerId: string }) => {

        socket.to(`user:${callerId}`).emit('privateMeet:accepted', {
            recipientId: socket.data.userId
        });

        return 0;

    })

    socket.on('privateMeet:decline', async ({ callerId }: { callerId: string }) => {

        socket.to(`user:${callerId}`).emit('privateMeet:declined', {
            recipientId: socket.data.userId
        });
        
        return 0;

    })

};
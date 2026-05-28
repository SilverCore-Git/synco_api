import { Server, Socket } from "socket.io";

export default (_io: Server, socket: Socket) => {

    socket.on('privateMeet:call', async ({ recipientId }: { recipientId: string }) => {

        console.log(`[WS] privateMeet:call from ${socket.data.userId} to ${recipientId}`);
        socket.to(`user:${recipientId}`).emit('privateMeet:incomingCall', {
            callerId: socket.data.userId,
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
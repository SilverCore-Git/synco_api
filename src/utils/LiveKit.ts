import { RoomServiceClient } from "node_modules/livekit-server-sdk/dist/RoomServiceClient.js";

const API_KEY = process.env.LIVEKIT_API_KEY;
const API_SECRET = process.env.LIVEKIT_API_SECRET;
const LIVEKIT_HOST = process.env.LIVEKIT_HOST;
const roomService = new RoomServiceClient(
    `http://${LIVEKIT_HOST}`, 
    API_KEY, 
    API_SECRET
);


async function getParticipants(room: string) 
{

    const participants = await roomService.listParticipants(room);
    return participants.map((p: any) => ({
        identity: p.identity,
        name: p.name,
        metadata: p.metadata // Utile pour l'avatar
    }));
    
}


export {
    getParticipants,
    roomService
}
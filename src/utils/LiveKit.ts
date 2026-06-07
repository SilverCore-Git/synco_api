import { RoomServiceClient } from "livekit-server-sdk";

const API_KEY = process.env.LIVEKIT_API_KEY;
const API_SECRET = process.env.LIVEKIT_API_SECRET;
const LIVEKIT_HOST = process.env.LIVEKIT_HOST;

const isLocal = LIVEKIT_HOST?.includes('localhost') || LIVEKIT_HOST?.includes('127.0.0.1');
const protocol = isLocal ? 'http' : 'https';
const roomService = new RoomServiceClient(
    `${protocol}://${LIVEKIT_HOST}`, 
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
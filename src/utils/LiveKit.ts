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


/** Sous-ensemble du client LiveKit utilisé pour sortir quelqu'un d'un appel (injecté dans les tests). */
export interface CallRoomClient {
    listRooms(names?: string[]): Promise<Array<{ name: string }>>;
    removeParticipant(room: string, identity: string): Promise<void>;
}

/**
 * Sort `identities` des appels en cours des salons `rooms` (rotation des clés, docs/plan/14 §4.2, PC120) : un retiré ne
 * garde pas la clé d'un appel chiffré après son retrait. Seules les salles actives sont visitées (par lots de 100) ; un
 * participant absent de la salle n'est pas une erreur. Rend le nombre de sorties effectives.
 */
export async function evictFromCallsWith(client: CallRoomClient, rooms: string[], identities: string[]): Promise<number> {
    if (rooms.length === 0 || identities.length === 0) return 0;
    let evicted = 0;
    const unique = [...new Set(rooms)];
    for (let i = 0; i < unique.length; i += 100) {
        const active = await client.listRooms(unique.slice(i, i + 100));
        for (const room of active) {
            for (const identity of identities) {
                try {
                    await client.removeParticipant(room.name, identity);
                    evicted++;
                } catch {
                    // Pas dans cette salle : rien à faire.
                }
            }
        }
    }
    return evicted;
}

/** Version de production : sans serveur LiveKit configuré, rien ; une panne n'empêche jamais le retrait. */
export async function evictFromCalls(rooms: string[], identities: string[]): Promise<void> {
    if (!LIVEKIT_HOST) return;
    try {
        await evictFromCallsWith(roomService, rooms, identities);
    } catch (error) {
        console.error('[LiveKit] sortie des appels non faite :', error instanceof Error ? error.message : 'erreur');
    }
}

export {
    getParticipants,
    roomService
}
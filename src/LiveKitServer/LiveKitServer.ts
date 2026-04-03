import { RoomServiceClient, AccessToken } from 'livekit-server-sdk';

const apiKey = 'SILVER_KEY_123';
const apiSecret = 'TON_SECRET_TRES_SECURISE_ICI';
const livekitHost = 'http://localhost:7880';

export const generateUserToken = (userId: string, roomName: string) => {
    const at = new AccessToken(apiKey, apiSecret, { identity: userId });
    at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
    return at.toJwt();
};

const roomService = new RoomServiceClient(livekitHost, apiKey, apiSecret);

export const kickUser = async (roomName: string, identity: string) => {
    await roomService.removeParticipant(roomName, identity);
};
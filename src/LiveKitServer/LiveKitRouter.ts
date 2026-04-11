import { Router, Request, Response } from 'express';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

const API_KEY = process.env.LIVEKIT_API_KEY || 'SILVER_KEY_123';
const API_SECRET = process.env.LIVEKIT_API_SECRET || 'TON_SECRET_TRES_SECURISE_ICI';
const LIVEKIT_HOST = process.env.LIVEKIT_HOST || 'http://localhost:7880';

const router = Router();
const roomService = new RoomServiceClient(LIVEKIT_HOST, API_KEY, API_SECRET);

/**
 * GÉNÉRATION DE TOKEN
 * POST /api/livekit/token
 */
router.post('/token', async (req: Request, res: Response) => {

    try {

        const { roomName, identity, username } = req.body;

        if (!roomName || !identity) 
        {
            return res.status(400).json({ error: "roomName et identity sont requis." });
        }

        const at = new AccessToken(API_KEY, API_SECRET, { 
            identity: identity,
            name: username || identity, // Le nom affiché dans le salon
            ttl: '2h' 
        });

        at.addGrant({ 
            roomJoin: true, 
            room: roomName, 
            canPublish: true, 
            canSubscribe: true 
        });

        const token = at.toJwt();
        return res.json({ token });

    } 
    catch (error) 
    {
        console.error("LiveKit Token Error:", error);
        return res.status(500).json({ error: "Erreur lors de la génération du token." });
    }

});

/**
 * EXPULSION D'UN UTILISATEUR
 * DELETE /api/livekit/rooms/:roomName/participants/:identity
 */
router.delete('/rooms/:roomName/participants/:identity', async (req: Request, res: Response) => {

    try {

        const { roomName, identity } = req.params;
        await roomService.removeParticipant(roomName, identity);
        return res.json({ success: true });

    } 
    catch (error) 
    {
        return res.status(500).json({ error: "Impossible d'expulser l'utilisateur." });
    }

});

/**
 * LISTER LES SALONS ACTIFS (Admin / Debug)
 * GET /api/livekit/rooms
 */
router.get('/rooms', async (_req: Request, res: Response) => {

    try {

        const rooms = await roomService.listRooms();
        return res.json(rooms);

    } catch (error) {
        return res.status(500).json({ error: "Erreur lors de la récupération des salons." });
    }

});


export default router;
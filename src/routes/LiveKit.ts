import { guardThreadWrite } from '@/services/keyRotation/keyRotationService.js';
import getUserProfile from '@/utils/getUserProfile.js';
import getPermission from '@/utils/getPermission.js';
import { requireThreadAccess } from '@/utils/access.js';
import { prisma } from '@/lib/prisma.js';
import { transcriptionForToken } from '@/services/callTranscripts/callTranscriptService.js';
import { defaultTranscriptDeps } from '@/services/callTranscripts/callTranscriptDeps.js';
import { Router, Request, Response } from 'express';
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk';

const API_KEY = process.env.LIVEKIT_API_KEY;
const API_SECRET = process.env.LIVEKIT_API_SECRET;
const LIVEKIT_HOST = process.env.LIVEKIT_HOST;

const router = Router();
const isLocal = LIVEKIT_HOST?.includes('localhost') || LIVEKIT_HOST?.includes('127.0.0.1');
const protocol = isLocal ? 'http' : 'https';
const wsProtocol = isLocal ? 'ws' : 'wss';

const roomService = new RoomServiceClient(`${protocol}://${LIVEKIT_HOST}`, API_KEY, API_SECRET);


/**
 * GÉNÉRATION DE TOKEN
 * POST /api/livekit/token
 */
router.post('/token', async (req: Request, res: Response) => {

    try {

        const { threadId } = req.body;
        const userId = req.user!.sub;

        if (!threadId || !userId)
        {
            return res.status(400).json({ error: "threadId et userId sont requis." });
        }

        // Le message d'erreur annonçait un contrôle d'appartenance AU SALON que
        // `getPermission` ne fait pas : il ne consulte ni isPrivate ni membersId,
        // donc tout membre de l'organisation obtenait un token LiveKit pour un
        // salon vocal privé. C'est la règle qu'appliquait déjà le handler
        // WebSocket join-thread (audit P4).
        const access = await requireThreadAccess(userId, threadId);
        if (!access.ok)
        {
            return res.status(access.status).json({ error: access.error });
        }
        const perm = access.perm;

        const thread = await prisma.thread.findUnique({ where: { id: threadId } });
        if (!thread)
        {
            return res.status(404).json({ error: "Salon introuvable." });
        }

        const userProfile = await getUserProfile(userId);

        if (!userProfile)
        {
            return res.status(404).json({ error: "Utilisateur non trouvé." });
        }

        const at = new AccessToken(API_KEY, API_SECRET, {
            identity: userProfile.id,
            name: userProfile.name,
            ttl: '2h'
        });

        // WRITE mirrors the text-channel permission model: a GUEST or a
        // non-writer on a read-only thread shouldn't be able to broadcast
        // audio/video merely because voice access was already granted (M5).
        const canPublish = !!perm.permissions['WRITE']
            && !(thread.isReadOnly
                && thread.ownerId !== userId
                && !thread.writersId.includes(userId)
                && !perm.permissions['THREAD_MANAGE']);

        at.addGrant({
            roomJoin: true,
            room: threadId,
            canPublish,
            canSubscribe: true,
            canUpdateOwnMetadata: true
        });

        const token = await at.toJwt();

        // E2EE media key for this room: reuses the thread's existing E2EE
        // key material (ThreadKey) rather than any new secret. It's the
        // same AES key already used for this thread's text messages,
        // already securely distributed to every member individually,
        // sealed with `pq1` or RSA-OAEP (cf. encryptThreadKeyForMember on the frontend) — the
        // opaque ciphertext returned here is meaningless without the
        // recipient's own private key. Threads without E2EE messaging
        // enabled simply have no ThreadKey row, so calls there fall back
        // to unencrypted-at-app-layer (DTLS-SRTP only), same as before.
        const threadKey = await prisma.threadKey.findUnique({
            where: { threadId_userId: { threadId, userId } }
        });
        // Le salon a une clé (chez au moins un membre) : l'appel est chiffré
        // de bout en bout, et un client sans copie ne doit pas rejoindre en
        // clair (synco_app audit FC3, échec fermé).
        const e2eeRequired = !!threadKey || (await prisma.threadKey.count({ where: { threadId } })) > 0;

        // Rotation des clés (docs/plan/14 §4.2) : ouvrir un appel chiffré sous la clé du salon est une écriture ; pendant
        // une rotation exigée, la clé est celle que l'ex-membre connaît : aucun appel chiffré sous elle.
        if (e2eeRequired) {
            const guard = await guardThreadWrite(threadId, thread.keyVersion);
            if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
        }

        // Transcription en cours (L19a, CALL_TRANSCRIPTION_FEATURE.md §4.1) : un arrivant la voit AVANT que son micro soit
        // capté. Seul un salon chiffré peut être transcrit. L'appel ne dépend jamais de la transcription (panne : null).
        let transcription: Awaited<ReturnType<typeof transcriptionForToken>> = null;
        if (e2eeRequired && thread.type === 'vocal') {
            try {
                transcription = await transcriptionForToken(defaultTranscriptDeps, { userId, threadId });
            } catch (error) {
                console.error('[LiveKit] état de la transcription non lu :', error instanceof Error ? error.name : 'erreur');
            }
        }

        return res.json({
            url: `${wsProtocol}://${LIVEKIT_HOST}`,
            token,
            e2eeKey: threadKey?.encryptedKey ?? null,
            e2eeKeyVersion: threadKey?.version ?? null,
            e2eeRequired,
            // FC4 §2 : même enveloppe que get-thread-access, pour que
            // useLiveKit.ts puisse vérifier l'origine de la clé de salon
            // avant de l'utiliser comme clé média.
            creatorId: threadKey?.creatorId ?? null,
            commitment: threadKey?.commitment ?? null,
            signature: threadKey?.signature ?? null,
            envelopeResetAt: threadKey?.envelopeResetAt?.toISOString() ?? null, // Q21 (Synco AI, L03d)
            envelopeDelegationId: threadKey?.envelopeDelegationId ?? null,
            transcription,
        });

    } 
    catch (error) 
    {
        console.error("LiveKit Token Error:", error);
        return res.status(500).json({ error: "Erreur lors de la génération du token." });
    }

});

/**
 * EXPULSION D'UN UTILISATEUR
 * DELETE /api/livekit/rooms/:threadId/participants/:identity
 */
router.delete('/rooms/:threadId/participants/:identity', async (req: Request, res: Response) => {

    try {

        const identity = String(req.params.identity);
        const threadId = String(req.params.threadId);
        const userId = req.user!.sub;

        if (!userId) {
            return res.status(401).json({ error: "Unauthorized" });
        }

        if (identity === userId) {
            return res.status(400).json({ error: "Utilisez le bouton pour quitter l'appel vous-même." });
        }

        const perm = await getPermission(userId, { threadId });
        if (!perm || (!perm.isOwner && !perm.permissions['VOICE_DISCONNECT'])) {
            return res.status(403).json({ error: "Forbidden: You do not have permission to kick this participant" });
        }

        await roomService.removeParticipant(threadId, identity);
        return res.json({ success: true });

    }
    catch (error)
    {
        return res.status(500).json({ error: "Impossible d'expulser l'utilisateur." });
    }

});

/**
 * COUPER/RÉACTIVER LE MICRO D'UN PARTICIPANT
 * POST /api/livekit/rooms/:threadId/participants/:identity/mute
 */
router.post('/rooms/:threadId/participants/:identity/mute', async (req: Request, res: Response) => {

    try {

        const identity = String(req.params.identity);
        const threadId = String(req.params.threadId);
        const userId = req.user!.sub;
        const muted = req.body?.muted !== false;

        if (!userId) {
            return res.status(401).json({ error: "Unauthorized" });
        }

        if (identity === userId) {
            return res.status(400).json({ error: "Utilisez votre propre bouton micro." });
        }

        const perm = await getPermission(userId, { threadId });
        if (!perm || (!perm.isOwner && !perm.permissions['VOICE_MUTE_OTHERS'])) {
            return res.status(403).json({ error: "Forbidden: You do not have permission to mute this participant" });
        }

        const participant = await roomService.getParticipant(threadId, identity);
        const micTrack = participant.tracks.find(t => t.source === TrackSource.MICROPHONE);

        if (micTrack) {
            await roomService.mutePublishedTrack(threadId, identity, micTrack.sid, muted);
        }

        return res.json({ success: true });

    }
    catch (error)
    {
        return res.status(500).json({ error: "Impossible de couper le micro de l'utilisateur." });
    }

});

/**
 * LISTER LES SALONS ACTIFS
 * GET /api/livekit/rooms
 */
router.get('/rooms', async (req: Request, res: Response) => {

    try {

        const userId = req.user!.sub;
        const rooms = await roomService.listRooms();

        // Les noms de salons LiveKit sont les threadId (cf. /token ci-dessus) : ne
        // renvoyer que ceux correspondant à des threads réellement accessibles à
        // l'utilisateur, jamais la liste complète de la plateforme (cf. audit CRIT-E).
        // Même règle que POST /token : sans le contrôle des salons privés, cette
        // liste énumérait les salons vocaux privés actifs de l'organisation
        // (audit P4).
        const visibleRooms = [];
        for (const room of rooms) {
            const access = await requireThreadAccess(userId, room.name);
            if (access.ok) visibleRooms.push(room);
        }

        return res.json(visibleRooms);

    } catch (error) {
        return res.status(500).json({ error: "Erreur lors de la récupération des salons." });
    }

});


export default router;
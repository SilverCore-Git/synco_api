import type { RotationDb } from '@/services/keyRotation/keyRotationService.js';
import type { TranscriptDeps } from './callTranscriptService.js';

/**
 * Dépendances de production de la transcription des appels. Tout ce qui touche Prisma, Socket.IO, LiveKit ou le
 * code de rotation est chargé PARESSEUSEMENT : le service et le routeur restent importables (et testables avec la
 * base en mémoire) sans `DATABASE_URL` ni serveur de sockets.
 */
export const defaultTranscriptDeps: TranscriptDeps = {
    db: async () => (await import('@/lib/prisma.js')).prisma,
    now: () => new Date(),
    requireThreadAccess: async (userId, threadId) => (await import('@/utils/access.js')).requireThreadAccess(userId, threadId),
    async isFeatureAllowed(db, orgId, userId) {
        const { isFeatureAllowed } = await import('@/services/aiRuntime/featurePolicy.js');
        return (await isFeatureAllowed(db, orgId, userId, 'call_transcription')).allowed;
    },
    async guardThreadWriteTx(db, threadId, keyVersion) {
        const { guardThreadWriteTx } = await import('@/services/keyRotation/keyRotationService.js');
        return guardThreadWriteTx(db as unknown as RotationDb, threadId, keyVersion);
    },
    async roomParticipants(threadId) {
        if (!process.env.LIVEKIT_HOST) return null;
        try {
            const { roomService } = await import('@/utils/LiveKit.js');
            // Les noms de salle LiveKit sont les identifiants de salon ; une salle absente de la liste est vide.
            if ((await roomService.listRooms([threadId])).length === 0) return [];
            return (await roomService.listParticipants(threadId)).map((p) => p.identity);
        } catch {
            return null;
        }
    },
    async isInRoom(threadId, userId) {
        return ((await defaultTranscriptDeps.roomParticipants(threadId)) ?? []).includes(userId);
    },
    notify(userIds, event) {
        void import('@/websocket/ws.js').then(({ io }) => {
            for (const id of userIds) io.to(`user:${id}`).emit('voc:transcription', event);
        }).catch((e) => console.error('[call-transcription] diffusion non faite :', e instanceof Error ? e.message : 'erreur'));
    },
    afterRightsChanged(userIds, spaceId, folderId) {
        void Promise.all([import('@/utils/getPermission.js'), import('@/websocket/ws.js')]).then(([perms, { io }]) => {
            // Les droits du dossier changent pour tous les rôles de l'org (DENY) : le cache de droits (30 s) est vidé en entier,
            // pas seulement pour les participants (revue M5).
            perms.invalidateAllPermissions();
            for (const id of userIds) perms.invalidateUserPermissions(id);
            if (spaceId) io.to(`space:${spaceId}`).emit('files:access-updated', { spaceId, kind: 'folder', id: folderId });
        }).catch((e) => console.error('[call-transcription] cache de droits non vidé :', e instanceof Error ? e.message : 'erreur'));
    },
};

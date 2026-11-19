/**
 * Évènements socket.io vers les membres (vibe/features/SYNCOAI_REFONTE_FEATURE.md §4.3), sans
 * contenu ni secret :
 *
 *   ai:runtime-changed  (room `org:<orgId>`)   { orgId, runtimeId, change: 'paired' | 'recertified' | 'unpaired' | 'presence', online }
 *   ai:session-status   (room `user:<userId>`) { orgId, sessionId, status, lastErrorCode }
 *
 * `@/websocket/ws.js` est chargé paresseusement (il démarre le serveur socket.io à l'import) ; une
 * notification n'est qu'un signal de rafraîchissement : un échec est ignoré.
 */

export type RuntimeChange = 'paired' | 'recertified' | 'unpaired' | 'presence';

export interface RuntimeChangedPayload {
    orgId: string;
    runtimeId: string;
    change: RuntimeChange;
    online: boolean;
}

export interface SessionStatusPayload {
    orgId: string;
    sessionId: string;
    status: string;
    lastErrorCode: string | null;
}

export interface RuntimeEventEmitter {
    runtimeChanged(payload: RuntimeChangedPayload): void;
    sessionStatus(userId: string, payload: SessionStatusPayload): void;
}

function emit(room: string, event: string, payload: object): void {
    import('@/websocket/ws.js')
        .then(({ io }) => {
            io.to(room).emit(event, payload);
        })
        .catch(() => undefined);
}

export const socketRuntimeEvents: RuntimeEventEmitter = {
    runtimeChanged(payload) {
        emit(`org:${payload.orgId}`, 'ai:runtime-changed', payload);
    },
    sessionStatus(userId, payload) {
        emit(`user:${userId}`, 'ai:session-status', payload);
    },
};

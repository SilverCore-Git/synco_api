/**
 * Filets de sécurité communs aux handlers WebSocket — audit QW1.
 *
 * Isolés de ws.ts (qui démarre un vrai serveur HTTP/Socket.IO à l'import)
 * pour rester testables sans ouvrir de port ni dépendre de la configuration
 * Keycloak/TLS du processus.
 */

// Presque tous les handlers déstructurent leur payload directement dans leur
// signature (`async ({ orgId }) => …`) : un client qui émet l'événement sans
// argument (ou avec `null`) lève une TypeError *avant* tout try/catch du
// handler. Liste exhaustive des événements dont le premier argument n'est
// volontairement pas un objet : une chaîne (jeton, id) ou rien du tout.
const NON_OBJECT_PAYLOAD_EVENTS = new Set([
    'auth:refresh', 'delete-message', 'dm:delete-message', 'leave-thread',
    'notification:subscribe', 'notification:unsubscribe',
    'presence:foreground', 'presence:background',
]);

/** Pure, testable : vrai si le premier argument d'un événement entrant a une forme acceptable. */
export function isValidWsPayload(event: string, args: unknown[]): boolean {
    if (NON_OBJECT_PAYLOAD_EVENTS.has(event)) return true;
    const first = args[0];
    return first !== undefined && first !== null && typeof first === 'object';
}

// Enveloppe `socket.on` pour qu'un handler qui lève, ou dont la promesse
// rejette, soit journalisé au lieu de sortir comme un rejet non géré — c'est
// le filet global de index.ts qui empêchait jusqu'ici le plantage du
// processus, mais au prix de couper net le reste du handler pour CE client à
// chaque appel (et de masquer l'origine exacte dans les journaux). Un filet
// par handler est plus sûr et plus lisible.
export function safeOn(socket: any) {
    const originalOn = socket.on.bind(socket);
    socket.on = (event: string, handler: (...args: any[]) => unknown) =>
        originalOn(event, (...args: any[]) => {
            try {
                const result = handler(...args);
                if (result && typeof (result as Promise<unknown>).catch === 'function') {
                    (result as Promise<unknown>).catch((err: any) =>
                        console.error(`[WS] ${event} failed:`, err?.message ?? err));
                }
            } catch (err: any) {
                console.error(`[WS] ${event} failed:`, err?.message ?? err);
            }
        });
    return socket;
}

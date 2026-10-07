import crypto from 'crypto';

/**
 * Ticket d'enregistrement sur le serveur PeerJS (synco_app audit FC6 §4).
 *
 * Le serveur PeerJS acceptait n'importe quel identifiant : un membre pouvait
 * s'enregistrer sous l'id d'un autre (ou sous son id « -meet ») et recevoir
 * ses appels ou ses sessions éphémères. Le client obtient de synco_api, par
 * une requête authentifiée, un ticket HMAC lié à son `sub`, qu'il passe comme
 * `token` PeerJS ; le serveur PeerJS ferme toute connexion dont le ticket est
 * invalide ou dont l'id n'appartient pas à ce `sub`.
 *
 * Le serveur PeerJS tourne dans le même processus (src/index.ts) : un secret
 * aléatoire par processus suffit si PEER_TICKET_SECRET n'est pas fourni. Il
 * est conservé sur globalThis : sous `bun --hot`, chaque rechargement
 * réévaluait ce module et tirait un nouveau secret, invalidant tous les
 * tickets déjà émis — les clients se reconnectaient alors en boucle avec un
 * ticket refusé.
 */

const g = globalThis as typeof globalThis & { __syncoPeerTicketSecret?: Buffer };
const SECRET = process.env.PEER_TICKET_SECRET
    ? Buffer.from(process.env.PEER_TICKET_SECRET)
    : (g.__syncoPeerTicketSecret ??= crypto.randomBytes(32));

// Le client réutilise le même token à chaque reconnexion PeerJS.
const TTL_SECONDS = 24 * 3600;

const mac = (payload: string) => crypto.createHmac('sha256', SECRET).update(`synco-peer-ticket-v1|${payload}`).digest('base64url');

export function signPeerTicket(sub: string, now = Date.now()): string {
    const payload = Buffer.from(JSON.stringify({ sub, exp: Math.floor(now / 1000) + TTL_SECONDS })).toString('base64url');
    return `${payload}.${mac(payload)}`;
}

/** `sub` du ticket s'il est authentique et non expiré, sinon null. */
export function verifyPeerTicket(ticket: string | undefined | null, now = Date.now()): string | null {
    if (!ticket || typeof ticket !== 'string') return null;
    const [payload, sig] = ticket.split('.');
    if (!payload || !sig) return null;
    const expected = Buffer.from(mac(payload));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    try {
        const { sub, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof sub !== 'string' || typeof exp !== 'number' || exp * 1000 < now) return null;
        return sub;
    } catch {
        return null;
    }
}

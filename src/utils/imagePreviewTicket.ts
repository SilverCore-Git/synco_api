import crypto from 'crypto';

/**
 * Ticket d'accès à l'image d'un aperçu de lien (routes/linkPreviewImage.ts).
 *
 * Cette route est forcément publique (en dehors d'authMiddleware) : elle est
 * appelée par une balise <img src>, qui ne peut porter aucun en-tête
 * Authorization. Le ticket, signé par routes/linkPreview.ts (qui lui est
 * authentifié) à chaque réponse, est lié à l'URL exacte de l'image — sans ça
 * n'importe qui pourrait réutiliser un ticket valide pour faire proxier une
 * tout autre image par ce point d'accès public.
 *
 * Même schéma que peerTicket.ts (HMAC-SHA256, payload+signature base64url
 * séparés par un point, secret par variable d'env avec repli aléatoire par
 * processus — suffisant puisque signature et vérification tournent dans le
 * même processus synco_api).
 */

const SECRET = process.env.IMAGE_PREVIEW_TICKET_SECRET
    ? Buffer.from(process.env.IMAGE_PREVIEW_TICKET_SECRET)
    : crypto.randomBytes(32);

// Court : l'image est affichée dans la minute qui suit la réponse JSON qui
// porte ce ticket, jamais relue indépendamment bien après.
const TTL_SECONDS = 15 * 60;

const mac = (payload: string) => crypto.createHmac('sha256', SECRET).update(`synco-image-preview-ticket-v1|${payload}`).digest('base64url');

export function signImagePreviewTicket(url: string, now = Date.now()): string {
    const payload = Buffer.from(JSON.stringify({ url, exp: Math.floor(now / 1000) + TTL_SECONDS })).toString('base64url');
    return `${payload}.${mac(payload)}`;
}

/** URL couverte par le ticket s'il est authentique, non expiré et correspond à `url`, sinon null. */
export function verifyImagePreviewTicket(ticket: string | undefined | null, url: string, now = Date.now()): boolean {
    if (!ticket || typeof ticket !== 'string') return false;
    const [payload, sig] = ticket.split('.');
    if (!payload || !sig) return false;
    const expected = Buffer.from(mac(payload));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return false;
    try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof parsed.url !== 'string' || typeof parsed.exp !== 'number') return false;
        if (parsed.exp * 1000 < now) return false;
        return parsed.url === url;
    } catch {
        return false;
    }
}

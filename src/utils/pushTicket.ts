import crypto from 'crypto';

/**
 * Tickets des actions d'une notification push native (routes/pushActions.ts).
 *
 * La notification est dessinée par l'app Android elle-même (SyncoMessagingService), hors de la WebView
 * et donc sans session : ni l'avatar de l'expéditeur ni le bouton « Marquer comme lu » ne peuvent porter
 * de JWT. Chaque URL du push porte un ticket HMAC lié à son usage et à sa cible exacte :
 *   - `avatar` : l'image d'UN utilisateur, valable le temps d'afficher la notification ;
 *   - `read`   : marquer comme lue UNE notification (et le reste de sa conversation) d'UN destinataire.
 * Un ticket intercepté ne donne rien d'autre que ça.
 *
 * Même format que imagePreviewTicket.ts (payload.signature en base64url). Contrairement à lui, le secret
 * doit survivre aux redémarrages : un ticket `read` sert des heures après l'envoi du push. Sans
 * PUSH_TICKET_SECRET, repli aléatoire par processus — les boutons des pushs envoyés avant un redémarrage
 * cessent alors de fonctionner (403).
 */

export type PushTicketPurpose = 'avatar' | 'read';

if (!process.env.PUSH_TICKET_SECRET) {
    console.warn('[push] PUSH_TICKET_SECRET absent : les tickets des notifications push ne survivront pas à un redémarrage.');
}

const SECRET = process.env.PUSH_TICKET_SECRET
    ? Buffer.from(process.env.PUSH_TICKET_SECRET)
    : crypto.randomBytes(32);

const TTL_SECONDS: Record<PushTicketPurpose, number> = {
    // L'app télécharge l'avatar à la réception du push ; une marge pour un téléphone resté hors ligne.
    avatar: 24 * 60 * 60,
    // Une notification peut rester des jours dans le volet avant qu'on touche « Marquer comme lu ».
    read: 30 * 24 * 60 * 60,
};

const mac = (payload: string) => crypto.createHmac('sha256', SECRET).update(`synco-push-ticket-v1|${payload}`).digest('base64url');

export function signPushTicket(purpose: PushTicketPurpose, target: string, now = Date.now()): string {
    const payload = Buffer.from(JSON.stringify({ p: purpose, t: target, exp: Math.floor(now / 1000) + TTL_SECONDS[purpose] })).toString('base64url');
    return `${payload}.${mac(payload)}`;
}

/** Vrai si le ticket est authentique, non expiré, et émis pour cet usage et cette cible précise. */
export function verifyPushTicket(ticket: unknown, purpose: PushTicketPurpose, target: string, now = Date.now()): boolean {
    if (!ticket || typeof ticket !== 'string') return false;
    const [payload, sig] = ticket.split('.');
    if (!payload || !sig) return false;
    const expected = Buffer.from(mac(payload));
    const given = Buffer.from(sig);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return false;
    try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (parsed.p !== purpose || parsed.t !== target || typeof parsed.exp !== 'number') return false;
        return parsed.exp * 1000 >= now;
    } catch {
        return false;
    }
}

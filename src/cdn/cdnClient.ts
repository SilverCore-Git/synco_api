import { cdnConfig } from './cdnConfig.js';
import { internalHeaders } from './internalAuth.js';

/**
 * Appels de l'API vers l'écouteur interne du CDN (signés HMAC).
 *
 * Au mieux : un échec est journalisé et n'interrompt jamais l'opération de
 * l'API. Les tickets expirent de toute façon (1 h au plus), et la
 * finalisation d'un envoi revérifie les droits.
 */

const TIMEOUT_MS = 3000;

async function call(method: 'POST' | 'DELETE', path: string, payload?: object): Promise<boolean> {
    const config = cdnConfig();
    const body = payload ? JSON.stringify(payload) : '';
    try {
        const response = await fetch(`${config.internalUrl}${path}`, {
            method,
            headers: internalHeaders(config.internalSecret, method, path, body),
            body: payload ? body : undefined,
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok && response.status !== 404) {
            console.warn(`[cdnClient] ${method} ${path} : statut ${response.status}`);
            return false;
        }
        return true;
    } catch (error) {
        console.warn(`[cdnClient] ${method} ${path} : CDN injoignable`, (error as Error).message);
        return false;
    }
}

/**
 * Révoque tous les tickets de l'utilisateur émis jusqu'à maintenant
 * (bannissement, suppression de compte, retrait d'une organisation). Un
 * client légitime redemande simplement un ticket.
 */
export function revokeUserTickets(userId: string): Promise<boolean> {
    return call('POST', '/internal/v1/revocations', { sub: userId, until: Math.floor(Date.now() / 1000) });
}

/** `sub` des tickets émis pour un lien de téléchargement (≤ 64 caractères). */
export const linkTicketSub = (linkId: string) => `link:${linkId}`;

/**
 * Coupe les tickets déjà émis pour un lien (révocation, retrait d'un
 * destinataire, suspension). Les destinataires restants redemandent un
 * ticket, revérifié par l'API.
 */
export function revokeLinkTickets(linkId: string): Promise<boolean> {
    return call('POST', '/internal/v1/revocations', { sub: linkTicketSub(linkId), until: Math.floor(Date.now() / 1000) });
}

/** Annule un envoi en cours côté CDN (session et octets reçus supprimés). */
export function abortCdnUpload(tid: string): Promise<boolean> {
    return call('DELETE', `/internal/v1/uploads/${tid}`);
}

/** `sub` des tickets de téléchargement émis pour une demande de signature (E_SIGNATURE_FEATURE.md §6.2). */
export const signatureTicketSub = (requestId: string) => `sig:${requestId}`;

/** Coupe les tickets déjà émis pour une demande de signature (annulation, suspension). */
export function revokeSignatureTickets(requestId: string): Promise<boolean> {
    return call('POST', '/internal/v1/revocations', { sub: signatureTicketSub(requestId), until: Math.floor(Date.now() / 1000) });
}

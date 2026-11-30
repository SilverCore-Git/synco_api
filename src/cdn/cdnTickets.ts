import { randomUUID, sign, type KeyObject } from 'crypto';
import { cdnConfig } from './cdnConfig.js';

/**
 * Tickets synco_cdn (format sct1), signés Ed25519 avec node:crypto.
 *
 *   sct1.<kid>.<contenu JSON en base64url>.<signature base64url>
 *
 * La signature couvre "synco-cdn-ticket\0" || "sct1." || kid || "." || contenu.
 * Le CDN vérifie seul (clé publique) : aucun appel à l'API par requête.
 * Spécification et vecteurs partagés : synco_cdn/docs/plan/02-tickets.md,
 * synco_cdn/tests/vectors/ (rejoués par cdnTickets.test.ts).
 */

/** Bornes appliquées par le CDN à tout ticket d'envoi. */
export const MIN_PART_SIZE = 64 * 1024;
export const MAX_PART_SIZE = 64 * 1024 * 1024;
export const MAX_PARTS = 100_000;

export const UPLOAD_TICKET_TTL_SECS = 60 * 60;
export const DOWNLOAD_TICKET_TTL_SECS = 15 * 60;

const PREFIX = 'sct1';
const DOMAIN = Buffer.from('synco-cdn-ticket\0', 'latin1');

export interface UploadClaims {
    op: 'up';
    tid: string;
    fid: string;
    sub: string;
    iat: number;
    exp: number;
    size: number;
    psz: number;
}

export interface DownloadClaims {
    op: 'down';
    tid: string;
    fid: string;
    sub: string;
    iat: number;
    exp: number;
    size: number;
    /** Date de modification en ns, en chaîne (dépasse la précision d'un nombre JSON). */
    mtime: string;
}

export interface SignedTicket {
    ticket: string;
    /** Expiration, en millisecondes Unix (pour le client). */
    expiresAt: number;
}

/** Signe un contenu brut. Exporté pour les tests (vecteurs partagés). */
export function signClaims(claims: UploadClaims | DownloadClaims, key: KeyObject, kid: string): string {
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
    const signed = `${PREFIX}.${kid}.${payload}`;
    const signature = sign(null, Buffer.concat([DOMAIN, Buffer.from(signed, 'utf8')]), key).toString('base64url');
    return `${signed}.${signature}`;
}

export function partCount(size: number, partSize: number): number {
    return Math.max(1, Math.ceil(size / partSize));
}

/** Géométrie acceptée par le CDN ; à contrôler avant d'ouvrir un transfert. */
export function isValidGeometry(size: number, partSize: number, maxFileBytes: number): boolean {
    return Number.isSafeInteger(size) && size >= 0 && size <= maxFileBytes
        && Number.isSafeInteger(partSize) && partSize >= MIN_PART_SIZE && partSize <= MAX_PART_SIZE
        && partCount(size, partSize) <= MAX_PARTS;
}

const nowSecs = () => Math.floor(Date.now() / 1000);

export function signUploadTicket(input: { tid: string; fid: string; sub: string; size: number; partSize: number }): SignedTicket {
    const config = cdnConfig();
    const iat = nowSecs();
    const exp = iat + UPLOAD_TICKET_TTL_SECS;
    const ticket = signClaims({
        op: 'up', tid: input.tid, fid: input.fid, sub: input.sub, iat, exp, size: input.size, psz: input.partSize,
    }, config.ticketKey, config.ticketKid);
    return { ticket, expiresAt: exp * 1000 };
}

/** Durée d'un ticket de téléchargement : celle demandée (relais CDN du runtime, 60 s), jamais au-delà du défaut de 15 min, au moins 1 s. */
export function downloadTicketTtl(ttlSecs?: number): number {
    if (ttlSecs === undefined || !Number.isFinite(ttlSecs)) return DOWNLOAD_TICKET_TTL_SECS;
    return Math.max(1, Math.min(Math.floor(ttlSecs), DOWNLOAD_TICKET_TTL_SECS));
}

/**
 * `size` et `mtimeNs` décrivent le blob au moment de l'émission
 * (fs.stat({ bigint: true })) : si le fichier change ensuite, le CDN répond
 * 409 file_changed au lieu de mélanger deux versions.
 * `ttlSecs` (facultatif, plafonné à 15 min) raccourcit la durée du ticket.
 */
export function signDownloadTicket(input: { fid: string; sub: string; size: number; mtimeNs: bigint; ttlSecs?: number }): SignedTicket {
    const config = cdnConfig();
    const iat = nowSecs();
    const exp = iat + downloadTicketTtl(input.ttlSecs);
    const ticket = signClaims({
        op: 'down', tid: randomUUID(), fid: input.fid, sub: input.sub, iat, exp,
        size: input.size, mtime: input.mtimeNs.toString(),
    }, config.ticketKey, config.ticketKid);
    return { ticket, expiresAt: exp * 1000 };
}

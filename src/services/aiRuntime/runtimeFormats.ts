import { createHash, createPublicKey } from 'crypto';

/**
 * Contraintes communes des formats du Synco AI Runtime (synco_ai_runtime/docs/plan/00 §3, 01 §1-§3).
 * Une valeur qui ne respecte pas sa contrainte est REFUSÉE, jamais échappée (00 §3.2).
 */

/** Identifiants (orgId, userId, runtimeId, sessionId, authId…) : 00 §3.2. */
export const IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** runtimeId : UUID en minuscules (01 §1). */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isIdentifier = (v: unknown): v is string => typeof v === 'string' && IDENTIFIER_PATTERN.test(v);
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_PATTERN.test(v);
/** Entier décimal non signé ≤ 2⁵³ − 1 (00 §3.2). */
export const isSafeUint = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Décode un b64u canonique (sans remplissage, ré-encodage identique) de `bytes` octets exactement. */
export function decodeB64uExact(value: unknown, bytes: number): Buffer | null {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
    const buf = Buffer.from(value, 'base64url');
    if (buf.length !== bytes || buf.toString('base64url') !== value) return null;
    return buf;
}

/** Décode un b64 standard canonique (avec remplissage) de `bytes` octets exactement. */
export function decodeB64Exact(value: unknown, bytes: number): Buffer | null {
    if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
    const buf = Buffer.from(value, 'base64');
    if (buf.length !== bytes || buf.toString('base64') !== value) return null;
    return buf;
}

export const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest();

/**
 * URL canonique d'un runtime (01 §3) : https, ni identifiants, ni requête, ni fragment, hôte en
 * minuscules, port 443 omis, chemin sans `/` final ni `|`, espace ou `%`, ≤ 255 caractères.
 * Renvoie la forme canonique ou null.
 */
export function canonicalRuntimeUrl(raw: unknown): string | null {
    if (typeof raw !== 'string' || raw.length > 255 || /[\s|]/.test(raw)) return null;
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        return null;
    }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || raw.includes('?') || raw.includes('#')) return null;
    const path = u.pathname.replace(/\/+$/, '');
    if (/[%|\s]/.test(path)) return null;
    const out = `https://${u.host.toLowerCase()}${path}`;
    return out.length <= 255 ? out : null;
}

/** Clé publique P-256 sous forme d'objet JWK canonique (01 §1, 00 §3.1). */
export interface EcPublicJwk {
    crv: 'P-256';
    kty: 'EC';
    x: string;
    y: string;
}

/** Valide un JWK-EC P-256 : exactement crv, kty, x, y ; coordonnées b64u de 32 octets ; point sur la courbe. */
export function parseEcPublicJwk(value: unknown): EcPublicJwk | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    if (keys.join(',') !== 'crv,kty,x,y' || obj.crv !== 'P-256' || obj.kty !== 'EC') return null;
    if (!decodeB64uExact(obj.x, 32) || !decodeB64uExact(obj.y, 32)) return null;
    const jwk: EcPublicJwk = { crv: 'P-256', kty: 'EC', x: obj.x as string, y: obj.y as string };
    try {
        createPublicKey({ key: { ...jwk }, format: 'jwk' });
    } catch {
        return null; // point hors courbe
    }
    return jwk;
}

/** Sérialisation RFC 7638 : `{"crv":"P-256","kty":"EC","x":"…","y":"…"}` (00 §3.1). */
export const canonicalEcJwk = (jwk: EcPublicJwk): string =>
    `{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`;

/** Empreinte du runtime (01 §2.1) : hex minuscule de SHA-256("synco-rt-fpr-v1|" id "|" sig "|" kex "|" csk). */
export function runtimeFingerprint(runtimeId: string, sig: string, kex: EcPublicJwk, csk: EcPublicJwk): string {
    return sha256(`synco-rt-fpr-v1|${runtimeId}|${sig}|${canonicalEcJwk(kex)}|${canonicalEcJwk(csk)}`).toString('hex');
}

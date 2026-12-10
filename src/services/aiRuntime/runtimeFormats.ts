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

/** Longueur maximale d'une URL canonique (01 §3). */
export const MAX_RUNTIME_URL_LENGTH = 255;
/** Longueur maximale de l'entrée, en octets UTF-8 (01 §3). */
const MAX_RUNTIME_URL_INPUT_BYTES = 2048;

/** Minuscules ASCII SEULEMENT (`to_ascii_lowercase`) : « K » (signe kelvin) ne devient jamais « k ». */
const asciiLower = (v: string): string => v.replace(/[A-Z]/g, (c) => c.toLowerCase());
const isHostLabel = (label: string): boolean => /^[a-z0-9-]{1,63}$/.test(label) && !label.startsWith('-') && !label.endsWith('-');
/** IPv4 décimal pointé canonique : 4 octets décimaux ≤ 255, sans zéro de tête. */
const isCanonicalIpv4 = (host: string): boolean => {
    const parts = host.split('.');
    return parts.length === 4 && parts.every((p) => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255);
};
/**
 * Un dernier label numérique (`2130706433`, `1.2.3.4.5`) ou hexadécimal `0x…` serait lu comme une
 * IPv4 par les navigateurs (WHATWG) sous plusieurs écritures : seul l'IPv4 décimal pointé canonique
 * est admis, pour que la forme canonique reste unique.
 */
const isUnambiguousHost = (host: string): boolean => {
    const last = host.slice(host.lastIndexOf('.') + 1);
    return !/^([0-9]*|0x[0-9a-f]*)$/.test(last) || isCanonicalIpv4(host);
};

/**
 * URL canonique d'un runtime (01 §3) — PORTAGE EXACT de `canonical_runtime_url`
 * (synco_ai_runtime/crates/synco-e2ee/src/runtime_cert.rs), qui fait foi (00 §6 Q12 = A, L03c ;
 * vecteurs `urlCases` de runtime-identity.json rejoués par tests/vectors/synco-e2ee/) :
 *   - entrée ≤ 2 048 octets, sans `?`, `#`, `@`, `\` ni blanc ;
 *   - `https` (casse indifférente en entrée) ; `http` seulement pour `http://localhost:<port>` et
 *     `http://127.0.0.1:<port>`, port explicite, et seulement si `allowDevHttp` ;
 *   - hôte en minuscules ASCII, ≤ 253 caractères, labels `[a-z0-9-]{1,63}` sans `-` en tête ni en fin
 *     (donc ni `_`, ni IDN non encodé, ni point final, ni IPv6) ; dernier label ni numérique ni `0x…`,
 *     sauf IPv4 décimal pointé canonique ;
 *   - port de 1 à 5 chiffres, 1 à 65535 ; 443 omis en `https` ;
 *   - chemin `[A-Za-z0-9-._~/]`, un seul `/` final retiré, ni `//`, ni segment `.` / `..` ;
 *   - résultat ≤ 255 caractères.
 * Renvoie la forme canonique, ou null (`url_invalid`).
 */
export function canonicalRuntimeUrl(raw: unknown, options: { allowDevHttp?: boolean } = {}): string | null {
    if (typeof raw !== 'string') return null;
    if (Buffer.byteLength(raw, 'utf8') > MAX_RUNTIME_URL_INPUT_BYTES || /[?#@\\]/.test(raw) || /\p{White_Space}/u.test(raw)) return null;
    const sep = raw.indexOf('://');
    if (sep < 0) return null;
    const scheme = asciiLower(raw.slice(0, sep));
    const rest = raw.slice(sep + 3);
    const slash = rest.indexOf('/');
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    let path = slash < 0 ? '' : rest.slice(slash);
    let host = authority;
    let port: number | null = null;
    const colon = authority.lastIndexOf(':');
    if (colon >= 0) {
        const p = authority.slice(colon + 1);
        if (!/^[0-9]{1,5}$/.test(p)) return null;
        port = Number(p);
        if (port === 0 || port > 65_535) return null;
        host = authority.slice(0, colon);
    }
    host = asciiLower(host);
    if (host.length === 0 || host.length > 253 || !host.split('.').every(isHostLabel) || !isUnambiguousHost(host)) return null;
    if (scheme === 'https') {
        if (port === 443) port = null;
    } else if (!(scheme === 'http' && options.allowDevHttp === true && port !== null && (host === 'localhost' || host === '127.0.0.1'))) {
        return null;
    }
    if (path.endsWith('/')) path = path.slice(0, -1);
    if (!/^[A-Za-z0-9\-._~/]*$/.test(path) || path.endsWith('/') || path.includes('//') || path.split('/').some((seg) => seg === '.' || seg === '..')) {
        return null;
    }
    const url = `${scheme}://${host}${port === null ? '' : `:${port}`}${path}`;
    return url.length <= MAX_RUNTIME_URL_LENGTH ? url : null;
}

/** `check_canonical_url` de la crate : l'URL d'un certificat doit être DÉJÀ canonique. */
export function isCanonicalRuntimeUrl(url: unknown, options: { allowDevHttp?: boolean } = {}): url is string {
    return typeof url === 'string' && canonicalRuntimeUrl(url, options) === url;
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

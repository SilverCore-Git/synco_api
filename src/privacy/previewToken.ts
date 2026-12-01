import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Jeton d'aperçu (R3, C2 §6) : un HMAC sur ce que l'aperçu a annoncé (type, org, nombre, date de
 * coupure ou nouvelle durée), lié à la personne qui l'a demandé et valable 10 minutes. L'exécution
 * ne supprime que ce que le jeton a annoncé, avec la même date de coupure.
 *
 * Le secret vient de `PRIVACY_PREVIEW_SECRET` ; sans lui, un secret aléatoire par processus (les
 * aperçus ne survivent alors pas à un redémarrage, ce qui est sans danger : on refait l'aperçu).
 */

export const PREVIEW_TTL_MS = 10 * 60_000;

export interface PreviewClaims {
    /** `purge` ou `retention` : un jeton ne sert qu'à son usage. */
    kind: 'purge' | 'retention';
    actorId: string;
    dataTypeId: string;
    orgId: string | null;
    /** Nombre annoncé. */
    count: number;
    /** Purge : date de coupure figée (ISO). */
    cutoff?: string;
    /** Durée : nouvelle durée proposée. */
    days?: number;
    /** Empreinte des durées et périmètres figés à l'aperçu (purge) : l'exécution refuse s'ils ont changé. */
    plan?: string;
    /** Identifiant unique du jeton : sert à l'usage unique. */
    jti: string;
    exp: number;
}

const fallbackSecret = randomBytes(32);

function secret(): Buffer {
    return process.env.PRIVACY_PREVIEW_SECRET ? Buffer.from(process.env.PRIVACY_PREVIEW_SECRET) : fallbackSecret;
}

const mac = (payload: string): string => createHmac('sha256', secret()).update(`synco-privacy-preview-v1|${payload}`).digest('base64url');

export function signPreview(claims: Omit<PreviewClaims, 'exp' | 'jti'>, now: Date): { token: string; expiresAt: Date } {
    const exp = now.getTime() + PREVIEW_TTL_MS;
    const payload = Buffer.from(JSON.stringify({ ...claims, jti: randomUUID(), exp })).toString('base64url');
    return { token: [payload, mac(payload)].join('.'), expiresAt: new Date(exp) };
}

const isClaims = (value: unknown): value is PreviewClaims => {
    if (typeof value !== 'object' || value === null) return false;
    const c = value as Record<string, unknown>;
    return (c.kind === 'purge' || c.kind === 'retention')
        && typeof c.actorId === 'string'
        && typeof c.dataTypeId === 'string'
        && (c.orgId === null || typeof c.orgId === 'string')
        && typeof c.count === 'number'
        && typeof c.exp === 'number'
        && typeof c.jti === 'string'
        && (c.plan === undefined || typeof c.plan === 'string')
        && (c.cutoff === undefined || typeof c.cutoff === 'string')
        && (c.days === undefined || typeof c.days === 'number');
};

/** Revendications du jeton si la signature, la date, l'usage et la personne sont bons ; sinon `null`. */
export function verifyPreview(token: unknown, kind: PreviewClaims['kind'], actorId: string, now: Date): PreviewClaims | null {
    if (typeof token !== 'string') return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const expected = Buffer.from(mac(payload));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    let claims: unknown;
    try {
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (!isClaims(claims)) return null;
    if (claims.kind !== kind || claims.actorId !== actorId || claims.exp < now.getTime()) return null;
    return claims;
}

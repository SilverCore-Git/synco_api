import { createPublicKey, sign, verify, type KeyObject } from 'crypto';
import { aiRuntimeConfig } from './runtimeConfig.js';
import { decodeB64uExact, isIdentifier, isSafeUint, isUuid } from './runtimeFormats.js';

/**
 * Tickets IA (synco_ai_runtime/docs/plan/02-tickets.md), sur le modèle de `src/cdn/cdnTickets.ts` :
 *
 *   <préfixe>.<kid>.<contenu JSON b64u>.<signature Ed25519 b64u>
 *   signature sur  domaine ‖ utf8("<préfixe>." kid "." contenu)
 *
 * | Famille | Domaine                       | Destinataire                  | op        |
 * |---------|-------------------------------|-------------------------------|-----------|
 * | srt1    | "synco-ai-runtime-ticket\0"   | runtime (`rt` = runtimeId)    | connect   |
 * | sgt1    | "synco-ai-gateway-ticket\0"   | passerelle (`gw` = URL)       | llm       |
 *
 * L'API ÉMET seulement ; la vérification est faite par le runtime (L05) et la passerelle (L04).
 * `verifyAiTicket` est l'implémentation de RÉFÉRENCE de 02 §5 : elle sert aux tests et aux vecteurs
 * partagés (tests/vectors/ai-runtime/), rejoués en Rust.
 */

export type AiTicketFamily = 'srt1' | 'sgt1';

export const AI_TICKET_DOMAINS: Readonly<Record<AiTicketFamily, string>> = {
    srt1: 'synco-ai-runtime-ticket\0',
    sgt1: 'synco-ai-gateway-ticket\0',
};

/** Durées émises et maximales acceptées, en secondes (02 §6). */
export const AI_TICKET_TTL_SECS: Readonly<Record<AiTicketFamily, number>> = { srt1: 300, sgt1: 300 };
export const AI_TICKET_MAX_LIFETIME_SECS: Readonly<Record<AiTicketFamily, number>> = { srt1: 600, sgt1: 900 };
export const AI_TICKET_CLOCK_SKEW_SECS = 30;
export const AI_TICKET_MAX_LENGTH = 2048;

export interface RuntimeTicketClaims {
    op: 'connect';
    sub: string;
    org: string;
    rt: string;
    conv: string;
    iat: number;
    exp: number;
}

export interface GatewayTicketClaims {
    op: 'llm';
    sub: string;
    org: string;
    gw: string;
    rt?: string;
    iat: number;
    exp: number;
}

export interface SignedAiTicket {
    ticket: string;
    /** Expiration en millisecondes Unix (pour le client). */
    expiresAt: number;
}

/**
 * Signature de bas niveau : contenu JSON brut, préfixe et domaine quelconques. Utilisée par
 * `signAiTicket` et par le générateur de vecteurs (cas négatifs : domaine croisé, contenu non JSON).
 */
export function signTicketRaw(prefix: string, domain: string, kid: string, payloadJson: string, key: KeyObject): string {
    const payload = Buffer.from(payloadJson, 'utf8').toString('base64url');
    const signed = `${prefix}.${kid}.${payload}`;
    const signature = sign(null, Buffer.concat([Buffer.from(domain, 'latin1'), Buffer.from(signed, 'utf8')]), key);
    return `${signed}.${signature.toString('base64url')}`;
}

/** Ordre des champs : celui de 02 §3/§4 (les exemples de la spec sont reproduits à l'octet près). */
function serializeClaims(family: AiTicketFamily, claims: RuntimeTicketClaims | GatewayTicketClaims): string {
    if (family === 'srt1') {
        const c = claims as RuntimeTicketClaims;
        return JSON.stringify({ op: c.op, sub: c.sub, org: c.org, rt: c.rt, conv: c.conv, iat: c.iat, exp: c.exp });
    }
    const c = claims as GatewayTicketClaims;
    return JSON.stringify({ op: c.op, sub: c.sub, org: c.org, gw: c.gw, ...(c.rt !== undefined && { rt: c.rt }), iat: c.iat, exp: c.exp });
}

export function signAiTicket(family: 'srt1', claims: RuntimeTicketClaims, key: KeyObject, kid: string): string;
export function signAiTicket(family: 'sgt1', claims: GatewayTicketClaims, key: KeyObject, kid: string): string;
export function signAiTicket(family: AiTicketFamily, claims: RuntimeTicketClaims | GatewayTicketClaims, key: KeyObject, kid: string): string {
    return signTicketRaw(family, AI_TICKET_DOMAINS[family], kid, serializeClaims(family, claims), key);
}

const nowSecs = (): number => Math.floor(Date.now() / 1000);

function requireConfig() {
    const config = aiRuntimeConfig();
    if (!config) throw new Error('module runtime désactivé (AI_TICKET_* absents)');
    return config;
}

/** Ticket `srt1` (op connect, 300 s) pour ouvrir le WebSocket d'une conversation sur le runtime. */
export function issueRuntimeTicket(input: { sub: string; org: string; rt: string; conv: string }, now: number = nowSecs()): SignedAiTicket {
    const config = requireConfig();
    const exp = now + AI_TICKET_TTL_SECS.srt1;
    const ticket = signAiTicket('srt1', { op: 'connect', sub: input.sub, org: input.org, rt: input.rt, conv: input.conv, iat: now, exp }, config.ticketKey, config.ticketKid);
    return { ticket, expiresAt: exp * 1000 };
}

/** Ticket `sgt1` (op llm, 300 s) pour la passerelle ; `rt` renseigné quand le runtime le demande. */
export function issueGatewayTicket(input: { sub: string; org: string; gw: string; rt?: string }, now: number = nowSecs()): SignedAiTicket {
    const config = requireConfig();
    const exp = now + AI_TICKET_TTL_SECS.sgt1;
    const ticket = signAiTicket('sgt1', {
        op: 'llm', sub: input.sub, org: input.org, gw: input.gw, ...(input.rt !== undefined && { rt: input.rt }), iat: now, exp,
    }, config.ticketKey, config.ticketKid);
    return { ticket, expiresAt: exp * 1000 };
}

/** Corps de GET /api/ai/ticket-keys (02 §7). */
export function publishedTicketKeys(): { v: 1; keys: Record<string, string> } | null {
    const config = aiRuntimeConfig();
    return config ? { v: 1, keys: { ...config.publishedKeys } } : null;
}

// ---------------------------------------------------------------------------
// Vérification de référence (02 §5)
// ---------------------------------------------------------------------------

export type AiTicketErrorCode =
    | 'ticket_missing'
    | 'ticket_invalid'
    | 'ticket_unknown_key'
    | 'ticket_expired'
    | 'ticket_wrong_operation'
    | 'ticket_wrong_audience'
    | 'ticket_wrong_org'
    | 'ticket_wrong_conversation'
    | 'ticket_revoked';

/** Ce que connaît le vérificateur : runtime (srt1) ou passerelle (sgt1). */
export type AiTicketVerifier =
    | {
          family: 'srt1';
          runtimeId: string;
          /** Org appairée. */
          orgId: string;
          /** Conversation du chemin du WebSocket. */
          conv: string;
          revokedUsers?: ReadonlyArray<{ userId: string; until: number }>;
          revokedConversations?: readonly string[];
      }
    | { family: 'sgt1'; gatewayUrl: string; allowedOrgs: readonly string[] };

export type AiTicketVerification =
    | { ok: true; claims: RuntimeTicketClaims | GatewayTicketClaims }
    | { ok: false; code: AiTicketErrorCode };

const KNOWN_OPS = new Set(['connect', 'llm']);
const FIELDS: Readonly<Record<AiTicketFamily, { required: readonly string[]; optional: readonly string[] }>> = {
    srt1: { required: ['op', 'sub', 'org', 'rt', 'conv', 'iat', 'exp'], optional: [] },
    sgt1: { required: ['op', 'sub', 'org', 'gw', 'iat', 'exp'], optional: ['rt'] },
};

function parseClaims(family: AiTicketFamily, json: string): Record<string, unknown> | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(json);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const { required, optional } = FIELDS[family];
    for (const k of Object.keys(obj)) if (!required.includes(k) && !optional.includes(k)) return null;
    for (const k of required) if (!(k in obj)) return null;
    if (typeof obj.op !== 'string' || !KNOWN_OPS.has(obj.op)) return null;
    if (!isIdentifier(obj.sub) || !isIdentifier(obj.org) || !isSafeUint(obj.iat) || !isSafeUint(obj.exp)) return null;
    if (family === 'srt1') {
        if (!isUuid(obj.rt) || !isIdentifier(obj.conv)) return null;
    } else {
        if (typeof obj.gw !== 'string' || obj.gw.length === 0 || obj.gw.length > 255) return null;
        if ('rt' in obj && !isUuid(obj.rt)) return null;
    }
    return obj;
}

/**
 * Vérifie un ticket dans l'ordre de 02 §5. `keys` : kid → clé publique (b64u 32 octets ou KeyObject).
 * Chaque échec renvoie un code ; jamais d'exception sur une entrée hostile.
 */
export function verifyAiTicket(
    ticket: string | undefined | null,
    keys: Readonly<Record<string, string | KeyObject>>,
    verifier: AiTicketVerifier,
    now: number = nowSecs(),
): AiTicketVerification {
    const fail = (code: AiTicketErrorCode): AiTicketVerification => ({ ok: false, code });
    const { family } = verifier;

    // 1. Longueur, quatre parties, préfixe.
    if (!ticket) return fail('ticket_missing');
    if (Buffer.byteLength(ticket, 'utf8') > AI_TICKET_MAX_LENGTH) return fail('ticket_invalid');
    const parts = ticket.split('.');
    if (parts.length !== 4) return fail('ticket_invalid');
    const [prefix, kid, payload, signatureB64u] = parts as [string, string, string, string];
    if (prefix !== family || !/^[a-z0-9-]{1,32}$/.test(kid) || !/^[A-Za-z0-9_-]+$/.test(payload)) return fail('ticket_invalid');

    // 2. kid connu.
    const rawKey = Object.prototype.hasOwnProperty.call(keys, kid) ? keys[kid] : undefined;
    if (rawKey === undefined) return fail('ticket_unknown_key');
    let publicKey: KeyObject;
    try {
        publicKey = typeof rawKey === 'string'
            ? createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: rawKey }, format: 'jwk' })
            : rawKey;
    } catch {
        return fail('ticket_unknown_key');
    }

    // 3. Signature avec le domaine du vérificateur, AVANT tout décodage JSON.
    const signature = decodeB64uExact(signatureB64u, 64);
    if (!signature) return fail('ticket_invalid');
    const signed = Buffer.concat([Buffer.from(AI_TICKET_DOMAINS[family], 'latin1'), Buffer.from(`${prefix}.${kid}.${payload}`, 'utf8')]);
    let valid = false;
    try {
        valid = verify(null, signed, publicKey, signature);
    } catch {
        valid = false;
    }
    if (!valid) return fail('ticket_invalid');

    // 4. JSON strict.
    const payloadBytes = Buffer.from(payload, 'base64url');
    if (payloadBytes.toString('base64url') !== payload) return fail('ticket_invalid');
    const claims = parseClaims(family, payloadBytes.toString('utf8'));
    if (!claims) return fail('ticket_invalid');
    const iat = claims.iat as number;
    const exp = claims.exp as number;

    // 5. Fenêtre de validité, durée maximale.
    if (now < iat - AI_TICKET_CLOCK_SKEW_SECS) return fail('ticket_invalid');
    if (now >= exp + AI_TICKET_CLOCK_SKEW_SECS) return fail('ticket_expired');
    if (exp - iat > AI_TICKET_MAX_LIFETIME_SECS[family]) return fail('ticket_invalid');

    // 6. Opération.
    if (claims.op !== (family === 'srt1' ? 'connect' : 'llm')) return fail('ticket_wrong_operation');

    if (verifier.family === 'srt1') {
        // 7-9. Runtime : destinataire, org appairée, conversation, révocations.
        if (claims.rt !== verifier.runtimeId) return fail('ticket_wrong_audience');
        if (claims.org !== verifier.orgId) return fail('ticket_wrong_org');
        if (claims.conv !== verifier.conv) return fail('ticket_wrong_conversation');
        if (verifier.revokedConversations?.includes(claims.conv as string)) return fail('ticket_revoked');
        if (verifier.revokedUsers?.some(r => r.userId === claims.sub && iat < r.until)) return fail('ticket_revoked');
        return { ok: true, claims: claims as unknown as RuntimeTicketClaims };
    }
    // 7-8. Passerelle : URL configurée, org dans SYNCO_ALLOWED_ORGS.
    if (claims.gw !== verifier.gatewayUrl) return fail('ticket_wrong_audience');
    if (!verifier.allowedOrgs.includes(claims.org as string)) return fail('ticket_wrong_org');
    return { ok: true, claims: claims as unknown as GatewayTicketClaims };
}

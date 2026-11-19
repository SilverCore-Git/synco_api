import { createPublicKey, sign, verify, type KeyObject } from 'crypto';
import { LRUCache } from 'lru-cache';
import {
    RUNTIME_MAX_CLOCK_DRIFT_SECS,
    RUNTIME_NO_AUTH_PLACEHOLDER,
    RUNTIME_NONCE_TTL_SECS,
    RUNTIME_REQUEST_SIGNATURE_DOMAIN,
} from './runtimeAuthContract.js';
import { decodeB64uExact, isIdentifier, sha256 } from './runtimeFormats.js';

/**
 * Requêtes signées runtime → API (synco_ai_runtime/docs/plan/04-canal-interne.md §2), fonctions
 * pures : octets signés, analyse des en-têtes, vérification Ed25519, cache anti-rejeu. Le
 * middleware Express et la mise à niveau WebSocket (runtimeAuth.ts, runtimeStream.ts) les composent.
 *
 *   "synco-rt-request-v1\0" ‖ utf8(METHOD "\n" PATH "\n" TS "\n" NONCE "\n" RUNTIME_ID "\n" AUTH "\n" b64u(SHA-256(CORPS)))
 */

export interface RuntimeRequestFields {
    method: string;
    /** Chemin ET chaîne de requête, tels qu'envoyés (`req.originalUrl`). */
    path: string;
    timestamp: string;
    nonce: string;
    runtimeId: string;
    /** `x-synco-auth`, ou undefined (→ "-"). */
    authId: string | undefined;
    body: Buffer;
}

/** Chaîne signée, sans le domaine (utile aux vecteurs et au diagnostic). */
export function runtimeRequestSigningString(f: RuntimeRequestFields): string {
    return [
        f.method.toUpperCase(),
        f.path,
        f.timestamp,
        f.nonce,
        f.runtimeId,
        f.authId ?? RUNTIME_NO_AUTH_PLACEHOLDER,
        sha256(f.body).toString('base64url'),
    ].join('\n');
}

export function runtimeRequestSignedBytes(f: RuntimeRequestFields): Buffer {
    return Buffer.concat([Buffer.from(RUNTIME_REQUEST_SIGNATURE_DOMAIN, 'latin1'), Buffer.from(runtimeRequestSigningString(f), 'utf8')]);
}

/** Signature (b64u) d'une requête : implémentation de référence du côté runtime (vecteurs, tests). */
export function signRuntimeRequest(f: RuntimeRequestFields, key: KeyObject): string {
    return sign(null, runtimeRequestSignedBytes(f), key).toString('base64url');
}

/** En-têtes bruts tels que reçus (Express / IncomingMessage : noms en minuscules). */
export type RawHeaders = Record<string, string | string[] | undefined>;

export interface ParsedSignatureHeaders {
    runtimeId: string;
    timestamp: string;
    nonce: string;
    authId: string | undefined;
    signature: Buffer;
}

const single = (v: string | string[] | undefined): string | undefined => (typeof v === 'string' ? v : undefined);

/** Étape 1 de 04 §2.3 : en-têtes présents et bien formés, sinon null (→ `rt_sig_missing`). */
export function parseSignatureHeaders(headers: RawHeaders): ParsedSignatureHeaders | null {
    const runtimeId = single(headers['x-synco-runtime']);
    const timestamp = single(headers['x-synco-timestamp']);
    const nonce = single(headers['x-synco-nonce']);
    const auth = headers['x-synco-auth'];
    const signatureB64u = single(headers['x-synco-signature']);
    if (!isIdentifier(runtimeId) || !timestamp || !/^\d{1,12}$/.test(timestamp)) return null;
    if (!decodeB64uExact(nonce, 16)) return null;
    if (auth !== undefined && !isIdentifier(auth)) return null;
    const signature = decodeB64uExact(signatureB64u, 64);
    if (!signature) return null;
    return { runtimeId, timestamp, nonce: nonce as string, authId: auth as string | undefined, signature };
}

/** Étape 2 : |TS − maintenant| ≤ 60 s. */
export const isWithinClockWindow = (timestamp: string, nowSecs: number): boolean =>
    Math.abs(Number(timestamp) - nowSecs) <= RUNTIME_MAX_CLOCK_DRIFT_SECS;

const publicKeyCache = new LRUCache<string, KeyObject>({ max: 1000 });

/** Clé publique Ed25519 depuis le b64u de ses 32 octets bruts (`AiRuntime.sigPublicKey`), ou null. */
export function ed25519PublicKeyFromB64u(b64u: string): KeyObject | null {
    const hit = publicKeyCache.get(b64u);
    if (hit) return hit;
    if (!decodeB64uExact(b64u, 32)) return null;
    try {
        const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64u }, format: 'jwk' });
        publicKeyCache.set(b64u, key);
        return key;
    } catch {
        return null;
    }
}

/** Étape 4 : signature Ed25519 valide avec la clé enregistrée. */
export function verifyRuntimeRequestSignature(f: RuntimeRequestFields, signature: Buffer, sigPublicKeyB64u: string): boolean {
    const key = ed25519PublicKeyFromB64u(sigPublicKeyB64u);
    if (!key) return false;
    try {
        return verify(null, runtimeRequestSignedBytes(f), key, signature);
    } catch {
        return false;
    }
}

/** Nonces gardés au plus par runtime : 50 req/s × 120 s + rafale de 200, arrondi (09 §4). */
export const RUNTIME_NONCES_PER_RUNTIME = 8000;

export type NonceCheck = 'fresh' | 'replay' | 'full';

/**
 * Étape 5 : anti-rejeu `(runtimeId, nonce)`, durée de vie 120 s (≥ 2 × fenêtre).
 *
 * Un ensemble PAR RUNTIME, borné, qui n'évince JAMAIS un nonce encore dans sa durée de vie : quand
 * l'ensemble d'un runtime est plein, la requête est refusée (`full` → `rt_rate_limited`). Ainsi un
 * runtime (même malveillant, appairé par un admin quelconque) ne peut ni évincer les nonces d'un
 * autre runtime, ni les siens, pour faire réaccepter une requête capturée dans sa fenêtre.
 * Les insertions se font à durée de vie constante : l'ordre d'insertion est l'ordre d'expiration,
 * la purge se fait par le début.
 * Limite connue (04 §2.3) : propre à l'instance ; un déploiement multi-instance devra le partager.
 */
export class RuntimeNonceCache {
    private readonly byRuntime = new Map<string, Map<string, number>>();

    constructor(
        private readonly capacityPerRuntime: number = RUNTIME_NONCES_PER_RUNTIME,
        private readonly ttlSecs: number = RUNTIME_NONCE_TTL_SECS,
    ) {}

    private purge(runtimeId: string, set: Map<string, number>, nowSecs: number): void {
        for (const [nonce, expiresAt] of set) {
            if (expiresAt > nowSecs) break;
            set.delete(nonce);
        }
        if (set.size === 0) this.byRuntime.delete(runtimeId);
    }

    /** `fresh` : nonce neuf, enregistré ; `replay` : déjà vu ; `full` : ensemble plein, rien n'est évincé. */
    checkAndInsert(runtimeId: string, nonce: string, nowSecs: number): NonceCheck {
        let set = this.byRuntime.get(runtimeId);
        if (set) this.purge(runtimeId, set, nowSecs);
        set = this.byRuntime.get(runtimeId);
        const seen = set?.get(nonce);
        if (seen !== undefined && seen > nowSecs) return 'replay';
        if (set && set.size >= this.capacityPerRuntime) return 'full';
        if (!set) {
            set = new Map();
            this.byRuntime.set(runtimeId, set);
        }
        set.set(nonce, nowSecs + this.ttlSecs);
        return 'fresh';
    }

    size(runtimeId: string): number {
        return this.byRuntime.get(runtimeId)?.size ?? 0;
    }
}

import { ml_dsa44, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

/**
 * E2EE v5 (P0) : vérification des signatures ML-DSA côté serveur (décisions D16, D17, D22, D24, D25).
 * Mêmes règles que synco_app (src/assets/utils/pqSig.ts) et synco_ai_runtime (synco-e2ee, module pq),
 * vérifiées par les fixtures croisées de tests/vectors/synco-e2ee/ (pq-v5.json, pq-from-rust.json).
 *
 * - Clé publique : `{"alg":"ML-DSA-87"|"ML-DSA-44","kty":"AKP","pub":"<base64url>"}` (RFC 9964),
 *   forme canonique dans cet ordre, sans espaces, jamais de membre `priv`.
 * - ML-DSA pur, avec la chaîne de contexte FIPS 204 obligatoire : le domaine `synco-e5-…`.
 * - L'API ne signe jamais : elle ne fait que vérifier (preuves, certificats, transitions… en P1).
 *
 * Rien n'est encore branché (P0).
 */

export type PqSignAlg = 'ML-DSA-87' | 'ML-DSA-44';

const SCHEMES = { 'ML-DSA-87': ml_dsa87, 'ML-DSA-44': ml_dsa44 } as const;

export const SIG_LENGTHS = {
    'ML-DSA-87': { publicKey: 2592, signature: 4627 },
    'ML-DSA-44': { publicKey: 1312, signature: 2420 },
} as const;

const DOMAIN_RE = /^synco-e5-[a-z0-9][a-z0-9.-]*$/;

/** Domaine de signature → contexte FIPS 204 (≤ 255 octets, préfixe `synco-e5-`). */
export function signDomain(domain: string): Uint8Array {
    if (typeof domain !== 'string' || !DOMAIN_RE.test(domain) || domain.length > 255) throw new Error('Domaine de signature invalide');
    return new TextEncoder().encode(domain);
}

/** base64url sans remplissage, forme canonique exigée (bits de fin nuls). */
export function fromB64u(text: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) throw new Error('base64url invalide');
    const bytes = new Uint8Array(Buffer.from(text, 'base64url'));
    if (Buffer.from(bytes).toString('base64url') !== text) throw new Error('base64url non canonique');
    return bytes;
}

const parseJwk = (publicKey: string | object): Record<string, unknown> => {
    const k = (typeof publicKey === 'string' ? JSON.parse(publicKey) : publicKey) as Record<string, unknown>;
    if (!k || typeof k !== 'object' || Array.isArray(k)) throw new Error('Clé publique invalide');
    return k;
};

/** Niveau et octets d'une clé publique ML-DSA ; `expected` impose le niveau. */
export function pqSignPublicKey(publicKey: string | object, expected?: PqSignAlg): { alg: PqSignAlg; pub: Uint8Array } {
    const k = parseJwk(publicKey);
    if (k.kty !== 'AKP' || (k.alg !== 'ML-DSA-87' && k.alg !== 'ML-DSA-44') || typeof k.pub !== 'string') throw new Error('Clé publique ML-DSA invalide');
    if (expected && k.alg !== expected) throw new Error(`Clé ${expected} attendue`);
    if ('priv' in k) throw new Error('Une clé publique ne porte pas de membre priv');
    const alg = k.alg as PqSignAlg;
    const pub = fromB64u(k.pub);
    if (pub.length !== SIG_LENGTHS[alg].publicKey) throw new Error('Clé publique ML-DSA de longueur invalide');
    return { alg, pub };
}

/** Forme canonique d'une clé publique ML-DSA. */
export function canonicalPqSignKey(publicKey: string | object): string {
    const { alg, pub } = pqSignPublicKey(publicKey);
    return JSON.stringify({ alg, kty: 'AKP', pub: Buffer.from(pub).toString('base64url') });
}

/** `true` si la clé publique de signature est ML-DSA (v5), `false` si ECDSA P-256 ; lève sinon. */
export function isPqSignKey(publicKey: string | object): boolean {
    const k = parseJwk(publicKey);
    if (k.kty === 'EC' && k.crv === 'P-256') return false;
    if (k.kty === 'AKP' && (k.alg === 'ML-DSA-87' || k.alg === 'ML-DSA-44')) return true;
    throw new Error('Type de clé de signature inconnu');
}

/**
 * Vérifie une signature ML-DSA pour `domain`. Rend `false` pour une signature fausse, de mauvaise
 * longueur ou d'un autre domaine ; lève seulement pour une clé ou un domaine mal formés.
 */
export function pqVerify(publicKey: string | object, signature: Uint8Array, message: Uint8Array, domain: string, expected?: PqSignAlg): boolean {
    const { alg, pub } = pqSignPublicKey(publicKey, expected);
    const context = signDomain(domain);
    if (!(signature instanceof Uint8Array) || signature.length !== SIG_LENGTHS[alg].signature) return false;
    try {
        return SCHEMES[alg].verify(signature, message, pub, { context });
    } catch {
        return false;
    }
}

import { canonicalPqSignKey, fromB64u, pqSignPublicKey, pqVerify } from './pqSig.js';

/**
 * E2EE v5 (spéc §3.3, D22, D29) : clés d'identité des deux générations et signatures de l'identité.
 *
 * - Identité v4 : chiffrement RSA (JWK `{e,kty,n}`), signature ECDSA P-256 (`{crv,kty,x,y}`).
 * - Identité v5 : chiffrement ML-KEM-1024, signature ML-DSA-87 (AKP `{alg,kty,pub}`).
 * La forme de la clé de signature choisit l'algorithme : ECDSA (P1363, sans domaine) ou ML-DSA-87
 * avec le domaine FIPS 204 de la famille d'objets (D29). Les octets signés sont inchangés.
 */

export const IDENTITY_DOMAINS = {
  keyEnvelope: 'synco-e5-key-envelope',
  deviceCert: 'synco-e5-device-cert',
  identityTransition: 'synco-e5-identity-transition',
  identityPredecessors: 'synco-e5-identity-predecessors',
  actionProof: 'synco-e5-action-proof',
  textDecl: 'synco-e5-text-decl',
  supportStaffKey: 'synco-e5-support-staff-key',
  rtMandate: 'synco-e5-rt-mandate',
  rtCert: 'synco-e5-rt-cert',
  rtEntry: 'synco-e5-rt-entry',
  msgKeyCert: 'synco-e5-msgkey-cert',
} as const;
export type IdentityFamily = keyof typeof IDENTITY_DOMAINS;

export type Generation = 'v4' | 'v5';

const KEM_PUBLIC_KEY_BYTES = 1568;

/** Interrupteur serveur de la P2 : création d'identités v5 (après l'audit externe). */
export function v5Enabled(): boolean {
  return process.env.E2EE_V5 === 'on';
}

const parse = (raw: string | object): Record<string, unknown> | null => {
  try {
    const k = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return k && typeof k === 'object' && !Array.isArray(k) ? (k as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const ecParts = (k: Record<string, unknown> | null) =>
  k && k.kty === 'EC' && k.crv === 'P-256' && typeof k.x === 'string' && typeof k.y === 'string' ? { x: k.x, y: k.y } : null;

/** Clé ML-KEM-1024 AKP canonique, ou null. */
function canonicalKem(k: Record<string, unknown> | null): string | null {
  if (!k || k.kty !== 'AKP' || k.alg !== 'ML-KEM-1024' || typeof k.pub !== 'string' || 'priv' in k) return null;
  try {
    const pub = fromB64u(k.pub);
    if (pub.length !== KEM_PUBLIC_KEY_BYTES) return null;
    return JSON.stringify({ alg: 'ML-KEM-1024', kty: 'AKP', pub: k.pub });
  } catch {
    return null;
  }
}

/** Clé de signature d'identité canonique : EC P-256 `{crv,kty,x,y}` ou ML-DSA-87 AKP ; null sinon. */
export function canonicalIdentitySignKey(raw: string | object): { canonical: string; generation: Generation } | null {
  const k = parse(raw);
  const ec = ecParts(k);
  if (ec) return { canonical: JSON.stringify({ crv: 'P-256', kty: 'EC', x: ec.x, y: ec.y }), generation: 'v4' };
  try {
    pqSignPublicKey(raw, 'ML-DSA-87');
    return { canonical: canonicalPqSignKey(raw), generation: 'v5' };
  } catch {
    return null;
  }
}

/** Clé de chiffrement d'identité canonique (§3.3) : RSA `{e,kty,n}` ou ML-KEM-1024 AKP ; null sinon. */
export function canonicalEncryptionKey(raw: string | object): { canonical: string; generation: Generation } | null {
  const k = parse(raw);
  if (k && k.kty === 'RSA' && typeof k.n === 'string' && typeof k.e === 'string') {
    return { canonical: JSON.stringify({ e: k.e, kty: 'RSA', n: k.n }), generation: 'v4' };
  }
  const kem = canonicalKem(k);
  return kem ? { canonical: kem, generation: 'v5' } : null;
}

/**
 * Clé d'appareil telle que l'inclut le certificat d'appareil : EC P-256 dans l'ordre historique
 * `{kty,crv,x,y}` (synco_app e2eeV4.ts), ou ML-KEM-1024 AKP canonique (D15) ; null sinon.
 */
export function canonicalDeviceKey(raw: string | object): { canonical: string; generation: Generation } | null {
  const k = parse(raw);
  const ec = ecParts(k);
  if (ec) return { canonical: JSON.stringify({ kty: 'EC', crv: 'P-256', x: ec.x, y: ec.y }), generation: 'v4' };
  const kem = canonicalKem(k);
  return kem ? { canonical: kem, generation: 'v5' } : null;
}

/** base64 standard, forme canonique exigée. */
function fromB64Strict(text: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) throw new Error('base64 invalide');
  const bytes = new Uint8Array(Buffer.from(text, 'base64'));
  if (Buffer.from(bytes).toString('base64') !== text) throw new Error('base64 non canonique');
  return bytes;
}

/**
 * Vérifie une signature de l'identité `publicSignKey` sur `message`. ECDSA P-256 pour une identité
 * v4 (base64 tolérant, comme avant), ML-DSA-87 avec le domaine de `family` pour une identité v5.
 * `false` pour toute clé ou signature inexploitable.
 */
export async function verifyIdentitySignature(publicSignKey: string | object, signatureB64: string, message: Uint8Array, family: IdentityFamily): Promise<boolean> {
  if (typeof signatureB64 !== 'string' || !signatureB64) return false;
  const key = canonicalIdentitySignKey(publicSignKey);
  if (!key) return false;
  try {
    if (key.generation === 'v5') {
      return pqVerify(key.canonical, fromB64Strict(signatureB64), message, IDENTITY_DOMAINS[family], 'ML-DSA-87');
    }
    const ecKey = await crypto.subtle.importKey('jwk', JSON.parse(key.canonical), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, ecKey, Uint8Array.from(Buffer.from(signatureB64, 'base64')), new Uint8Array(message));
  } catch {
    return false;
  }
}

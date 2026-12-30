import { createHash } from 'crypto';
import { canonicalPqSignKey, pqSignPublicKey, pqVerify } from './pqSig.js';

/**
 * E2EE v5 (D26-D28) : certificat de clé de messages `mkc1`. Mêmes règles que synco_app
 * (src/assets/utils/msgV5.ts), vérifiées par tests/vectors/synco-e2ee/msg-v5.json.
 *
 * La clé de messages ML-DSA-44 d'un appareil est certifiée par l'identité ML-DSA-87 du compte :
 *   octets signés : synco-mkc1|<userId>|<deviceId>|<mkid>|<clé ML-DSA-44 canonique>|<issuedAt ms>
 *   domaine FIPS 204 : synco-e5-msgkey-cert
 *   mkid : base64url des 16 premiers octets de SHA-256(clé canonique)
 */

export const MKC1_DOMAIN = 'synco-e5-msgkey-cert';
export const MKID_RE = /^[A-Za-z0-9_-]{22}$/;

export interface MessageKeyCertBody {
  userId: string;
  deviceId: string;
  mkid: string;
  publicKey: string;
  issuedAt: number;
}

// eslint-disable-next-line no-control-regex
const FIELD_RE = /^[^|\u0000-\u001f\u007f]+$/;

function field(name: string, v: string): string {
  if (typeof v !== 'string' || !FIELD_RE.test(v)) throw new Error(`Champ ${name} invalide`);
  return v;
}

/** mkid d'une clé ML-DSA-44 ; lève pour toute autre clé. */
export function messageKeyId(publicKey: string | object): string {
  pqSignPublicKey(publicKey, 'ML-DSA-44');
  const digest = createHash('sha256').update(canonicalPqSignKey(publicKey), 'utf8').digest();
  return digest.subarray(0, 16).toString('base64url');
}

export function mkc1Bytes(c: MessageKeyCertBody): Uint8Array {
  if (!MKID_RE.test(c.mkid)) throw new Error('mkid invalide');
  if (!Number.isSafeInteger(c.issuedAt) || c.issuedAt < 0) throw new Error('issuedAt invalide');
  return new TextEncoder().encode(
    ['synco-mkc1', field('userId', c.userId), field('deviceId', c.deviceId), c.mkid, canonicalPqSignKey(c.publicKey), String(c.issuedAt)].join('|'),
  );
}

/** base64 standard, forme canonique exigée. */
function fromB64(text: string): Uint8Array {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) throw new Error('base64 invalide');
  const bytes = new Uint8Array(Buffer.from(text, 'base64'));
  if (Buffer.from(bytes).toString('base64') !== text) throw new Error('base64 non canonique');
  return bytes;
}

/**
 * Vérifie un certificat contre la clé d'identité ML-DSA-87 : mkid conforme à la clé certifiée et
 * signature valide. `false` pour tout certificat mal formé ou une identité qui n'est pas ML-DSA-87.
 */
export function verifyMkc1(c: MessageKeyCertBody & { certificate: string }, identityKey: string | object): boolean {
  try {
    if (messageKeyId(c.publicKey) !== c.mkid) return false;
    return pqVerify(identityKey, fromB64(c.certificate), mkc1Bytes(c), MKC1_DOMAIN, 'ML-DSA-87');
  } catch {
    return false;
  }
}

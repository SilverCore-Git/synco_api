import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { SUBJECT_HASH_RE } from './subjectHash.js';

/**
 * Liste signée des tombstones, lue chaque jour par synco_keyguard (R2, C2 §9 point 10) : filet de
 * sécurité quand l'app n'a pas pu appeler `DELETE /v1/setup` avant la suppression du compte.
 *
 * Format (v1), partagé avec synco_keyguard (`src/tombstones.ts`) :
 *   { "payload": base64url(JSON), "signature": base64url(Ed25519(payload décodé)) }
 *   JSON = { "v": 1, "purpose": "synco-keyguard-tombstones", "issuedAt": ISO 8601, "hashes": [hex64…] }
 *
 * - Ed25519 (RFC 8032), `node:crypto` : aucune dépendance de plus des deux côtés.
 * - La signature porte sur les octets exacts de `payload` : pas de JSON canonique à reproduire.
 * - `purpose` lie la signature à cet usage ; `issuedAt` permet au keyguard de borner la fraîcheur.
 * - Aucune donnée en clair : seulement les empreintes de `subjectHash.ts`.
 *
 * Clé privée : `PRIVACY_TOMBSTONES_SIGNING_KEY`, PKCS#8 DER en base64 (une ligne), générée par
 * `bun run privacy:tombstones-keygen`. Jamais committée. Sans elle, la route répond 503.
 */

export const TOMBSTONE_LIST_PURPOSE = 'synco-keyguard-tombstones';
/** Plafond de la liste (60 jours d'effacements) : au-delà, la route refuse plutôt que de tronquer. */
export const TOMBSTONE_LIST_MAX = 100_000;

export interface TombstonePayload {
    v: 1;
    purpose: typeof TOMBSTONE_LIST_PURPOSE;
    issuedAt: string;
    hashes: string[];
}

export interface SignedTombstoneList {
    payload: string;
    signature: string;
}

export function loadTombstoneSigningKey(raw: string | undefined): KeyObject | null {
    const value = raw?.trim();
    if (!value) return null;
    const key = createPrivateKey({ key: Buffer.from(value, 'base64'), format: 'der', type: 'pkcs8' });
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('PRIVACY_TOMBSTONES_SIGNING_KEY : clé Ed25519 attendue');
    return key;
}

/** Clé publique à configurer dans le keyguard (`KEYGUARD_TOMBSTONES_PUBLIC_KEY`) : SPKI DER en base64. */
export function publicKeyOf(privateKey: KeyObject): string {
    return createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64');
}

export function signTombstoneList(hashes: readonly string[], now: Date, key: KeyObject): SignedTombstoneList {
    const bad = hashes.find((hash) => !SUBJECT_HASH_RE.test(hash));
    if (bad !== undefined) throw new Error('empreinte invalide');
    const body: TombstonePayload = { v: 1, purpose: TOMBSTONE_LIST_PURPOSE, issuedAt: now.toISOString(), hashes: [...hashes].sort() };
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    return { payload: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') };
}

/** Vérification (tests et vecteurs) : même règle que le keyguard, sans la fraîcheur. */
export function verifyTombstoneSignature(list: SignedTombstoneList, publicKeySpkiB64: string): boolean {
    const key = createPublicKey({ key: Buffer.from(publicKeySpkiB64, 'base64'), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(list.payload, 'base64url'), key, Buffer.from(list.signature, 'base64url'));
}

export async function loadTombstoneHashes(db: Pick<Db, 'deletedSubject'>): Promise<string[] | null> {
    const rows = await db.deletedSubject.findMany({ orderBy: { subjectHash: 'asc' }, take: TOMBSTONE_LIST_MAX + 1, select: { subjectHash: true } });
    if (rows.length > TOMBSTONE_LIST_MAX) return null;
    return rows.map((row) => row.subjectHash);
}

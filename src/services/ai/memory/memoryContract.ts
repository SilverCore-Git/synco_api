import { z } from 'zod';
import { isGcm1 } from '@/services/aiRuntime/conversationValidation.js';

/**
 * Contrat de la mémoire durable de l'agent (synco_ai_runtime/docs/plan/15 §4, 07 §12, 03 §2, vecteurs
 * `vectors/memory-envelope.json`). Aucun contenu de souvenir n'est jamais lu ni journalisé ici : `content` est un
 * `gcm1` sous `MK`, illisible par l'API.
 */

/** 100 souvenirs au plus par utilisateur et par org (15 §4.3). */
export const MEMORY_MAX_ENTRIES = 100;
/** 1 an après la dernière modification ou le dernier « Garder » (PC135) ; le catalogue (`ai.memory`) porte la même valeur. */
export const MEMORY_RETENTION_DAYS = 365;
export const MEMORY_RETENTION_MS = MEMORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/** Taille du `gcm1` d'un souvenir (07 §12 : « ≤ 2 Kio » pour 500 caractères ; marge pour les caractères sur 3-4 octets). */
export const MEMORY_CONTENT_MAX_CHARS = 3072;
export const MEMORY_PAGE_SIZE = 100;
/** Contrôles de forme de l'enveloppe (FC4) : engagement SHA-256, signature ECDSA P-256 P1363. */
const COMMITMENT_BYTES = 32;
const SIGNATURE_BYTES = 64;

/** Un `entryId` entre dans l'AAD (`aimem:<orgId>:<userId>:<entryId>:memory`) : UUID v4 tiré par l'appareil. */
export const ENTRY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const b64Bytes = (len: number) => (v: string) => B64.test(v) && Buffer.from(v, 'base64').length === len && Buffer.from(v, 'base64').toString('base64') === v;

/** RSA-OAEP-SHA256 d'une clé de 32 octets : 256 à 512 octets scellés (RSA-2048 à RSA-4096), b64. */
const encryptedKeySchema = z.string().min(200).max(1_400).regex(B64);

export const memoryKeyBodySchema = z
    .object({
        mkVersion: z.number().int().min(1).max(1_000_000),
        encryptedKey: encryptedKeySchema,
        commitment: z.string().refine(b64Bytes(COMMITMENT_BYTES)),
        signature: z.string().refine(b64Bytes(SIGNATURE_BYTES)),
    })
    .strict();
export type MemoryKeyBody = z.infer<typeof memoryKeyBodySchema>;

/** `gcm1:` + b64(iv 12 ‖ chiffré ‖ tag 16) : la longueur du clair déclarée doit être celle du chiffré reçu. */
export function gcm1PlainLength(content: string): number {
    const body = content.slice(5);
    const pad = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
    return (body.length / 4) * 3 - pad - 12 - 16;
}

export const memoryEntryBodySchema = z
    .object({
        mkVersion: z.number().int().min(1).max(1_000_000),
        content: z.string().max(MEMORY_CONTENT_MAX_CHARS).refine(isGcm1),
        length: z.number().int().min(1).max(MEMORY_CONTENT_MAX_CHARS),
    })
    .strict()
    .refine((b) => gcm1PlainLength(b.content) === b.length, { message: 'length ne correspond pas au chiffré' });
export type MemoryEntryBody = z.infer<typeof memoryEntryBodySchema>;

/** Interrupteur « Utiliser ma mémoire » du compte (PC160). */
export const memorySettingsBodySchema = z.object({ enabled: z.boolean() }).strict();

export const memoryCursorSchema = z.string().regex(ENTRY_ID_PATTERN).optional();

/** Codes d'erreur de la mémoire (le corps de réponse est `{ error: <code> }`, jamais un détail interne). */
export const MEMORY_ERROR_STATUS = {
    invalid_body: 400,
    invalid_envelope: 400,
    forbidden: 403,
    feature_not_allowed: 403,
    key_not_delegated: 403,
    not_found: 404,
    memory_key_exists: 409,
    memory_key_stale: 409,
    memory_full: 409,
    identity_missing: 409,
} as const;
export type MemoryErrorCode = keyof typeof MEMORY_ERROR_STATUS;

/**
 * `nextMkVersion` (PC158) : version que l'API attend au prochain `POST /key`, jointe au `404` de `GET /key` et au
 * `409 memory_key_stale` du dépôt. L'appareil s'en sert au lieu de sonder version après version.
 */
export type MemoryResult<T> = { ok: true; value: T } | { ok: false; code: MemoryErrorCode; nextMkVersion?: number };
export const memOk = <T>(value: T): MemoryResult<T> => ({ ok: true, value });
export const memErr = <T = never>(code: MemoryErrorCode, extra: { nextMkVersion?: number } = {}): MemoryResult<T> =>
    extra.nextMkVersion === undefined ? { ok: false, code } : { ok: false, code, nextMkVersion: extra.nextMkVersion };

/** Contexte lié à l'org et à l'utilisateur (FC4, 15 §4.4) : une enveloppe d'une autre org ou d'un autre utilisateur ne s'ouvre pas. */
export const memoryContext = (orgId: string, userId: string): string => `aimem:${orgId}:${userId}`;

/**
 * AAD d'un souvenir (15 §4.4) : `aimem:<orgId>:<userId>:<entryId>:memory`. L'API ne déchiffre jamais ; la constante sert
 * aux tests de vecteurs (un souvenir déplacé vers une autre ligne, un autre utilisateur ou une autre org ne s'ouvre pas).
 */
export const memoryEntryAad = (orgId: string, userId: string, entryId: string, fieldName = 'memory'): string =>
    `${memoryContext(orgId, userId)}:${entryId}:${fieldName}`;

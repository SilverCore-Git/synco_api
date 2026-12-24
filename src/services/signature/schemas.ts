import { z } from 'zod';

/** Bornes de la signature électronique (E_SIGNATURE_FEATURE.md §6). */
export const SIGNATURE_LIMITS = {
    minLifetimeMs: 5 * 60 * 1000,
    maxLifetimeMs: 90 * 24 * 3600 * 1000,
    maxActiveRequestsPerUser: 200,
    /** Signatures demandées au cachet par demande (une signature, et deux nouvelles tentatives). */
    maxSignCalls: 3,
    /** Le PDF signé ne dépasse pas la version préparée de plus de ceci (apparences, DSS, horodatages). */
    maxGrowthBytes: 8 * 1024 * 1024,
    /** Taille du PDF préparé, en clair. */
    maxBaseBytes: 200 * 1024 * 1024,
} as const;

/** 16 octets aléatoires en base64url, tirés par le client (ils entrent dans les AAD). */
export const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/** AUTH_sig : 32 octets en base64url. */
export const requestAuthSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const b64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9+/_=:.-]+$/);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().min(1).max(64);

export const hashSchema = z.enum(['sha256', 'sha384', 'sha512']);
/** Empreinte en base64 (32, 48 ou 64 octets). */
const digestSchema = z.string().min(43).max(88).regex(/^[A-Za-z0-9+/]+={0,2}$/);

/** Nom saisi par le signataire externe : texte brut, sans caractère de contrôle. */
export const signerNameSchema = z.string().trim().min(2).max(120)
    // eslint-disable-next-line no-control-regex
    .refine((v) => !/[\u0000-\u001f\u007f<>]/.test(v), 'Nom invalide.');

export const createRequestSchema = z.object({
    id: requestIdSchema,
    fileId: id,
    keyVersion: z.number().int().min(1).max(1_000_000),
    wrappedSecret: b64(2048),
    authHash: hex64,
    wrappedDek: z.string().max(512).regex(/^s1:[A-Za-z0-9+/=]+$/),
    sealedMeta: b64(16_384),
    expiresAt: z.coerce.date(),
    baseBlobId: id,
    baseSha256: hex64,
    baseLength: z.number().int().min(1).max(SIGNATURE_LIMITS.maxBaseBytes),
}).strict();

export const listQuerySchema = z.object({ fileId: id }).strict();

export const selfSignSchema = z.object({
    fileId: id,
    digest: digestSchema,
    algorithm: hashSchema,
}).strict();

export const publicSignSchema = z.object({
    digest: digestSchema,
    algorithm: hashSchema,
    signerName: signerNameSchema,
}).strict();

export const publicUploadSchema = z.object({
    size: z.number().int().min(1),
    partSize: z.number().int().min(1),
    encryptedFileKey: z.string().min(1).max(8192),
    iv: z.string().min(1).max(256),
}).strict();

export type CreateRequestInput = z.infer<typeof createRequestSchema>;
export type SelfSignInput = z.infer<typeof selfSignSchema>;
export type PublicSignInput = z.infer<typeof publicSignSchema>;
export type PublicUploadInput = z.infer<typeof publicUploadSchema>;

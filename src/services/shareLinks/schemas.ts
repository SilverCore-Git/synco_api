import { z } from 'zod';

/** Bornes des liens de téléchargement (DOWNLOAD_LINKS_FEATURE.md §5, §6). */
export const LINK_LIMITS = {
    maxLifetimeMs: 90 * 24 * 3600 * 1000,
    minLifetimeMs: 5 * 60 * 1000,
    maxItems: 500,
    maxRecipients: 50,
    maxDownloads: 10_000,
    maxActiveLinksPerUser: 200,
    minPbkdf2Iterations: 600_000,
    maxPbkdf2Iterations: 10_000_000,
} as const;

/** 16 octets aléatoires en base64url, tirés par le client (ils entrent dans les AAD). */
export const linkIdSchema = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
/** AUTH_lien : 32 octets en base64url. */
export const linkAuthSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

const b64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9+/_=:.-]+$/);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const itemInputSchema = z.object({
    fileId: z.string().min(1).max(64),
    wrappedDek: z.string().max(512).regex(/^l1:[A-Za-z0-9+/=]+$/),
    sealedMeta: b64(8192),
}).strict();

export const recipientInputSchema = z.object({
    userId: z.string().min(1).max(64),
    /** Secret du lien (S ‖ P) scellé en RSA-OAEP, ou en `pq1` pour un compte v5 (plus de 2 176 caractères). */
    wrappedSecret: b64(4096),
    keyFingerprint: hex64,
}).strict();

export const createLinkSchema = z.object({
    id: linkIdSchema,
    mode: z.enum(['PUBLIC', 'PASSWORD', 'USERS']),
    fileId: z.string().min(1).max(64).optional(),
    folderId: z.string().min(1).max(64).optional(),
    keyVersion: z.number().int().min(1).max(1_000_000),
    wrappedSecret: b64(2048),
    authHash: hex64.optional(),
    kdf: z.object({
        salt: z.string().regex(/^[A-Za-z0-9_-]{22,86}$/),
        iterations: z.number().int().min(LINK_LIMITS.minPbkdf2Iterations).max(LINK_LIMITS.maxPbkdf2Iterations),
    }).strict().optional(),
    expiresAt: z.coerce.date(),
    maxDownloads: z.number().int().min(1).max(LINK_LIMITS.maxDownloads).nullable().optional(),
    items: z.array(itemInputSchema).min(1).max(LINK_LIMITS.maxItems),
    recipients: z.array(recipientInputSchema).max(LINK_LIMITS.maxRecipients).optional(),
}).strict().superRefine((value, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    if (!!value.fileId === !!value.folderId) issue('Un fichier ou un dossier, exactement.');
    if (value.mode === 'USERS') {
        if (value.authHash || value.kdf) issue('Un lien réservé à des utilisateurs ne porte ni preuve ni mot de passe.');
        if (!value.recipients?.length) issue('Au moins un destinataire.');
    } else {
        if (!value.authHash) issue('Preuve d\'accès manquante.');
        if (value.recipients?.length) issue('Destinataires réservés aux liens « utilisateurs ».');
        if ((value.mode === 'PASSWORD') !== !!value.kdf) issue('Paramètres du mot de passe incohérents.');
    }
    if (value.fileId && value.items.length !== 1) issue('Un lien de fichier porte un seul élément.');
    if (new Set(value.items.map(i => i.fileId)).size !== value.items.length) issue('Élément en double.');
    if (value.recipients && new Set(value.recipients.map(r => r.userId)).size !== value.recipients.length) issue('Destinataire en double.');
});

export const updateLinkSchema = z.object({
    expiresAt: z.coerce.date().optional(),
    maxDownloads: z.number().int().min(1).max(LINK_LIMITS.maxDownloads).nullable().optional(),
    items: z.object({
        upsert: z.array(itemInputSchema).max(LINK_LIMITS.maxItems).default([]),
        remove: z.array(z.string().min(1).max(64)).max(LINK_LIMITS.maxItems).default([]),
    }).strict().optional(),
    recipients: z.object({
        add: z.array(recipientInputSchema).max(LINK_LIMITS.maxRecipients).default([]),
        remove: z.array(z.string().min(1).max(64)).max(LINK_LIMITS.maxRecipients).default([]),
    }).strict().optional(),
}).strict();

export const listLinksQuerySchema = z.object({
    fileId: z.string().min(1).max(64).optional(),
    folderId: z.string().min(1).max(64).optional(),
    scope: z.enum(['mine', 'all']).default('mine'),
}).strict();

export const candidatesQuerySchema = z.object({
    fileId: z.string().min(1).max(64).optional(),
    folderId: z.string().min(1).max(64).optional(),
}).strict().refine(q => !!q.fileId !== !!q.folderId, 'Un fichier ou un dossier, exactement.');

export const lookupRecipientSchema = z.object({
    email: z.string().trim().toLowerCase().email().max(254),
}).strict();

export type CreateLinkInput = z.infer<typeof createLinkSchema>;
export type UpdateLinkInput = z.infer<typeof updateLinkSchema>;
export type ItemInput = z.infer<typeof itemInputSchema>;
export type RecipientInput = z.infer<typeof recipientInputSchema>;

import { z } from 'zod';
import { SIGNATURE_B64_MAX } from '@/validators/index.js';

/**
 * Formats d'entrée de L03 (synco_ai_runtime/docs/plan/00 §3.2, 03, 04, 05 §6.2, 08, 09).
 * Une valeur hors contrainte est REFUSÉE, jamais échappée.
 */

/** Identifiants entrant dans une chaîne signée ou une AAD (00 §3.2). */
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const idSchema = z.string().regex(ID_PATTERN);

/** Entier de format : décimal sans signe, ≤ 2^53 − 1. */
export const formatIntSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Valeur chiffrée par la clé de conversation : `gcm1:` + b64 (03 §6.3). */
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
export function isGcm1(value: unknown): value is string {
    if (typeof value !== 'string' || !value.startsWith('gcm1:')) return false;
    const body = value.slice(5);
    // nonce (12) + tag (16) au minimum : 28 octets → 40 caractères b64
    return body.length >= 40 && body.length % 4 === 0 && B64.test(body);
}
export const gcm1Schema = z.string().max(8 * 1024 * 1024).refine(isGcm1, { message: 'gcm1 attendu' });

/**
 * Pièces jointes d'un message (15 §3.2, §3.6) : JSON `{ v, contextRefs?, dmExcerpt? }` chiffré sous `CK`
 * (AAD `sessionId:id:attachments`). Même borne que le runtime (trame de 256 Kio) : 240 Kio de `gcm1:`.
 * L'API ne le lit pas : elle ne sait ni quelle ressource ni quel MP est joint.
 */
export const MAX_ATTACHMENTS_CHARS = 240 * 1024;
export const attachmentsSchema = gcm1Schema.refine((v) => v.length <= MAX_ATTACHMENTS_CHARS, { message: 'attachments trop gros' });

// ---------------------------------------------------------------------------
// Statuts et régimes (08)
// ---------------------------------------------------------------------------

export const REGIMES = ['client', 'server', 'runtime'] as const;
export type ConversationRegime = (typeof REGIMES)[number];

export const RUNTIME_STATUSES = [
    'idle',
    'queued',
    'running',
    'awaiting_confirmation',
    'awaiting_user',
    'awaiting_key',
    'failed',
    'cancelled',
] as const;
export type RuntimeConversationStatus = (typeof RUNTIME_STATUSES)[number];

/** Statuts que le worker peut écrire (transcript, status) : `queued` est réservé à l'API. */
export const WORKER_WRITABLE_STATUSES = [
    'running',
    'idle',
    'awaiting_confirmation',
    'awaiting_user',
    'awaiting_key',
    'failed',
    'cancelled',
] as const;

/**
 * Codes de 08 §6 (`lastErrorCode`). `provider_not_configured` (00 §6 Q30, PC16, L03d) : le fournisseur
 * demandé n'est pas activé pour l'org, n'a pas de clé, ou sa passerelle est refusée — distinct de
 * `provider_error` (fournisseur configuré qui échoue).
 */
export const CONVERSATION_ERROR_CODES = [
    'provider_error',
    'provider_not_configured',
    'provider_auth',
    'budget_exceeded',
    'step_limit',
    'turn_timeout',
    'confirmation_timeout',
    'key_timeout',
    'worker_crash_loop',
    'tool_failed',
    'revoked',
    'internal',
] as const;

export const ENCRYPTION_SCHEMES = ['gateway-aes-gcm-v1', 'conv-gcm1-v1'] as const;
export type EncryptionScheme = (typeof ENCRYPTION_SCHEMES)[number];
export const CONV_SCHEME: EncryptionScheme = 'conv-gcm1-v1';

// ---------------------------------------------------------------------------
// Historique chiffré (StoredMessage[] en conv-gcm1-v1, 03 §6.3)
// ---------------------------------------------------------------------------

const toolCallSchema = z
    .object({
        id: idSchema,
        name: z.string().min(1).max(64),
        arguments: gcm1Schema,
        category: z.enum(['server', 'client']),
        mutating: z.boolean(),
        status: z.enum(['pending', 'accepted', 'rejected', 'executing', 'done', 'error']),
    })
    .strict();

const usageSchema = z
    .object({
        promptTokens: z.number().int().min(0).optional(),
        completionTokens: z.number().int().min(0).optional(),
        totalTokens: z.number().int().min(0).optional(),
        reasoningTokens: z.number().int().min(0).optional(),
    })
    .strict();

/**
 * Message chiffré : tout champ de contenu est `gcm1:` (l'API refuse d'enregistrer du clair dans
 * une conversation `conv-gcm1-v1`) ; seuls les champs de 03 §6.3 restent en clair.
 */
export const encryptedStoredMessageSchema = z
    .object({
        id: idSchema,
        role: z.enum(['user', 'assistant', 'tool']),
        content: gcm1Schema.nullable(),
        thinking: gcm1Schema.optional(),
        toolCalls: z.array(toolCallSchema).max(64).optional(),
        toolCallId: idSchema.optional(),
        toolResult: gcm1Schema.optional(),
        /** Message `user` seulement : recopié de la boîte par le worker (15 §3). */
        attachments: attachmentsSchema.optional(),
        createdAt: z.string().min(1).max(40),
        usage: usageSchema.optional(),
    })
    .strict()
    .refine((m) => m.attachments === undefined || m.role === 'user', { message: 'attachments réservé aux messages user' });

/** Outil interne du plan d'action (12 §2). */
export const PROPOSE_ACTIONS_TOOL = 'propose_actions';

/** Outils dont l'appel en attente peut porter un champ `guard` (10 §4.4). */
export const WEB_GUARD_TOOLS: readonly string[] = ['web_search', 'web_fetch'];

export const encryptedPendingToolCallSchema = z
    .object({
        id: idSchema,
        name: z.string().min(1).max(64),
        args: gcm1Schema,
        category: z.enum(['server', 'client']),
        mutating: z.boolean(),
        interactive: z.boolean(),
        /** `propose_actions` seulement (12 §3.4) : identifiant du plan, en clair ; `args` est alors le plan chiffré. */
        planId: idSchema.optional(),
        /**
         * `web_search` / `web_fetch` seulement (L00i, 10 §4.4) : motifs de la garde de fuite et de la provenance,
         * chiffrés (`gcm1:`, AAD `sessionId:<toolCallId>:web_guard`). Absent : confirmation classique.
         */
        guard: gcm1Schema.optional(),
    })
    .strict()
    .refine((c) => c.planId === undefined || c.name === PROPOSE_ACTIONS_TOOL, { message: 'planId réservé à propose_actions' })
    .refine((c) => c.guard === undefined || WEB_GUARD_TOOLS.includes(c.name), { message: 'guard réservé aux outils web' });

/** 09 §4 : historique sérialisé ≤ 8 Mio. */
export const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
export const encryptedMessagesSchema = z.array(encryptedStoredMessageSchema).max(20_000);

export function serializedSize(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

// ---------------------------------------------------------------------------
// Délégations (03 §2, §5, §7 ; 09 §1, §4)
// ---------------------------------------------------------------------------

export const DELEGABLE_KINDS = ['thread', 'space', 'conv', 'memory'] as const;
export type DelegableKind = (typeof DELEGABLE_KINDS)[number];

export const MAX_ENTRIES_PER_DELEGATION = 5_000;
export const MAX_ENTRIES_PER_REQUEST = 500;
export const DELEGATION_CLOCK_SKEW_SECS = 300;
export const DELEGATION_MIN_SECS = 3_600;

const B64U = /^[A-Za-z0-9_-]+$/;

/**
 * `srd1.` b64u(epk) `.` b64u(blob) (runtime v1) ou `srd2.` b64u(ct ML-KEM-1024) `.` b64u(blob) (runtime v2, D40) —
 * forme seulement (l'API ne peut rien vérifier, 03 §12) ; la génération doit suivre celle du runtime (D43).
 */
export const wrapSchema = z
    .string()
    .max(4_096)
    .refine((v) => {
        const parts = v.split('.');
        return parts.length === 3 && (parts[0] === 'srd1' || parts[0] === 'srd2') && B64U.test(parts[1]) && B64U.test(parts[2]);
    });

/** Génération de l'enveloppe de délégation : 1 = `srd1` (ECDH), 2 = `srd2` (ML-KEM). */
export const wrapGeneration = (wrap: string): 1 | 2 => (wrap.startsWith('srd2.') ? 2 : 1);

/** `sre1.` b64u(iv ‖ chiffré ‖ tag) : 12 + 32 + 16 octets = 60 octets → 80 caractères. */
export const entryCiphertextSchema = z
    .string()
    .max(256)
    .refine((v) => v.startsWith('sre1.') && B64U.test(v.slice(5)) && v.length - 5 >= 80);

/** Signature du mandat par l'identité du propriétaire : ECDSA P-256 ou ML-DSA-87 (E2EE v5). */
export const mandateSignatureSchema = z.string().min(64).max(SIGNATURE_B64_MAX).regex(B64);

/** Entrée telle que reçue : `kind` est une chaîne libre, contrôlée par `checkEntryKind`. */
export const rawEntrySchema = z
    .object({
        kind: z.string().min(1).max(32),
        ref: z.string().min(1).max(200),
        version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        ciphertext: entryCiphertextSchema,
    })
    .strict();
export type RawEntry = z.infer<typeof rawEntrySchema>;

export interface DelegationEntryInput {
    kind: DelegableKind;
    ref: string;
    version: number;
    ciphertext: string;
}

/**
 * Liste blanche de 03 §2 : `thread`, `space`, `conv`, `memory` (L17-mem-api, 15 §4.4). `org` et `ai` sont réservés et refusés en
 * v1, tout le reste (DM, support, compte, identité…) n'existe pas.
 */
export function checkEntryKind(entry: RawEntry): DelegationEntryInput | null {
    if (!(DELEGABLE_KINDS as readonly string[]).includes(entry.kind)) return null;
    if (!ID_PATTERN.test(entry.ref)) return null;
    const kind = entry.kind as DelegableKind;
    // Rotation des clés (14 §7) : une clé de salon a une version ≥ 1 (celle de la copie détenue) ; la `CK` reste en version 1.
    if (kind === 'conv' && entry.version !== 1) return null;
    if (kind === 'thread' && !(Number.isSafeInteger(entry.version) && entry.version >= 1)) return null;
    // Mémoire (03 §2) : `ref` = userId du délégant (contrôlé par `checkEntries`), version = `mkVersion` ≥ 1.
    if (kind === 'memory' && !(Number.isSafeInteger(entry.version) && entry.version >= 1)) return null;
    return { kind, ref: entry.ref, version: entry.version, ciphertext: entry.ciphertext };
}

/** `awaitingKey` : `<kind>:<ref>` (version minimale 1) ou `<kind>:<ref>@<minVersion>`. */
export function parseAwaitingKey(value: string): { kind: string; ref: string; minVersion: number } | null {
    const m = /^(thread|space):([^@]+)(?:@([1-9][0-9]{0,8}))?$/.exec(value);
    return m ? { kind: m[1]!, ref: m[2]!, minVersion: m[3] ? Number(m[3]) : 1 } : null;
}

/** Mandat v2 (03 §4.1, 12 §12.1) : empreinte SPKI de la clé RSA du propriétaire, 64 caractères hexadécimaux minuscules. */
export const ownerRsaSpkiHexSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const DELEGATION_MODES = ['plan', 'auto'] as const;
export type DelegationMode = (typeof DELEGATION_MODES)[number];

export const delegationDepositSchema = z
    .object({
        /**
         * `1` si absent. `mode` : obligatoire en `2` et `3`. `ownerRsaSpkiHex` : seulement en `2` ;
         * `ownerEncKeyFp` (D41) : seulement en `3` (refine ci-dessous).
         */
        mandateVersion: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
        mode: z.enum(DELEGATION_MODES).optional(),
        ownerRsaSpkiHex: ownerRsaSpkiHexSchema.optional(),
        ownerEncKeyFp: ownerRsaSpkiHexSchema.optional(),
        delegationId: idSchema,
        runtimeId: idSchema,
        scope: z.literal('org'),
        iat: formatIntSchema,
        exp: formatIntSchema,
        wrap: wrapSchema,
        mandateSignature: mandateSignatureSchema,
        entries: z.array(rawEntrySchema).max(MAX_ENTRIES_PER_DELEGATION),
    })
    .strict()
    .refine(
        (b) =>
            (b.mode !== undefined) === (b.mandateVersion === 2 || b.mandateVersion === 3)
            && (b.ownerRsaSpkiHex !== undefined) === (b.mandateVersion === 2)
            && (b.ownerEncKeyFp !== undefined) === (b.mandateVersion === 3),
        { message: 'mode avec mandateVersion 2 ou 3 ; ownerRsaSpkiHex avec 2 ; ownerEncKeyFp avec 3' },
    );

export const entriesAddSchema = z
    .object({ entries: z.array(rawEntrySchema).min(1).max(MAX_ENTRIES_PER_REQUEST) })
    .strict();

// ---------------------------------------------------------------------------
// Boîte de réception (05 §6.2)
// ---------------------------------------------------------------------------

export const inboxFrameSchema = z.discriminatedUnion('t', [
    z.object({ t: z.literal('message'), id: idSchema, content: gcm1Schema, createdAt: z.string().min(1).max(40), attachments: attachmentsSchema.optional() }).strict(),
    // `value` (L20 SR1) : décision chiffrée sous `CK`, AAD `sessionId:<toolCallId>:confirm:<nonce>`, la seule que le
    // worker applique. Optionnelle ici comme dans `ClientFrame` du runtime (un ancien client n'est pas coupé) : une
    // trame sans `value` est consommée sans effet par le worker (`stale_decision`). L'API ne la lit pas.
    z.object({ t: z.literal('confirm'), toolCallId: idSchema, decision: z.enum(['accept', 'reject']), value: gcm1Schema.optional() }).strict(),
    z.object({ t: z.literal('answer'), toolCallId: idSchema, value: gcm1Schema }).strict(),
    z.object({ t: z.literal('upload'), toolCallId: idSchema, ref: z.string().min(1).max(512) }).strict(),
    z.object({ t: z.literal('cancel'), id: idSchema }).strict(),
    // Résultat d'une phase d'appareil (12 §9) : `id` = `plan:<planId>:<phase>`. `plan_decision` n'existe PAS ici :
    // déposé par l'API seule (routes de décision et d'arrêt), refusé `400 invalid_body` sur tout dépôt externe.
    z.object({ t: z.literal('plan_result'), id: z.string().max(140), planId: idSchema, phase: z.number().int().min(1).max(100_000), value: gcm1Schema }).strict()
        .refine((f) => f.id === `plan:${f.planId}:${f.phase}`, { message: 'id = plan:<planId>:<phase>' }),
]);
export type InboxFrame = z.infer<typeof inboxFrameSchema>;
export type InboxKind = InboxFrame['t'];

/** `id` d'un élément de boîte (05 §6.2), idempotent. */
export function inboxItemId(frame: InboxFrame): string {
    switch (frame.t) {
        case 'message':
            return frame.id;
        case 'confirm':
            return `confirm:${frame.toolCallId}`;
        case 'answer':
            return `answer:${frame.toolCallId}`;
        case 'upload':
            return `upload:${frame.toolCallId}`;
        case 'cancel':
            return `cancel:${frame.id}`;
        case 'plan_result':
            return frame.id;
    }
}

/** Trame sans `v`/`t` : forme stockée dans `AiChatInboxItem.payload` (07 §5). */
export function inboxPayload(frame: InboxFrame): Record<string, unknown> {
    const { t: _t, ...rest } = frame;
    return rest;
}

export const MAX_UNCONSUMED_INBOX = 100;

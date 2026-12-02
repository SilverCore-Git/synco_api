import { z } from 'zod';
import { PLAN_MAX_ACTIONS } from './actionPlanGraph.js';
import { MAX_TD_LENGTH } from './textDeclaration.js';
import {
    encryptedMessagesSchema,
    formatIntSchema,
    gcm1Schema,
    idSchema,
    PROPOSE_ACTIONS_TOOL,
} from './conversationValidation.js';
import { workerEventsSchema } from './conversationLease.js';
import { configMetaSchema } from './actionPlanConfig.js';

/**
 * Formats d'entrée des plans d'action (synco_ai_runtime/docs/plan/12 §9, §12.1, §12.2). Strict : aucun champ
 * inconnu, aucune valeur échappée ; une valeur hors contrainte est refusée (`400 invalid_body`).
 */

/** Corps de `POST …/plans` ≤ 1 Mio (PC61) : le plan chiffré en `pendingToolCall` peut atteindre ~350 Kio en base64. */
export const PLAN_BODY_LIMIT_BYTES = 1024 * 1024;

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * ISO 8601 strict : date et heure complètes avec fuseau (`Z` ou `±hh:mm`), fraction de seconde facultative. Aucun format
 * que `Date.parse` tolère par ailleurs (« 2026 », « Nov 3 », sans fuseau, heure locale) : un plan ne dépend jamais du
 * fuseau du serveur ni d'une heuristique d'interprétation.
 */
const ISO_8601 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIso(value: string): Date | null {
    const m = ISO_8601.exec(value);
    if (!m) return null;
    const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
    if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null;
    // Jour du mois : jamais de report (30 février).
    if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** Date du plan : secondes Unix (entier) ou ISO 8601 strict (12 §3.2). */
const timeSchema = z.union([
    z.number().int().min(0).max(4_102_444_800),
    z.string().max(40).refine((v) => parseIso(v) !== null),
]);

export function parsePlanTime(value: number | string): Date | null {
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 && value <= 4_102_444_800 ? new Date(value * 1000) : null;
    }
    return parseIso(value);
}

export const planMetaSchema = z
    .object({
        planId: idSchema,
        toolCallId: idSchema,
        actionCount: z.number().int(),
        createdAt: timeSchema,
        expiresAt: timeSchema,
        actions: z
            .array(
                z
                    .object({
                        n: z.number().int(),
                        executor: z.enum(['device', 'agent']),
                        after: z.array(z.number().int()).max(PLAN_MAX_ACTIONS),
                        // 12 §4.2 bis : kind de configuration en clair, pour le refus au dépôt (`permission_required`).
                        config: configMetaSchema.optional(),
                    })
                    .strict()
                    // 12 §4.2 bis, PC149 : une action de configuration est TOUJOURS exécutée par l'appareil (relecture m10).
                    .refine((a) => !(a.config && a.executor === 'agent')),
            )
            .max(PLAN_MAX_ACTIONS),
        serverDigests: z.array(z.object({ n: z.number().int(), sha256Hex: z.string().regex(SHA256_HEX) }).strict()).max(PLAN_MAX_ACTIONS),
    })
    .strict();

/** `pendingToolCall` de `propose_actions` (12 §3.4) : `args` = plan chiffré (AAD `sessionId:planId:plan`), `planId` en clair. */
export const proposePendingToolCallSchema = z
    .object({
        id: idSchema,
        name: z.literal(PROPOSE_ACTIONS_TOOL),
        args: gcm1Schema,
        category: z.enum(['server', 'client']),
        mutating: z.boolean(),
        interactive: z.boolean(),
        planId: idSchema,
    })
    .strict();

export const createPlanSchema = z
    .object({
        leaseEpoch: formatIntSchema,
        baseRev: z.number().int().min(0),
        messages: encryptedMessagesSchema,
        title: gcm1Schema.refine((v) => v.length <= 1024).optional(),
        pendingToolCall: proposePendingToolCallSchema,
        consumedInbox: z.array(z.string().min(1).max(200)).max(200),
        events: workerEventsSchema.optional(),
        plan: planMetaSchema,
    })
    .strict();
export type CreatePlanBody = z.infer<typeof createPlanSchema>;

/** Codes d'abandon (12 §8.3, PC74) : liste fermée, partagée avec les résultats de phase (§9). */
export const ABANDON_CODES = ['rate_limited', 'refs_inconsistent', 'action_not_accepted', 'autonomy_required', 'key_unavailable'] as const;
export type AbandonCode = (typeof ABANDON_CODES)[number];
export const isAbandonCode = (v: unknown): v is AbandonCode => typeof v === 'string' && (ABANDON_CODES as readonly string[]).includes(v);

/** États qu'un abandon peut donner : jamais `done`, jamais une acceptation (PC74). */
export const ABANDON_STATES = ['failed', 'unknown_outcome'] as const;
export type AbandonState = (typeof ABANDON_STATES)[number];

const abandonSchema = z
    .object({ n: z.number().int().min(1).max(PLAN_MAX_ACTIONS), state: z.enum(ABANDON_STATES), code: z.enum(ABANDON_CODES) })
    .strict();

/**
 * Résultat de phase d'agent (12 §12.2) : `value` obligatoire sauf si les abandons rendent le plan terminal (vérifié avec
 * le plan) ; `abandoned` : `n` distincts (la plage `≤ actionCount` est vérifiée avec le plan).
 */
export const agentResultSchema = z
    .object({
        leaseEpoch: formatIntSchema,
        baseRev: z.number().int().min(0),
        phase: z.number().int().min(1).max(100_000),
        value: gcm1Schema.optional(),
        abandoned: z
            .array(abandonSchema)
            .max(PLAN_MAX_ACTIONS)
            .refine((list) => new Set(list.map((a) => a.n)).size === list.length)
            .optional(),
    })
    .strict();
export type AgentResultBody = z.infer<typeof agentResultSchema>;

/**
 * Décision (12 §12.1) : `accepted` non vide, entiers de 1 à 100 ; la plage exacte (`≤ actionCount`) est vérifiée avec le plan.
 * PC69 : `serverDigests` porte, pour chaque action `server.call` acceptée, l'empreinte recalculée par l'app depuis le plan
 * DÉCHIFFRÉ (`JCS({tool,args,argsRefs})`) ; l'API la compare à celle que le runtime a déposée à la création.
 */
export const decisionSchema = z.discriminatedUnion('decision', [
    z
        .object({
            decision: z.literal('accept'),
            accepted: z.array(z.number().int().min(1).max(PLAN_MAX_ACTIONS)).min(1).max(PLAN_MAX_ACTIONS),
            serverDigests: z.array(z.object({ n: z.number().int().min(1).max(PLAN_MAX_ACTIONS), sha256Hex: z.string().regex(SHA256_HEX) }).strict()).max(PLAN_MAX_ACTIONS),
            // PC94 (12 §10.7) : déclaration signée du texte de chaque message.send / message.edit d'exécutant agent ; forme
            // et cohérence contrôlées par `checkTextDeclarations` (textDeclaration.ts), signature jamais vérifiée par l'API.
            textDeclarations: z.array(z.object({ n: z.number().int().min(1).max(PLAN_MAX_ACTIONS), value: z.string().min(1).max(MAX_TD_LENGTH) }).strict()).max(PLAN_MAX_ACTIONS).optional(),
        })
        .strict(),
    z.object({ decision: z.literal('reject'), reason: z.literal('plan_invalid').optional() }).strict(),
]);
export type DecisionBody = z.infer<typeof decisionSchema>;

export const claimSchema = z.object({ deviceId: idSchema, phase: z.number().int().min(1).max(100_000) }).strict();
export const progressSchema = z
    .object({ deviceId: idSchema, n: z.number().int().min(1), state: z.enum(['executing', 'done', 'failed']) })
    .strict();
export const stopSchema = z.object({}).strict();

/** `plan` d'un appel d'exécution du runtime (12 §8.4). */
export const planRefSchema = z.object({ planId: idSchema, n: z.number().int().min(1).max(PLAN_MAX_ACTIONS) }).strict();
export type PlanRef = z.infer<typeof planRefSchema>;

/** `argsRefs` / `refs` : champ → valeur chaîne (taille bornée), jamais d'autre type. */
export const refsMapSchema = z.record(z.string().min(1).max(64), z.string().min(1).max(256)).refine((m) => Object.keys(m).length <= 32);

/** En-tête `X-Synco-Plan: <planId>/<n>` (12 §8.5). */
export const PLAN_HEADER = 'x-synco-plan';
const PLAN_HEADER_PATTERN = /^([A-Za-z0-9_-]{1,64})\/([1-9][0-9]{0,2})$/;
export function parsePlanHeader(value: string | undefined): PlanRef | null {
    const m = value === undefined ? null : PLAN_HEADER_PATTERN.exec(value);
    if (!m) return null;
    const n = Number(m[2]);
    return n >= 1 && n <= PLAN_MAX_ACTIONS ? { planId: m[1], n } : null;
}

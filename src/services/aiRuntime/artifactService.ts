import { z } from 'zod';
import { AbortTx, err, isUniqueViolation, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { artifactDepositLimiter } from './conversationRateLimit.js';
import type { AuthorizedConversation } from './conversationLease.js';
import { isGcm1 } from './conversationValidation.js';

/**
 * Artefacts de conversation (synco_ai_runtime/docs/plan/13 §4 et §5, L03j) : fichiers texte remis par l'agent.
 * `meta` et `value` sont des valeurs `gcm1:` sous la clé de conversation : l'API les stocke telles quelles, ne les
 * déchiffre ni ne les journalise jamais. Elle ne connaît que l'identifiant, la conversation, la longueur du chiffré
 * et la date.
 */

/** 5 + 4·⌈(12 + 1 024 + 16) / 3⌉ */
export const ARTIFACT_META_MAX_CHARS = 1409;
/** 5 + 4·⌈(12 + 262 144 + 16) / 3⌉ */
export const ARTIFACT_VALUE_MAX_CHARS = 349_569;
/** Artefacts par conversation, orphelins compris (PC82). */
export const ARTIFACT_QUOTA = 20;

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Forme seulement : les longueurs et l'alphabet de `value` sont jugés après (413 et non 400 si trop long). */
export const artifactDepositSchema = z
    .object({
        leaseEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        id: z.string().regex(UUID_V4),
        meta: z.string().startsWith('gcm1:').max(ARTIFACT_META_MAX_CHARS).refine(isGcm1),
        value: z.string().startsWith('gcm1:'),
    })
    .strict();
export type ArtifactDepositBody = z.infer<typeof artifactDepositSchema>;

/** Époque de bail d'un corps dont la forme est refusée : le bail se juge avant la forme (13 §5.1). */
function epochOf(raw: unknown): number | null {
    if (typeof raw !== 'object' || raw === null || !('leaseEpoch' in raw)) return null;
    const v = raw.leaseEpoch;
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export interface ArtifactListItem {
    id: string;
    meta: string;
    size: number;
    createdAt: Date;
}

/**
 * `POST /conversations/:sessionId/artifacts` (canal S+A). Ordre (13 §5.1) : bail courant, régime `runtime` et
 * `conv-gcm1-v1`, forme du corps, existence (rejeu ou `artifact_exists`), quota et création dans une transaction.
 */
export async function depositArtifact(
    ctx: ServiceCtx,
    runtimeId: string,
    conv: AuthorizedConversation,
    rawBody: unknown,
): Promise<Result<{ id: string; created: boolean }>> {
    const sessionId = conv.session.id;
    const state = await ctx.db.aiChatSession.findUnique({
        where: { id: sessionId },
        select: { regime: true, runtimeId: true, encryptionScheme: true, leaseHolder: true, leaseEpoch: true, leaseExpiresAt: true },
    });
    if (!state) return err('not_found');
    const body = artifactDepositSchema.safeParse(rawBody);
    const epoch = body.success ? body.data.leaseEpoch : epochOf(rawBody);
    if (state.regime !== 'runtime' || state.runtimeId !== runtimeId || state.encryptionScheme !== 'conv-gcm1-v1') return err('not_runtime');
    if (epoch === null) return err('invalid_body');
    const leaseOk = state.leaseHolder === runtimeId && state.leaseExpiresAt !== null && state.leaseExpiresAt.getTime() > ctx.now.getTime()
        && state.leaseEpoch === epoch;
    if (!leaseOk) return err('lease_conflict');
    if (!body.success) return err('invalid_body');
    const { id, meta, value } = body.data;
    if (value.length > ARTIFACT_VALUE_MAX_CHARS) return err('artifact_too_large');
    if (!isGcm1(value)) return err('invalid_body');
    if (!artifactDepositLimiter.take(sessionId, ctx.now.getTime())) return err('rt_rate_limited');

    const existing = await ctx.db.aiChatArtifact.findFirst({ where: { sessionId, artifactId: id }, select: { meta: true, value: true } });
    if (existing) return existing.meta === meta && existing.value === value ? ok({ id, created: false }) : err('artifact_exists');

    try {
        await ctx.db.$transaction(async (tx) => {
            const slot = await tx.aiChatSession.updateMany({
                where: {
                    id: sessionId, regime: 'runtime', runtimeId, leaseHolder: runtimeId, leaseEpoch: body.data.leaseEpoch,
                    leaseExpiresAt: { gt: ctx.now }, artifactCount: { lt: ARTIFACT_QUOTA },
                },
                data: { artifactCount: { increment: 1 } },
            });
            if (slot.count !== 1) throw new AbortTx('artifact_quota');
            await tx.aiChatArtifact.create({ data: { sessionId, artifactId: id, meta, value, size: value.length } });
        });
        return ok({ id, created: true });
    } catch (e) {
        if (e instanceof AbortTx) {
            // Quota atteint, ou bail perdu entre le contrôle et la transaction.
            const now = await ctx.db.aiChatSession.findUnique({
                where: { id: sessionId }, select: { leaseHolder: true, leaseEpoch: true, leaseExpiresAt: true },
            });
            const still = !!now && now.leaseHolder === runtimeId && now.leaseEpoch === body.data.leaseEpoch
                && !!now.leaseExpiresAt && now.leaseExpiresAt.getTime() > ctx.now.getTime();
            return err(still ? 'artifact_quota' : 'lease_conflict');
        }
        if (isUniqueViolation(e)) {
            // Dépôt concurrent du même identifiant : la transaction est annulée (compteur compris), on rejuge.
            const row = await ctx.db.aiChatArtifact.findFirst({ where: { sessionId, artifactId: id }, select: { meta: true, value: true } });
            if (row) return row.meta === meta && row.value === value ? ok({ id, created: false }) : err('artifact_exists');
        }
        throw e;
    }
}

export interface ArtifactUserScope {
    userId: string;
    orgId: string;
    sessionId: string;
}

/** Conversation du propriétaire dans l'org, quel que soit le régime ; sinon `not_found` (13 §5.2). */
async function ownedSession(ctx: ServiceCtx, scope: ArtifactUserScope): Promise<boolean> {
    return !!(await ctx.db.aiChatSession.findFirst({
        where: { id: scope.sessionId, userId: scope.userId, orgId: scope.orgId },
        select: { id: true },
    }));
}

export async function listArtifacts(ctx: ServiceCtx, scope: ArtifactUserScope): Promise<Result<{ items: ArtifactListItem[] }>> {
    if (!(await ownedSession(ctx, scope))) return err('not_found');
    const rows = await ctx.db.aiChatArtifact.findMany({
        where: { sessionId: scope.sessionId },
        select: { artifactId: true, meta: true, size: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: ARTIFACT_QUOTA,
    });
    return ok({ items: rows.map((r) => ({ id: r.artifactId, meta: r.meta, size: r.size, createdAt: r.createdAt })) });
}

export async function readArtifact(
    ctx: ServiceCtx,
    scope: ArtifactUserScope,
    artifactId: string,
): Promise<Result<{ id: string; meta: string; value: string }>> {
    if (!(await ownedSession(ctx, scope))) return err('not_found');
    const row = await ctx.db.aiChatArtifact.findFirst({
        where: { sessionId: scope.sessionId, artifactId },
        select: { artifactId: true, meta: true, value: true },
    });
    if (!row) return err('not_found');
    return ok({ id: row.artifactId, meta: row.meta, value: row.value });
}

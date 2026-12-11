import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { RuntimeRequestContext, SessionAuthorizationContext } from './runtimeAuthContract.js';
import {
    CONVERSATION_ERROR_CODES,
    ID_PATTERN,
    MAX_TRANSCRIPT_BYTES,
    WORKER_WRITABLE_STATUSES,
    encryptedMessagesSchema,
    encryptedPendingToolCallSchema,
    gcm1Schema,
    idSchema,
    parseAwaitingKey,
    serializedSize,
} from './conversationValidation.js';
import { AbortTx, err, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { findActiveAuthorization, recordStatusChange } from './conversationLifecycle.js';
import { inboxTransition, wakeReason } from './conversationState.js';
import type { InboxKind } from './conversationValidation.js';
import { hasRunningPlan, rejectProposedPlanOnMessage } from './actionPlanState.js';

const INBOX_KINDS = ['message', 'confirm', 'answer', 'upload', 'cancel'] as const;

/**
 * Conversation vue du runtime (04 §4.2) : contrôle métier de l'autorisation, bail exclusif par
 * `updateMany` conditionné et jeton de clôture `leaseEpoch` (07 §4), écriture conditionnée de
 * l'historique (révision `rev`), statut, boîte de réception, conversations en attente. Aucun SQL
 * brut.
 */

/** Bail : 60 s, renouvelé toutes les 20 s par le worker (09 §2). */
export const LEASE_MS = 60_000;

export interface AuthorizedConversation {
    session: {
        id: string;
        userId: string;
        orgId: string;
        status: string;
        rev: number;
        leaseEpoch: number;
        runtimeId: string | null;
    };
    authId: string;
    delegationId: string;
}

/**
 * Contrôle métier de toute route S+A, en plus du second verrou de L02 (04 §3.2) et APRÈS lui :
 * il relit l'autorisation, la délégation et la conversation en base au lieu de faire confiance au
 * contexte. Une autorisation révoquée ou expirée, une délégation qui n'est plus active, une
 * conversation d'un autre utilisateur, d'une autre org, d'un autre runtime ou hors régime
 * runtime : refus AVANT toute lecture de contenu.
 */
export async function loadAuthorizedConversation(
    ctx: ServiceCtx,
    runtime: Pick<RuntimeRequestContext, 'runtimeId' | 'orgId'>,
    auth: SessionAuthorizationContext,
    sessionIdParam?: string,
): Promise<Result<AuthorizedConversation>> {
    if (sessionIdParam !== undefined && sessionIdParam !== auth.sessionId) return err('out_of_scope');
    if (auth.runtimeId !== runtime.runtimeId || auth.orgId !== runtime.orgId) return err('auth_invalid');

    const record = await ctx.db.aiSessionAuthorization.findUnique({
        where: { id: auth.authId },
        select: {
            id: true, sessionId: true, activeSessionId: true, userId: true, orgId: true, runtimeId: true,
            delegationId: true, expiresAt: true, revokedAt: true,
        },
    });
    if (!record || record.runtimeId !== runtime.runtimeId || record.orgId !== runtime.orgId) return err('auth_invalid');
    if (record.userId !== auth.userId || record.sessionId !== auth.sessionId) return err('auth_invalid');
    if (record.revokedAt || record.activeSessionId !== record.sessionId) return err('auth_revoked');
    if (record.expiresAt.getTime() <= ctx.now.getTime()) return err('auth_expired');

    const delegation = await ctx.db.aiRuntimeDelegation.findUnique({
        where: { id: record.delegationId },
        select: { status: true, expiresAt: true, userId: true, runtimeId: true, orgId: true },
    });
    if (!delegation || delegation.userId !== record.userId || delegation.runtimeId !== record.runtimeId || delegation.orgId !== record.orgId) {
        return err('auth_invalid');
    }
    if (delegation.status === 'expired') return err('delegation_expired');
    if (delegation.status !== 'active') return err('delegation_revoked');
    if (delegation.expiresAt.getTime() <= ctx.now.getTime()) return err('delegation_expired');

    const perm = await ctx.deps.getPermission(record.userId, { orgId: record.orgId });
    if (!perm) return err('auth_invalid');
    // Utilisateur banni de la plateforme (Q17 = C, L03c) : relu en base, sans cache. Le runtime
    // n'agit plus pour lui, même si sa délégation n'a pas encore été révoquée (course, échec de
    // la révocation au bannissement : la maintenance termine). Compte absent : refusé aussi.
    const user = await ctx.db.user.findUnique({ where: { id: record.userId }, select: { bannedAt: true } });
    if (!user || user.bannedAt) return err('auth_invalid');

    const session = await ctx.db.aiChatSession.findFirst({
        where: {
            id: record.sessionId,
            userId: record.userId,
            orgId: record.orgId,
            regime: 'runtime',
            runtimeId: runtime.runtimeId,
        },
        select: { id: true, userId: true, orgId: true, status: true, rev: true, leaseEpoch: true, runtimeId: true },
    });
    if (!session) return err('out_of_scope');
    return ok({ session, authId: record.id, delegationId: record.delegationId });
}

// ---------------------------------------------------------------------------
// Lecture
// ---------------------------------------------------------------------------

export async function readConversation(ctx: ServiceCtx, sessionId: string) {
    const s = await ctx.db.aiChatSession.findUniqueOrThrow({
        where: { id: sessionId },
        select: {
            id: true, title: true, messages: true, rev: true, status: true, pendingToolCall: true,
            encryptionScheme: true, leaseEpoch: true, lastErrorCode: true, awaitingKey: true,
        },
    });
    let messages: unknown[] = [];
    try {
        const parsed: unknown = JSON.parse(s.messages);
        if (Array.isArray(parsed)) messages = parsed;
    } catch {
        /* historique illisible : vide */
    }
    return { ...s, messages };
}

// ---------------------------------------------------------------------------
// Bail (07 §4.1, §4.2)
// ---------------------------------------------------------------------------

export async function takeOrRenewLease(
    ctx: ServiceCtx,
    runtimeId: string,
    sessionId: string,
    leaseEpoch: number | undefined,
): Promise<Result<{ leaseEpoch: number; expiresAt: string }>> {
    const expiresAt = new Date(ctx.now.getTime() + LEASE_MS);
    if (leaseEpoch !== undefined) {
        const renewed = await ctx.db.aiChatSession.updateMany({
            where: { id: sessionId, regime: 'runtime', runtimeId, leaseHolder: runtimeId, leaseEpoch, leaseExpiresAt: { gt: ctx.now } },
            data: { leaseExpiresAt: expiresAt },
        });
        if (renewed.count !== 1) return err('lease_conflict');
        return ok({ leaseEpoch, expiresAt: expiresAt.toISOString() });
    }
    const taken = await ctx.db.aiChatSession.updateMany({
        where: {
            id: sessionId,
            regime: 'runtime',
            runtimeId,
            OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: ctx.now } }],
        },
        data: { leaseHolder: runtimeId, leaseExpiresAt: expiresAt, leaseEpoch: { increment: 1 } },
    });
    if (taken.count !== 1) return err('lease_conflict');
    const after = await ctx.db.aiChatSession.findUniqueOrThrow({ where: { id: sessionId }, select: { leaseEpoch: true } });
    await ctx.db.aiChatSessionEvent.create({
        data: { sessionId, type: 'lease_taken', actor: 'runtime', code: String(after.leaseEpoch) },
    });
    return ok({ leaseEpoch: after.leaseEpoch, expiresAt: expiresAt.toISOString() });
}

export async function releaseLease(ctx: ServiceCtx, runtimeId: string, sessionId: string, leaseEpoch: number): Promise<Result<null>> {
    const released = await ctx.db.aiChatSession.updateMany({
        where: { id: sessionId, leaseHolder: runtimeId, leaseEpoch },
        data: { leaseHolder: null, leaseExpiresAt: null },
    });
    return released.count === 1 ? ok(null) : err('lease_conflict');
}

// ---------------------------------------------------------------------------
// Historique et statut (07 §4.3)
// ---------------------------------------------------------------------------

const awaitingKeySchema = z.string().refine((v) => {
    // `<kind>:<ref>` ou `<kind>:<ref>@<minVersion>` (docs/plan/14 §7).
    const m = /^(thread|space):([^@]+)(?:@[1-9][0-9]{0,8})?$/.exec(v);
    return !!m && ID_PATTERN.test(m[2]);
});
const errorCodeSchema = z.enum(CONVERSATION_ERROR_CODES);
const workerStatusSchema = z.enum(WORKER_WRITABLE_STATUSES);

/**
 * Évènements du journal que le worker peut écrire (07 §5, 08 §5 ; 00 §6 Q15 = A, L03c), SANS
 * contenu : `tool_unknown_outcome` (outil mutant interrompu, jamais relancé) et `lease_lost` (bail
 * perdu constaté par le worker). `code` : code machine borné (nom d'outil, epoch…), jamais un
 * argument ni un résultat. Écrits en `AiChatSessionEvent` (acteur `runtime`) seulement si
 * l'écriture qui les porte réussit (bail courant).
 */
export const WORKER_EVENT_TYPES = ['tool_unknown_outcome', 'lease_lost'] as const;
export const MAX_WORKER_EVENTS = 20;
export const workerEventsSchema = z
    .array(
        z.object({ type: z.enum(WORKER_EVENT_TYPES), code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional() }).strict(),
    )
    .max(MAX_WORKER_EVENTS);
export type WorkerEvent = z.infer<typeof workerEventsSchema>[number];

export const workerEventRows = (sessionId: string, events: readonly WorkerEvent[] | undefined) =>
    (events ?? []).map((e) => ({ sessionId, type: e.type, actor: 'runtime', code: e.code ?? null }));

export const transcriptSchema = z
    .object({
        leaseEpoch: z.number().int().min(0),
        baseRev: z.number().int().min(0),
        messages: encryptedMessagesSchema,
        title: gcm1Schema.refine((v) => v.length <= 1024).optional(),
        status: workerStatusSchema,
        pendingToolCall: encryptedPendingToolCallSchema.nullable(),
        consumedInbox: z.array(z.string().min(1).max(200)).max(200),
        /** Extension L03 : code de 08 §6 (comme `error` de POST …/status). */
        error: errorCodeSchema.optional(),
        /** Extension L03 : `"<kind>:<ref>"`, obligatoire avec `awaiting_key` (08 §2). */
        awaitingKey: awaitingKeySchema.optional(),
        /** Q15 = A (L03c) : évènements du journal sans contenu. */
        events: workerEventsSchema.optional(),
    })
    .strict();
export type TranscriptBody = z.infer<typeof transcriptSchema>;

export const statusSchema = z
    .object({
        leaseEpoch: z.number().int().min(0),
        status: workerStatusSchema,
        error: errorCodeSchema.optional(),
        awaitingKey: awaitingKeySchema.optional(),
        events: workerEventsSchema.optional(),
    })
    .strict();
export type StatusBody = z.infer<typeof statusSchema>;

function checkAwaitingKey(status: string, awaitingKey: string | undefined): boolean {
    return status === 'awaiting_key' ? awaitingKey !== undefined : awaitingKey === undefined;
}

/** Après une écriture du worker : distingue bail perdu et révision périmée. */
export async function classifyConflict(ctx: ServiceCtx, runtimeId: string, sessionId: string, leaseEpoch: number) {
    const s = await ctx.db.aiChatSession.findUnique({
        where: { id: sessionId },
        select: { leaseHolder: true, leaseEpoch: true, leaseExpiresAt: true, regime: true },
    });
    const leaseOk = !!s && s.regime === 'runtime' && s.leaseHolder === runtimeId && s.leaseEpoch === leaseEpoch
        && !!s.leaseExpiresAt && s.leaseExpiresAt.getTime() > ctx.now.getTime();
    return leaseOk ? 'rev_conflict' as const : 'lease_conflict' as const;
}

interface StatusEffect {
    session: AuthorizedConversation['session'];
    from: string;
    to: string;
    code: string | null;
}

/**
 * Effets d'un changement de statut écrit par le worker : journal + socket ; puis, pour les
 * éléments restés non consommés dans la boîte (déposés pendant `running`, quand l'API n'a pas
 * pu faire de transition), l'API applique la transition « au dépôt » de 08 §2 à partir du
 * NOUVEL état (`inboxTransition`) : message après `idle`, `confirm` après
 * `awaiting_confirmation`, `answer`/`upload` après `awaiting_user`, `cancel` après une attente.
 * Le premier élément (ordre de dépôt) qui produit une transition l'emporte ; réveil si `queued`.
 */
export async function afterWorkerWrite(ctx: ServiceCtx, runtimeId: string, effect: StatusEffect): Promise<void> {
    if (effect.from !== effect.to) {
        await recordStatusChange(ctx, {
            sessionId: effect.session.id, userId: effect.session.userId, orgId: effect.session.orgId,
            from: effect.from, to: effect.to, actor: 'runtime', code: effect.code, regime: 'runtime',
        });
    }
    const pending = await ctx.db.aiChatInboxItem.findMany({
        where: { sessionId: effect.session.id, consumedAt: null },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { kind: true },
    });
    let target: string | null = null;
    let kind: InboxKind | null = null;
    // PC55 : un message arrivé pendant un plan accepté ne change pas l'état (traité après la clôture du plan).
    const planRunning = pending.some((i) => i.kind === 'message') && (await hasRunningPlan(ctx.db, effect.session.id));
    for (const item of pending) {
        if (!(INBOX_KINDS as readonly string[]).includes(item.kind)) continue;
        if (item.kind === 'message' && planRunning) continue;
        target = inboxTransition(effect.to, item.kind as InboxKind);
        if (target) {
            kind = item.kind as InboxKind;
            break;
        }
    }
    if (!target || !kind) return;
    const moved = await ctx.db.aiChatSession.updateMany({
        where: { id: effect.session.id, regime: 'runtime', status: effect.to },
        data: { status: target, statusChangedAt: ctx.now, awaitingKey: null, ...(target === 'queued' ? { lastErrorCode: null } : {}) },
    });
    if (moved.count !== 1) return;
    if (kind === 'message' && effect.to === 'awaiting_confirmation') await rejectProposedPlanOnMessage(ctx.db, effect.session.id);
    await recordStatusChange(ctx, {
        sessionId: effect.session.id, userId: effect.session.userId, orgId: effect.session.orgId,
        from: effect.to, to: target, actor: 'api', code: null, regime: 'runtime',
    });
    if (target !== 'queued') return;
    const auth = await findActiveAuthorization(ctx, effect.session.id);
    if (auth) {
        await ctx.deps.notifyRuntime(runtimeId, { type: 'conversation.wake', sessionId: effect.session.id, authId: auth.id, reason: wakeReason(kind) });
    }
}

export async function writeTranscript(
    ctx: ServiceCtx,
    runtimeId: string,
    conv: AuthorizedConversation,
    body: TranscriptBody,
): Promise<Result<{ rev: number }>> {
    if (serializedSize(body.messages) > MAX_TRANSCRIPT_BYTES) return err('invalid_body');
    if (!checkAwaitingKey(body.status, body.awaitingKey)) return err('invalid_body');
    const sessionId = conv.session.id;
    const before = conv.session.status;
    try {
        const rev = await ctx.db.$transaction(async (tx) => {
            const w = await tx.aiChatSession.updateMany({
                where: {
                    id: sessionId,
                    regime: 'runtime',
                    runtimeId,
                    leaseHolder: runtimeId,
                    leaseEpoch: body.leaseEpoch,
                    leaseExpiresAt: { gt: ctx.now },
                    rev: body.baseRev,
                },
                data: {
                    messages: JSON.stringify(body.messages),
                    rev: { increment: 1 },
                    status: body.status,
                    pendingToolCall: body.pendingToolCall === null ? Prisma.DbNull : body.pendingToolCall,
                    lastErrorCode: body.error ?? null,
                    awaitingKey: body.awaitingKey ?? null,
                    ...(body.title !== undefined ? { title: body.title } : {}),
                    ...(body.status !== before ? { statusChangedAt: ctx.now } : {}),
                },
            });
            if (w.count !== 1) throw new AbortTx('lease_conflict');
            if (body.consumedInbox.length) {
                await tx.aiChatInboxItem.updateMany({
                    where: { sessionId, id: { in: body.consumedInbox }, consumedAt: null },
                    data: { consumedAt: ctx.now },
                });
            }
            const events = workerEventRows(sessionId, body.events);
            if (events.length) await tx.aiChatSessionEvent.createMany({ data: events });
            return body.baseRev + 1;
        });
        await afterWorkerWrite(ctx, runtimeId, { session: conv.session, from: before, to: body.status, code: body.error ?? null });
        return ok({ rev });
    } catch (e) {
        if (e instanceof AbortTx) return err(await classifyConflict(ctx, runtimeId, sessionId, body.leaseEpoch));
        throw e;
    }
}

export async function writeStatus(
    ctx: ServiceCtx,
    runtimeId: string,
    conv: AuthorizedConversation,
    body: StatusBody,
): Promise<Result<{ status: string }>> {
    if (!checkAwaitingKey(body.status, body.awaitingKey)) return err('invalid_body');
    const sessionId = conv.session.id;
    const before = conv.session.status;
    // Statut et évènements du worker dans la MÊME transaction (comme writeTranscript) : un échec de
    // l'insertion annule le statut, la reprise ne double ni n'orpheline rien.
    try {
        await ctx.db.$transaction(async (tx) => {
            const w = await tx.aiChatSession.updateMany({
                where: { id: sessionId, regime: 'runtime', runtimeId, leaseHolder: runtimeId, leaseEpoch: body.leaseEpoch, leaseExpiresAt: { gt: ctx.now } },
                data: {
                    status: body.status,
                    lastErrorCode: body.error ?? null,
                    awaitingKey: body.awaitingKey ?? null,
                    ...(body.status !== before ? { statusChangedAt: ctx.now } : {}),
                },
            });
            if (w.count !== 1) throw new AbortTx('lease_conflict');
            const events = workerEventRows(sessionId, body.events);
            if (events.length) await tx.aiChatSessionEvent.createMany({ data: events });
        });
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        throw e;
    }
    await afterWorkerWrite(ctx, runtimeId, { session: conv.session, from: before, to: body.status, code: body.error ?? null });
    return ok({ status: body.status });
}

// ---------------------------------------------------------------------------
// Boîte de réception (lecture) et conversations en attente
// ---------------------------------------------------------------------------

export async function listInbox(ctx: ServiceCtx, sessionId: string, after: string | undefined) {
    let cursorWhere = {};
    if (after) {
        const c = await ctx.db.aiChatInboxItem.findFirst({ where: { sessionId, id: after }, select: { createdAt: true } });
        if (c) cursorWhere = { OR: [{ createdAt: { gt: c.createdAt } }, { createdAt: c.createdAt, id: { gt: after } }] };
    }
    const items = await ctx.db.aiChatInboxItem.findMany({
        where: { sessionId, consumedAt: null, ...cursorWhere },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 100,
        select: { id: true, kind: true, payload: true, source: true, createdAt: true },
    });
    return items.map((i) => {
        let payload: unknown = null;
        try {
            payload = JSON.parse(i.payload);
        } catch {
            /* élément illisible : rendu sans contenu */
        }
        return { id: i.id, kind: i.kind, source: i.source, createdAt: i.createdAt.toISOString(), payload };
    });
}

export interface PendingConversation {
    sessionId: string;
    userId: string;
    authId: string;
    status: string;
}

/**
 * 04 §4.1 `GET /conversations?state=pending` : `queued`, `running` à bail expiré, `awaiting_key`
 * dont la clé est désormais déléguée — plus (filet L03) `idle` avec des messages non consommés.
 * Seulement les conversations qui ont une autorisation active et non expirée.
 */
export async function listPendingConversations(ctx: ServiceCtx, runtimeId: string, orgId: string): Promise<PendingConversation[]> {
    const sessions = await ctx.db.aiChatSession.findMany({
        where: { runtimeId, orgId, regime: 'runtime', status: { in: ['queued', 'running', 'awaiting_key', 'idle'] } },
        select: { id: true, userId: true, status: true, leaseExpiresAt: true, awaitingKey: true },
    });
    if (!sessions.length) return [];
    const auths = await ctx.db.aiSessionAuthorization.findMany({
        where: { activeSessionId: { in: sessions.map((s) => s.id) }, revokedAt: null, expiresAt: { gt: ctx.now }, runtimeId, orgId },
        select: { id: true, sessionId: true, delegationId: true },
    });
    const bySession = new Map(auths.map((a) => [a.sessionId, a]));
    const idleIds = sessions.filter((s) => s.status === 'idle').map((s) => s.id);
    const withMessages = idleIds.length
        ? new Set(
              (await ctx.db.aiChatInboxItem.findMany({
                  where: { sessionId: { in: idleIds }, consumedAt: null, kind: 'message' },
                  select: { sessionId: true },
              })).map((i) => i.sessionId),
          )
        : new Set<string>();

    const out: PendingConversation[] = [];
    for (const s of sessions) {
        const auth = bySession.get(s.id);
        if (!auth) continue;
        let wanted = false;
        if (s.status === 'queued') wanted = true;
        else if (s.status === 'running') wanted = !s.leaseExpiresAt || s.leaseExpiresAt.getTime() < ctx.now.getTime();
        else if (s.status === 'idle') wanted = withMessages.has(s.id);
        else if (s.status === 'awaiting_key' && s.awaitingKey) {
            const wantedKey = parseAwaitingKey(s.awaitingKey);
            const delegation = await ctx.db.aiRuntimeDelegation.findFirst({
                where: { id: auth.delegationId, runtimeId, orgId, status: 'active', expiresAt: { gt: ctx.now } },
                select: { id: true },
            });
            const entry = delegation && wantedKey && await ctx.db.aiRuntimeDelegationEntry.findFirst({
                where: { delegationId: auth.delegationId, kind: wantedKey.kind, ref: wantedKey.ref, version: { gte: wantedKey.minVersion } },
                select: { id: true },
            });
            wanted = !!entry;
        }
        if (wanted) out.push({ sessionId: s.id, userId: s.userId, authId: auth.id, status: s.status });
    }
    return out;
}

export const leaseBodySchema = z.object({ leaseEpoch: z.number().int().min(0).optional() }).strict();
export const releaseBodySchema = z.object({ leaseEpoch: z.number().int().min(0) }).strict();
export const pushBodySchema = z
    .object({ type: z.enum(['AI_TURN_DONE', 'AI_AWAITING_CONFIRMATION', 'AI_AWAITING_KEY', 'AI_AWAITING_USER', 'AI_FAILED']) })
    .strict();
export const cursorSchema = z.string().min(1).max(200).optional();
export { idSchema };

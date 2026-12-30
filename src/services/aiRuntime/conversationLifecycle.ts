import { errorTag } from './conversationResult.js';
import { Prisma } from '@prisma/client';
import {
    CONV_SCHEME,
    MAX_TRANSCRIPT_BYTES,
    MAX_UNCONSUMED_INBOX,
    entryCiphertextSchema,
    encryptedMessagesSchema,
    gcm1Schema,
    idSchema,
    inboxItemId,
    inboxPayload,
    serializedSize,
    type InboxFrame,
} from './conversationValidation.js';
import { checkSwitchToRuntime, inboxTransition, pushForStatus, wakeReason } from './conversationState.js';
import { AbortTx, err, isUniqueViolation, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { z } from 'zod';
import { SIGNATURE_B64_MAX } from '@/validators/index.js';
import { isRuntimeModeAllowed } from './featurePolicy.js';
import { hasRunningPlan, rejectProposedPlanOnMessage, stopLivePlans, stopRunningPlan } from './actionPlanState.js';

/**
 * Cycle de vie d'une conversation côté API : bascule local ↔ runtime (03 §6.4, 04 §5, 08 §3),
 * sortie du régime runtime (révocations), boîte de réception (05 §6.2) et transitions écrites
 * par l'API (08 §2). Bail et historique : conversationLease.ts.
 */

export type ExitReason =
    | 'switched_to_local'
    | 'delegation_revoked'
    | 'delegation_expired'
    | 'runtime_unpaired'
    | 'member_left'
    | 'session_deleted';

interface StatusChange {
    sessionId: string;
    userId: string;
    orgId: string;
    from: string | null;
    to: string;
    actor: 'user' | 'runtime' | 'api';
    code: string | null;
    regime: string | null;
}

/** Journal + évènement socket d'une transition (08 §2, règles communes). Sans contenu. */
export async function recordStatusChange(ctx: ServiceCtx, change: StatusChange): Promise<void> {
    await ctx.db.aiChatSessionEvent.create({
        data: {
            sessionId: change.sessionId,
            type: 'status',
            actor: change.actor,
            fromState: change.from,
            toState: change.to,
            code: change.code,
        },
    });
    await ctx.deps.emitSessionStatus(change.userId, {
        orgId: change.orgId,
        sessionId: change.sessionId,
        status: change.to,
        lastErrorCode: change.code,
        regime: change.regime,
    });
}

/** Autorisation active d'une conversation (une seule, `activeSessionId` unique). */
export async function findActiveAuthorization(ctx: ServiceCtx, sessionId: string) {
    return ctx.db.aiSessionAuthorization.findFirst({
        where: { activeSessionId: sessionId, revokedAt: null },
        select: { id: true, runtimeId: true, delegationId: true, userId: true, expiresAt: true },
    });
}

// ---------------------------------------------------------------------------
// Sortie du régime runtime (08 §3)
// ---------------------------------------------------------------------------

/**
 * Repasse la conversation en régime `client` / `idle`, clôt le bail (leaseEpoch + 1 : un worker
 * encore vivant ne peut plus rien écrire, 07 §4.3), révoque l'autorisation, supprime l'entrée
 * `conv` des délégations et notifie le runtime. `false` si elle n'était plus en régime runtime.
 */
export async function exitRuntimeRegime(
    ctx: ServiceCtx,
    sessionId: string,
    reason: ExitReason,
    actor: 'user' | 'runtime' | 'api',
): Promise<boolean> {
    const session = await ctx.db.aiChatSession.findUnique({
        where: { id: sessionId },
        select: { id: true, userId: true, orgId: true, regime: true, runtimeId: true, status: true },
    });
    if (!session || session.regime !== 'runtime') return false;
    const lastErrorCode = reason === 'switched_to_local' || reason === 'session_deleted' ? null : 'revoked';

    const removed = await ctx.db.$transaction(async (tx) => {
        const moved = await tx.aiChatSession.updateMany({
            where: { id: sessionId, regime: 'runtime' },
            data: {
                regime: 'client',
                status: 'idle',
                runtimeId: null,
                leaseHolder: null,
                leaseExpiresAt: null,
                leaseEpoch: { increment: 1 },
                awaitingKey: null,
                pendingToolCall: Prisma.DbNull,
                lastErrorCode,
                statusChangedAt: ctx.now,
            },
        });
        if (moved.count !== 1) throw new AbortTx('not_runtime');
        await tx.aiSessionAuthorization.updateMany({
            where: { sessionId, activeSessionId: sessionId },
            data: { activeSessionId: null, revokedAt: ctx.now, revokedReason: reason },
        });
        // Les plans de l'ancien régime ne survivent pas : tout plan non terminal passe `stopped`.
        await stopLivePlans(tx, sessionId);
        const convEntries = await tx.aiRuntimeDelegationEntry.findMany({
            where: { kind: 'conv', ref: sessionId },
            select: { delegationId: true, version: true },
        });
        await tx.aiRuntimeDelegationEntry.deleteMany({ where: { kind: 'conv', ref: sessionId } });
        await tx.aiChatSessionEvent.create({
            data: { sessionId, type: 'switch_to_local', actor, fromState: session.status, toState: 'idle', code: reason },
        });
        return convEntries;
    }).catch((e: unknown) => {
        if (e instanceof AbortTx) return null;
        throw e;
    });
    if (removed === null) return false;

    if (session.runtimeId) {
        await ctx.deps.notifyRuntime(session.runtimeId, { type: 'conversation.revoked', sessionId, reason });
        for (const e of removed) {
            await ctx.deps.notifyRuntime(session.runtimeId, {
                type: 'delegation.entries_removed',
                delegationId: e.delegationId,
                entries: [{ kind: 'conv', ref: sessionId, version: e.version }],
            });
        }
    }
    await ctx.deps.emitSessionStatus(session.userId, {
        orgId: session.orgId,
        sessionId,
        status: 'idle',
        lastErrorCode,
        regime: 'client',
    });
    return true;
}

// ---------------------------------------------------------------------------
// Bascule local → runtime (03 §6.4, 04 §5)
// ---------------------------------------------------------------------------

export const switchToRuntimeSchema = z
    .object({
        runtimeId: idSchema,
        delegationId: idSchema,
        baseRev: z.number().int().min(0),
        messages: encryptedMessagesSchema,
        title: gcm1Schema.refine((v) => v.length <= 1024),
        convKey: z
            .object({
                encryptedKey: z.string().min(1).max(4096),
                commitment: z.string().min(1).max(512).optional(),
                signature: z.string().min(1).max(SIGNATURE_B64_MAX).optional(),
                /** L00h (14 §8.2) : `2` = enveloppe FC4 sur `aiconv:<orgId>:<sessionId>` ; absent = ancien contexte `aiconv:<sessionId>`. */
                envelopeCtxVersion: z.literal(2).optional(),
            })
            .strict()
            // Contexte v2 déclaré : l'enveloppe est obligatoire (14 §8.4, `400 invalid_body` sinon).
            .refine((k) => k.envelopeCtxVersion !== 2 || (k.commitment !== undefined && k.signature !== undefined))
            .optional(),
        convEntry: z
            .object({ kind: z.literal('conv'), ref: idSchema, version: z.literal(1), ciphertext: entryCiphertextSchema })
            .strict(),
    })
    .strict();
export type SwitchToRuntimeBody = z.infer<typeof switchToRuntimeSchema>;

export interface SwitchToRuntimeResult {
    sessionId: string;
    regime: 'runtime';
    status: 'idle';
    rev: number;
    runtimeId: string;
    authId: string;
    encryptionScheme: typeof CONV_SCHEME;
    expiresAt: string;
}

/** Module IA, runtime actif, politique : préconditions communes à la délégation et à la bascule. */
export async function checkRuntimeEligibility(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
): Promise<Result<{ runtimeId: string; runtimeGen: 1 | 2; maxDelegationDays: number }>> {
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    if (!org) return err('not_found');
    const features = Array.isArray(org.features) ? (org.features as unknown[]) : [];
    const modules = (org.activeModules ?? {}) as Record<string, unknown>;
    if (!features.includes('ai') || modules.ai !== true) return err('ai_disabled');
    const perm = await ctx.deps.getPermission(userId, { orgId });
    if (!perm) return err('forbidden');
    const policy = await ctx.deps.readPolicy(modules.aiConfig);
    // Liste des membres : politique `runtime_mode` (ligne en base, sinon `aiConfig.runtime`, 12 §11.5).
    if (!(await isRuntimeModeAllowed(ctx.db, orgId, userId, policy))) return err('delegation_not_allowed');
    const runtime = await ctx.db.aiRuntime.findFirst({
        where: { orgId, activeOrgId: orgId, status: 'active' },
        select: { id: true, kexPublicKey: true },
    });
    if (!runtime) return err('runtime_unavailable');
    // Génération des clés du runtime (D37) : `kex` ML-KEM-1024 (AKP) = v2, EC P-256 = v1.
    const runtimeGen = runtime.kexPublicKey.startsWith('{"alg":"ML-KEM-') ? 2 : 1;
    return ok({ runtimeId: runtime.id, runtimeGen, maxDelegationDays: policy.maxDelegationDays });
}

export async function switchToRuntime(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    sessionId: string,
    body: SwitchToRuntimeBody,
): Promise<Result<SwitchToRuntimeResult>> {
    if (body.convEntry.ref !== sessionId) return err('invalid_body');
    if (serializedSize(body.messages) > MAX_TRANSCRIPT_BYTES) return err('invalid_body');

    const session = await ctx.db.aiChatSession.findFirst({
        where: { id: sessionId, userId, orgId },
        select: { id: true, regime: true, status: true, encryptionScheme: true, rev: true },
    });
    if (!session) return err('not_found');
    const refusal = checkSwitchToRuntime(session);
    if (refusal) return err(refusal);
    if (session.rev !== body.baseRev) return err('rev_conflict');

    const eligible = await checkRuntimeEligibility(ctx, userId, orgId);
    if (!eligible.ok) return eligible;
    if (eligible.value.runtimeId !== body.runtimeId) return err('runtime_unavailable');

    const delegation = await ctx.db.aiRuntimeDelegation.findFirst({
        where: { id: body.delegationId, userId, orgId, runtimeId: body.runtimeId },
        select: { id: true, status: true, expiresAt: true },
    });
    if (!delegation) return err('not_found');
    if (delegation.status !== 'active') return err(delegation.status === 'expired' ? 'delegation_expired' : 'delegation_revoked');
    if (delegation.expiresAt.getTime() <= ctx.now.getTime()) return err('delegation_expired');

    const existingKey = await ctx.db.aiConversationKey.findFirst({
        where: { sessionId, userId },
        select: { id: true },
    });
    // CK conservée au retour d'un passage en local (03 §6.4, dernière ligne) ; sinon obligatoire.
    if (!existingKey && !body.convKey) return err('invalid_body');

    try {
        const result = await ctx.db.$transaction(async (tx) => {
            // Verrou et revalidation de la délégation DANS la transaction (M1) : une révocation
            // concurrente soit attend ce commit (puis voit et révoque la nouvelle autorisation),
            // soit l'a précédé (count = 0 → rien n'est écrit).
            const stillActive = await tx.aiRuntimeDelegation.updateMany({
                where: { id: delegation.id, status: 'active', expiresAt: { gt: ctx.now } },
                data: { updatedAt: ctx.now },
            });
            if (stillActive.count !== 1) throw new AbortTx('delegation_revoked');
            const moved = await tx.aiChatSession.updateMany({
                where: {
                    id: sessionId,
                    userId,
                    orgId,
                    rev: body.baseRev,
                    encryptionScheme: session.encryptionScheme,
                    OR: [{ regime: null }, { regime: { not: 'runtime' } }],
                },
                data: {
                    messages: JSON.stringify(body.messages),
                    title: body.title,
                    encryptionScheme: CONV_SCHEME,
                    regime: 'runtime',
                    runtimeId: body.runtimeId,
                    status: 'idle',
                    pendingToolCall: Prisma.DbNull,
                    rev: { increment: 1 },
                    leaseHolder: null,
                    leaseExpiresAt: null,
                    leaseEpoch: { increment: 1 },
                    lastErrorCode: null,
                    awaitingKey: null,
                    statusChangedAt: ctx.now,
                },
            });
            if (moved.count !== 1) throw new AbortTx('rev_conflict');

            if (!existingKey && body.convKey) {
                await tx.aiConversationKey.create({
                    data: {
                        sessionId,
                        userId,
                        version: 1,
                        encryptedKey: body.convKey.encryptedKey,
                        // creatorId posé par l'API (jamais lu du corps), comme les autres enveloppes FC4.
                        creatorId: userId,
                        commitment: body.convKey.commitment ?? null,
                        signature: body.convKey.signature ?? null,
                        envelopeCtxVersion: body.convKey.envelopeCtxVersion ?? null,
                    },
                });
            }

            await tx.aiRuntimeDelegationEntry.deleteMany({
                where: { delegationId: delegation.id, kind: 'conv', ref: sessionId },
            });
            await tx.aiRuntimeDelegationEntry.create({
                data: {
                    delegationId: delegation.id,
                    kind: 'conv',
                    ref: sessionId,
                    version: 1,
                    ciphertext: body.convEntry.ciphertext,
                    writtenBy: 'client',
                },
            });

            // Une autorisation restée active (ne devrait pas exister hors régime runtime) est close.
            await tx.aiSessionAuthorization.updateMany({
                where: { sessionId, activeSessionId: sessionId },
                data: { activeSessionId: null, revokedAt: ctx.now, revokedReason: 'switched_to_local' },
            });
            const auth = await tx.aiSessionAuthorization.create({
                data: {
                    sessionId,
                    activeSessionId: sessionId,
                    userId,
                    orgId,
                    runtimeId: body.runtimeId,
                    delegationId: delegation.id,
                    expiresAt: delegation.expiresAt,
                },
                select: { id: true },
            });
            await tx.aiChatSessionEvent.create({
                data: { sessionId, type: 'switch_to_runtime', actor: 'user', fromState: session.status, toState: 'idle', code: null },
            });
            const after = await tx.aiChatSession.findUniqueOrThrow({ where: { id: sessionId }, select: { rev: true } });
            return { authId: auth.id, rev: after.rev };
        });

        await ctx.deps.notifyRuntime(body.runtimeId, {
            type: 'conversation.authorized',
            sessionId,
            userId,
            authId: result.authId,
        });
        await ctx.deps.emitSessionStatus(userId, { orgId, sessionId, status: 'idle', lastErrorCode: null, regime: 'runtime' });
        return ok({
            sessionId,
            regime: 'runtime',
            status: 'idle',
            rev: result.rev,
            runtimeId: body.runtimeId,
            authId: result.authId,
            encryptionScheme: CONV_SCHEME,
            expiresAt: delegation.expiresAt.toISOString(),
        });
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        if (isUniqueViolation(e)) return err('rev_conflict');
        throw e;
    }
}

export async function switchToLocal(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    sessionId: string,
): Promise<Result<{ sessionId: string; regime: 'client'; status: 'idle' }>> {
    const session = await ctx.db.aiChatSession.findFirst({
        where: { id: sessionId, userId, orgId },
        select: { id: true, regime: true },
    });
    if (!session) return err('not_found');
    if (session.regime !== 'runtime') return err('not_runtime');
    const exited = await exitRuntimeRegime(ctx, sessionId, 'switched_to_local', 'user');
    if (!exited) return err('not_runtime');
    return ok({ sessionId, regime: 'client', status: 'idle' });
}

// ---------------------------------------------------------------------------
// Boîte de réception (05 §6.2, 08 §2)
// ---------------------------------------------------------------------------

export interface InboxDepositResult {
    id: string;
    status: string;
    duplicate: boolean;
}

/**
 * Dépose un élément (idempotent par `id`), puis applique la transition « API, au dépôt » de 08 §2
 * par `updateMany` conditionné au statut lu (aucun écrasement d'une écriture concurrente du
 * worker). Un dépôt par l'API (`source = 'api'`) réveille le runtime.
 */
export async function depositInboxItem(
    ctx: ServiceCtx,
    session: { id: string; userId: string; orgId: string },
    frame: InboxFrame,
    source: 'api' | 'ws',
): Promise<Result<InboxDepositResult>> {
    const id = inboxItemId(frame);
    const existing = await ctx.db.aiChatInboxItem.findFirst({ where: { sessionId: session.id, id }, select: { id: true } });
    // PC70 : `cancel` pendant un plan accepté vaut `stop` du plan (le plan s'arrête, les actions déjà `executing` vont à
    // leur terme, le runtime fait le bilan) ; la conversation n'est PAS annulée. Le `cancel` est gardé consommé : il sert
    // seulement de marque d'idempotence, le worker ne le rejoue pas.
    if (frame.t === 'cancel' && !existing) {
        const stopped = await cancelAsPlanStop(ctx, session, frame);
        if (stopped) return ok({ id, status: stopped.status, duplicate: false });
    }
    if (!existing) {
        const pending = await ctx.db.aiChatInboxItem.count({ where: { sessionId: session.id, consumedAt: null } });
        if (pending >= MAX_UNCONSUMED_INBOX) return err('inbox_full');
        await ctx.db.aiChatInboxItem.createMany({
            data: [{ id, sessionId: session.id, kind: frame.t, payload: JSON.stringify(inboxPayload(frame)), source }],
            skipDuplicates: true,
        });
    }

    let status = '';
    let runtimeId: string | null = null;
    // PC55 : un message arrivé pendant un plan accepté est déposé sans changer l'état ni réveiller le runtime.
    const heldByPlan = frame.t === 'message' && (await hasRunningPlan(ctx.db, session.id));
    for (let attempt = 0; attempt < 3; attempt++) {
        const current = await ctx.db.aiChatSession.findUnique({
            where: { id: session.id },
            select: { status: true, regime: true, runtimeId: true },
        });
        if (!current || current.regime !== 'runtime') return err('not_runtime');
        status = current.status;
        runtimeId = current.runtimeId;
        if (existing) break;
        let target = inboxTransition(current.status, frame.t);
        // PC55 : après l'acceptation d'un plan, un message n'arrête pas le plan et ne change pas l'état ;
        // il sera traité après la clôture de `propose_actions`.
        if (heldByPlan) target = null;
        if (!target) break;
        const moved = await ctx.db.aiChatSession.updateMany({
            where: { id: session.id, regime: 'runtime', status: current.status },
            data: { status: target, statusChangedAt: ctx.now, lastErrorCode: null, awaitingKey: null },
        });
        if (moved.count === 1) {
            // Message reçu AVANT la décision : il remplace le plan (`rejected`, 12 §7.1).
            if (frame.t === 'message' && current.status === 'awaiting_confirmation') await rejectProposedPlanOnMessage(ctx.db, session.id);
            await recordStatusChange(ctx, {
                sessionId: session.id,
                userId: session.userId,
                orgId: session.orgId,
                from: current.status,
                to: target,
                actor: 'user',
                code: null,
                regime: 'runtime',
            });
            status = target;
            break;
        }
    }

    if (source === 'api' && !existing && runtimeId && status !== 'cancelled' && !heldByPlan) {
        const auth = await findActiveAuthorization(ctx, session.id);
        if (auth) {
            await ctx.deps.notifyRuntime(runtimeId, {
                type: 'conversation.wake',
                sessionId: session.id,
                authId: auth.id,
                reason: wakeReason(frame.t),
            });
        }
    }
    return ok({ id, status, duplicate: !!existing });
}

/**
 * PC70 : si la conversation a un plan `accepted`/`executing`, l'arrête (même effet que `POST …/stop`) dans la transaction
 * qui dépose le `cancel` consommé, puis repasse la conversation `awaiting_confirmation` → `queued` (bilan) et réveille le
 * runtime. `null` s'il n'y a aucun plan en cours : le `cancel` suit alors la règle ordinaire.
 */
async function cancelAsPlanStop(
    ctx: ServiceCtx,
    session: { id: string; userId: string; orgId: string },
    frame: InboxFrame,
): Promise<{ status: string } | null> {
    const itemId = inboxItemId(frame);
    const plan = await ctx.db.aiActionPlan.findFirst({ where: { sessionId: session.id, status: { in: ['accepted', 'executing'] } }, select: { id: true } });
    if (!plan) return null;
    const result = await ctx.db.$transaction(async (tx) => {
        if (!(await stopRunningPlan(tx, session.id, plan.id))) return null;
        await tx.aiChatInboxItem.createMany({
            data: [{ id: itemId, sessionId: session.id, kind: 'cancel', payload: JSON.stringify(inboxPayload(frame)), source: 'api', consumedAt: ctx.now }],
            skipDuplicates: true,
        });
        const moved = await tx.aiChatSession.updateMany({
            where: { id: session.id, regime: 'runtime', status: 'awaiting_confirmation' },
            data: { status: 'queued', statusChangedAt: ctx.now, lastErrorCode: null, awaitingKey: null },
        });
        return { queued: moved.count === 1 };
    });
    const current = await ctx.db.aiChatSession.findUnique({ where: { id: session.id }, select: { status: true, runtimeId: true } });
    if (result?.queued) {
        await recordStatusChange(ctx, {
            sessionId: session.id, userId: session.userId, orgId: session.orgId,
            from: 'awaiting_confirmation', to: 'queued', actor: 'api', code: null, regime: 'runtime',
        });
        const auth = await findActiveAuthorization(ctx, session.id);
        if (auth && current?.runtimeId) {
            await ctx.deps.notifyRuntime(current.runtimeId, { type: 'conversation.wake', sessionId: session.id, authId: auth.id, reason: 'decision' });
        }
    }
    return result === null ? null : { status: current?.status ?? 'queued' };
}

/** Push d'une transition écrite par l'API elle-même (délais dépassés, 08 §2). */
export async function pushApiTransition(
    ctx: ServiceCtx,
    session: { id: string; userId: string; orgId: string },
    status: string,
    code: string | null,
): Promise<void> {
    const type = pushForStatus(status, code);
    if (!type) return;
    try {
        await ctx.deps.sendPush(session.userId, type, { orgId: session.orgId, sessionId: session.id });
    } catch (error) {
        console.error('[aiRuntime] push non envoyé:', errorTag(error));
    }
}

// ---------------------------------------------------------------------------
// L00h : mise à niveau de l'enveloppe d'une CK (14 §8.4)
// ---------------------------------------------------------------------------

export const upgradeEnvelopeSchema = z
    .object({
        envelopeCtxVersion: z.literal(2),
        commitment: z.string().min(1).max(512),
        signature: z.string().min(1).max(SIGNATURE_B64_MAX),
    })
    .strict();
export type UpgradeEnvelopeBody = z.infer<typeof upgradeEnvelopeSchema>;

/**
 * `PUT /api/orgs/:orgId/ai/sessions/:sessionId/key/envelope` : le propriétaire pose l'enveloppe v2 d'une CK dont l'enveloppe
 * enregistrée est ancienne ou absente. Déjà v2 : `409 envelope_exists`, sauf mêmes valeurs (réponse idempotente 200).
 * `creatorId` est posé par l'API (jamais lu du corps) ; la signature, elle, n'est pas vérifiable par le serveur (FC4).
 */
export async function upgradeConversationEnvelope(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    sessionId: string,
    body: UpgradeEnvelopeBody,
): Promise<Result<{ envelopeCtxVersion: 2 }>> {
    const session = await ctx.db.aiChatSession.findFirst({ where: { id: sessionId, userId, orgId }, select: { id: true } });
    if (!session) return err('not_found');
    const key = await ctx.db.aiConversationKey.findFirst({
        where: { sessionId, userId },
        orderBy: { version: 'desc' },
        select: { id: true, commitment: true, signature: true, envelopeCtxVersion: true },
    });
    if (!key) return err('not_found');
    if (key.envelopeCtxVersion === 2) {
        return key.commitment === body.commitment && key.signature === body.signature ? ok({ envelopeCtxVersion: 2 }) : err('envelope_exists');
    }
    // `commitment` n'est pas filtrable (champ en clair mais jamais clé de recherche ici) : condition sur la version d'enveloppe.
    const moved = await ctx.db.aiConversationKey.updateMany({
        where: { id: key.id, OR: [{ envelopeCtxVersion: null }, { envelopeCtxVersion: 1 }] },
        data: { envelopeCtxVersion: 2, creatorId: userId, commitment: body.commitment, signature: body.signature },
    });
    return moved.count === 1 ? ok({ envelopeCtxVersion: 2 }) : err('envelope_exists');
}

/** Nombre de CK sans enveloppe v2 (14 §8.4) : sert à décider de supprimer le registre local ; aucun contenu. */
export async function countLegacyConversationKeys(ctx: ServiceCtx): Promise<number> {
    return ctx.db.aiConversationKey.count({ where: { OR: [{ envelopeCtxVersion: null }, { envelopeCtxVersion: 1 }] } });
}

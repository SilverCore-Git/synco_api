import { Prisma } from '@prisma/client';
import { cascadeUnchecked, checkPlanShape, isTerminalPlanStatus, readyActions, type ActionState } from './actionPlanGraph.js';
import {
    CLAIM_MS,
    PLAN_SELECT,
    agentBusy,
    buildPlanView,
    deviceBusy,
    abandonAgentActions,
    isRunningPlan,
    loadActions,
    recordPlanEvent,
    releaseExpiredClaim,
    settlePlan,
    skipDependents,
    transitionAction,
    LIVE_PLAN_STATUSES,
    type PlanRow,
    type PlanView,
    readServerDigests,
    stopRunningPlan,
} from './actionPlanState.js';
import {
    parsePlanTime,
    type AgentResultBody,
    type CreatePlanBody,
    type DecisionBody,
} from './actionPlanSchemas.js';
import { AbortTx, err, isUniqueViolation, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { MAX_TRANSCRIPT_BYTES, MAX_UNCONSUMED_INBOX, serializedSize, type InboxFrame } from './conversationValidation.js';
import { afterWorkerWrite, classifyConflict, workerEventRows, type AuthorizedConversation } from './conversationLease.js';
import { depositInboxItem, findActiveAuthorization, pushApiTransition, recordStatusChange, type InboxDepositResult } from './conversationLifecycle.js';
import { orgWaitLimits } from './orgWaitLimits.js';
import { checkTextDeclarations } from './textDeclaration.js';
import { firstForbiddenConfigAction } from './actionPlanConfig.js';

/**
 * Plans d'action côté API (synco_ai_runtime/docs/plan/12 §7 à §9, §12) : création par le runtime, lecture, décision
 * avec acceptation partielle, réservation par un appareil, `progress`, arrêt, résultat de phase d'agent et dépôt du
 * résultat de phase d'appareil. L'API ne lit JAMAIS le clair d'un plan : elle ne connaît que le graphe (`executor`,
 * `after`), les états, les sorties enregistrées (identifiants) et les condensats.
 *
 * Filtres systématiques :
 *   - routes utilisateur : plan de CETTE conversation (`sessionId` du chemin), de CET utilisateur et de CETTE org
 *     (`orgId` du chemin), conversation en régime runtime ;
 *   - canal du runtime : plan de la conversation de l'autorisation (`loadAuthorizedConversation`, qui a relu
 *     l'autorisation, la délégation, le runtime et l'org en base), `userId` et `orgId` de l'autorisation.
 */

export interface UserScope {
    userId: string;
    orgId: string;
    sessionId: string;
}

const WAKE = 'decision' as const;

type Tx = Parameters<Parameters<ServiceCtx['db']['$transaction']>[0]>[0];

// ---------------------------------------------------------------------------
// Chargement et vues
// ---------------------------------------------------------------------------

async function findPlan(ctx: ServiceCtx, scope: UserScope, planId: string): Promise<PlanRow | null> {
    return ctx.db.aiActionPlan.findFirst({
        where: { id: planId, sessionId: scope.sessionId, userId: scope.userId, orgId: scope.orgId },
        select: PLAN_SELECT,
    });
}

/** Conversation de l'utilisateur dans l'org, en régime runtime (sinon `not_found` / `not_runtime`). */
async function userSession(ctx: ServiceCtx, scope: UserScope): Promise<Result<{ id: string; status: string; runtimeId: string | null }>> {
    const s = await ctx.db.aiChatSession.findFirst({
        where: { id: scope.sessionId, userId: scope.userId, orgId: scope.orgId },
        select: { id: true, regime: true, status: true, runtimeId: true },
    });
    if (!s) return err('not_found');
    if (s.regime !== 'runtime') return err('not_runtime');
    return ok({ id: s.id, status: s.status, runtimeId: s.runtimeId });
}

async function viewOf(ctx: ServiceCtx, planId: string): Promise<PlanView> {
    const plan = await ctx.db.aiActionPlan.findUniqueOrThrow({ where: { id: planId }, select: PLAN_SELECT });
    return buildPlanView(plan, await loadActions(ctx.db, planId), ctx.now);
}

export async function getPlanView(ctx: ServiceCtx, scope: UserScope, planId: string): Promise<Result<PlanView>> {
    const session = await userSession(ctx, scope);
    // Lecture : une conversation repassée en local garde ses plans lisibles pour leur propriétaire, mais jamais pour un autre.
    if (!session.ok && session.code !== 'not_runtime') return session;
    const plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');
    return ok(buildPlanView(plan, await loadActions(ctx.db, plan.id), ctx.now));
}

/** Plafond de lignes `plan_result` relues (un plan compte au plus 100 phases d'appareil, `phase` ≤ 100 000 mais bornée par `devicePhases`). */
const MAX_DEVICE_RESULTS = 200;

/**
 * Résultats de phase d'appareil déjà déposés (`plan_result` scellés, gcm1) : permet à un AUTRE appareil de reprendre
 * le plan (sorties des phases précédentes, issues déjà rapportées). Même accès que `GET /plans/:planId` : propriétaire,
 * conversation et org du chemin. `payload` est chiffré au repos : aucun filtre dessus, le tri par plan se fait ici.
 * Les lignes consommées sont purgées après `INBOX_RETENTION_MS` : au-delà, la phase manque et le plan l'a dépassée.
 */
export async function getDevicePhaseResults(ctx: ServiceCtx, scope: UserScope, planId: string): Promise<Result<Array<{ phase: number; value: string }>>> {
    const session = await userSession(ctx, scope);
    if (!session.ok && session.code !== 'not_runtime') return session;
    const plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');
    const rows = await ctx.db.aiChatInboxItem.findMany({
        where: { sessionId: scope.sessionId, kind: 'plan_result' },
        // Les plus RÉCENTES d'abord : dans une longue conversation, les dépôts d'anciens plans ne doivent pas évincer
        // ceux du plan repris (le plafond porte sur la conversation entière).
        orderBy: { createdAt: 'desc' },
        take: MAX_DEVICE_RESULTS,
        select: { payload: true },
    });
    const byPhase = new Map<number, string>();
    for (const r of rows) {
        let p: unknown;
        try { p = JSON.parse(r.payload); } catch { continue; }
        if (typeof p !== 'object' || p === null) continue;
        const o = p as { planId?: unknown; phase?: unknown; value?: unknown };
        // Le plus récent gagne pour une même phase (lignes lues de la plus récente à la plus ancienne).
        if (o.planId === planId && typeof o.phase === 'number' && Number.isInteger(o.phase) && typeof o.value === 'string' && !byPhase.has(o.phase)) byPhase.set(o.phase, o.value);
    }
    return ok([...byPhase].sort((a, b) => a[0] - b[0]).map(([phase, value]) => ({ phase, value })));
}

/** `GET /conversations/:sessionId/plans/:planId` du canal (S+A) : conversation et plan de l'autorisation. */
export async function getPlanViewForRuntime(ctx: ServiceCtx, conv: AuthorizedConversation, planId: string): Promise<Result<PlanView>> {
    const plan = await findPlan(ctx, { userId: conv.session.userId, orgId: conv.session.orgId, sessionId: conv.session.id }, planId);
    if (!plan) return err('not_found');
    return ok(buildPlanView(plan, await loadActions(ctx.db, plan.id), ctx.now));
}

// ---------------------------------------------------------------------------
// Transition de la conversation et réveil
// ---------------------------------------------------------------------------

interface SessionRef {
    id: string;
    userId: string;
    orgId: string;
    runtimeId: string | null;
}

/** `awaiting_confirmation` → `queued` (dans la transaction de l'appelant). */
async function queueSession(tx: Tx, sessionId: string, now: Date): Promise<boolean> {
    const moved = await tx.aiChatSession.updateMany({
        where: { id: sessionId, regime: 'runtime', status: 'awaiting_confirmation' },
        data: { status: 'queued', statusChangedAt: now, lastErrorCode: null, awaitingKey: null },
    });
    return moved.count === 1;
}

async function afterQueued(ctx: ServiceCtx, session: SessionRef): Promise<void> {
    await recordStatusChange(ctx, {
        sessionId: session.id, userId: session.userId, orgId: session.orgId,
        from: 'awaiting_confirmation', to: 'queued', actor: 'api', code: null, regime: 'runtime',
    });
    if (!session.runtimeId) return;
    const auth = await findActiveAuthorization(ctx, session.id);
    if (auth) await ctx.deps.notifyRuntime(session.runtimeId, { type: 'conversation.wake', sessionId: session.id, authId: auth.id, reason: WAKE });
}

const sessionRef = (scope: UserScope, session: { runtimeId: string | null }): SessionRef => ({
    id: scope.sessionId, userId: scope.userId, orgId: scope.orgId, runtimeId: session.runtimeId,
});

// ---------------------------------------------------------------------------
// Création par le runtime (POST …/plans)
// ---------------------------------------------------------------------------

async function inScope(ctx: ServiceCtx, planId: string, sessionId: string, orgId: string): Promise<boolean> {
    return !!(await ctx.db.aiActionPlan.findFirst({ where: { id: planId, sessionId, orgId }, select: { id: true } }));
}

/**
 * Transcript écrit ET ligne `AiActionPlan` + une ligne par action créées dans UNE transaction ; statut
 * `awaiting_confirmation`, plan `proposed`. Contrôles de forme en temps linéaire (PC61, `checkPlanShape`) ;
 * `expiresAt` dans `]maintenant, maintenant + confirmationTimeoutSecs + 300 s]`.
 */
export async function createPlan(
    ctx: ServiceCtx,
    runtimeId: string,
    conv: AuthorizedConversation,
    body: CreatePlanBody,
): Promise<Result<{ rev: number; planId: string }> | { ok: false; code: 'permission_required'; n: number }> {
    const { plan, pendingToolCall } = body;
    if (plan.planId !== pendingToolCall.planId || plan.toolCallId !== pendingToolCall.id) return err('invalid_body');
    if (!checkPlanShape(plan.actionCount, plan.actions, plan.serverDigests)) return err('invalid_body');
    if (serializedSize(body.messages) > MAX_TRANSCRIPT_BYTES) return err('invalid_body');
    const createdAt = parsePlanTime(plan.createdAt);
    const expiresAt = parsePlanTime(plan.expiresAt);
    if (!createdAt || !expiresAt || createdAt.getTime() >= expiresAt.getTime()) return err('invalid_body');
    const { confirmationTimeoutSecs } = await orgWaitLimits(ctx, conv.session.orgId);
    const now = ctx.now.getTime();
    if (expiresAt.getTime() <= now || expiresAt.getTime() > now + (confirmationTimeoutSecs + 300) * 1000) return err('invalid_body');

    // PC147 (15 §13.3 point 1) : une action de configuration que le propriétaire ne pourrait pas faire à l'écran est
    // refusée au dépôt, rien n'est écrit. Permissions et politiques relues en base, pour le propriétaire de l'autorisation.
    if (plan.actions.some((a) => a.config)) {
        const { userId, orgId } = conv.session;
        const perm = await ctx.deps.getPermission(userId, { orgId });
        const n = await firstForbiddenConfigAction(plan.actions, perm, async (feature) =>
            (await ctx.deps.isFeatureAllowed(orgId, userId, feature)).allowed);
        if (n !== null) return { ok: false, code: 'permission_required', n };
    }

    const sessionId = conv.session.id;
    // `plan_exists` ne sort que pour un plan de CETTE conversation et de cette org : un identifiant pris ailleurs ne doit pas
    // servir d'oracle (il aboutit plus bas à un refus générique `invalid_body`).
    if (await inScope(ctx, plan.planId, sessionId, conv.session.orgId)) return err('plan_exists');
    // Un seul `pendingToolCall` par conversation : un plan encore vivant interdit d'en proposer un autre.
    if (await ctx.db.aiActionPlan.findFirst({ where: { sessionId, status: { in: [...LIVE_PLAN_STATUSES] } }, select: { id: true } })) {
        return err('plan_exists');
    }

    const before = conv.session.status;
    const digests: Record<string, string> = {};
    for (const d of plan.serverDigests) digests[String(d.n)] = d.sha256Hex;
    try {
        const rev = await ctx.db.$transaction(async (tx) => {
            const w = await tx.aiChatSession.updateMany({
                where: {
                    id: sessionId, regime: 'runtime', runtimeId, leaseHolder: runtimeId, leaseEpoch: body.leaseEpoch,
                    leaseExpiresAt: { gt: ctx.now }, rev: body.baseRev,
                },
                data: {
                    messages: JSON.stringify(body.messages),
                    rev: { increment: 1 },
                    status: 'awaiting_confirmation',
                    pendingToolCall: pendingToolCall as Prisma.InputJsonValue,
                    lastErrorCode: null,
                    awaitingKey: null,
                    ...(body.title !== undefined ? { title: body.title } : {}),
                    statusChangedAt: ctx.now,
                },
            });
            if (w.count !== 1) throw new AbortTx('lease_conflict');
            if (body.consumedInbox.length) {
                await tx.aiChatInboxItem.updateMany({ where: { sessionId, id: { in: body.consumedInbox }, consumedAt: null }, data: { consumedAt: ctx.now } });
            }
            const events = workerEventRows(sessionId, body.events);
            if (events.length) await tx.aiChatSessionEvent.createMany({ data: events });
            await tx.aiActionPlan.create({
                data: {
                    id: plan.planId, sessionId, userId: conv.session.userId, orgId: conv.session.orgId, toolCallId: plan.toolCallId,
                    authId: conv.authId, runtimeId,
                    status: 'proposed', actionCount: plan.actionCount, serverDigests: digests, agentResults: {},
                    createdAt, expiresAt,
                },
            });
            // Un seul createMany pour les 100 lignes (PC61).
            await tx.aiActionPlanAction.createMany({
                data: plan.actions.map((a) => ({ planId: plan.planId, n: a.n, executor: a.executor, after: [...a.after] })),
            });
            await recordPlanEvent(tx, sessionId, 'plan_status', 'api', 'proposed');
            return body.baseRev + 1;
        });
        await afterWorkerWrite(ctx, runtimeId, { session: conv.session, from: before, to: 'awaiting_confirmation', code: null });
        return ok({ rev, planId: plan.planId });
    } catch (e) {
        if (e instanceof AbortTx) return err(await classifyConflict(ctx, runtimeId, sessionId, body.leaseEpoch));
        if (isUniqueViolation(e)) return err((await inScope(ctx, plan.planId, sessionId, conv.session.orgId)) ? 'plan_exists' : 'invalid_body');
        throw e;
    }
}

// ---------------------------------------------------------------------------
// Décision (U-prop)
// ---------------------------------------------------------------------------

const sameSet = (a: readonly number[], b: readonly number[]): boolean =>
    a.length === b.length && [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i]);

/** Charge utile du dépôt `decision:<planId>` (12 §9), en clair : métadonnées. */
interface DecisionPayload {
    planId: string;
    decision: 'accept' | 'reject' | 'stop';
    accepted?: number[];
    reason?: string;
}

async function storedDecision(ctx: ServiceCtx, sessionId: string, itemId: string): Promise<DecisionPayload | null> {
    const item = await ctx.db.aiChatInboxItem.findFirst({ where: { sessionId, id: itemId }, select: { payload: true } });
    if (!item) return null;
    try {
        const p: unknown = JSON.parse(item.payload);
        return typeof p === 'object' && p !== null ? (p as DecisionPayload) : null;
    } catch {
        return null;
    }
}

/**
 * PC69 : une empreinte par action `server.call` acceptée (après cascade), identique à `serverDigests[n]`. Une
 * empreinte en trop (autre action, action décochée mais présente au plan), en double ou différente refuse.
 */
function digestsMatch(stored: Readonly<Record<string, string>>, accepted: readonly number[], given: ReadonlyArray<{ n: number; sha256Hex: string }>): boolean {
    const seen = new Set<number>();
    for (const d of given) {
        if (seen.has(d.n) || stored[String(d.n)] !== d.sha256Hex) return false;
        seen.add(d.n);
    }
    return accepted.every((n) => stored[String(n)] === undefined || seen.has(n));
}

export async function decidePlan(ctx: ServiceCtx, scope: UserScope, planId: string, body: DecisionBody): Promise<Result<PlanView>> {
    const session = await userSession(ctx, scope);
    if (!session.ok) return session;
    const plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');
    const actions = await loadActions(ctx.db, plan.id);

    let accepted: number[] = [];
    let skipped: number[] = [];
    let declarations = new Map<number, string>();
    if (body.decision === 'accept') {
        const unique = new Set(body.accepted);
        if (unique.size !== body.accepted.length || body.accepted.some((n) => n > plan.actionCount)) return err('invalid_body');
        // Cascade (PC37) : jamais d'action acceptée dont une dépendance est décochée, quel que soit l'exécutant.
        const unchecked = actions.filter((a) => !unique.has(a.n)).map((a) => a.n);
        const dropped = cascadeUnchecked(unchecked, actions);
        accepted = actions.filter((a) => !dropped.has(a.n)).map((a) => a.n);
        skipped = actions.filter((a) => dropped.has(a.n)).map((a) => a.n);
        if (!accepted.length) return err('invalid_body');
        // PC69 : l'app a recalculé chaque empreinte depuis le plan DÉCHIFFRÉ ; un runtime qui a déposé l'empreinte
        // d'une autre action que celle du plan est bloqué ici, avant toute exécution.
        if (!digestsMatch(readServerDigests(plan.serverDigests), accepted, body.serverDigests)) return err('plan_digest_mismatch');
        // PC94 (12 §10.7, étape 3) : forme et cohérence des déclarations du texte, jamais la signature (vérifiée par les lecteurs).
        const executorByN = new Map(actions.map((a) => [a.n, a.executor]));
        const checked = checkTextDeclarations(body.textDeclarations ?? [], {
            orgId: scope.orgId, userId: scope.userId, planId: plan.id, accepted: new Set(accepted),
            executorOf: (n) => executorByN.get(n), serverDigests: readServerDigests(plan.serverDigests),
        });
        if (!checked.ok) return err(checked.code);
        declarations = checked.byN;
    }

    // Même décision rejouée : 200, rien n'est rejoué.
    if (plan.status !== 'proposed') {
        const prev = await storedDecision(ctx, scope.sessionId, `decision:${plan.id}`);
        const same = prev !== null && prev.decision === body.decision
            && (body.decision === 'reject' || (prev.accepted !== undefined && sameSet(prev.accepted, accepted)));
        return same ? ok(await viewOf(ctx, plan.id)) : err('plan_not_pending');
    }
    if (plan.expiresAt.getTime() <= ctx.now.getTime()) return err('plan_not_pending');

    try {
        const queued = await ctx.db.$transaction(async (tx) => {
            const next = body.decision === 'accept' ? 'accepted' : 'rejected';
            const upd = await tx.aiActionPlan.updateMany({
                where: { id: plan.id, status: 'proposed', expiresAt: { gt: ctx.now } },
                data: { status: next, decidedAt: ctx.now },
            });
            if (upd.count !== 1) throw new AbortTx('plan_not_pending');
            if (body.decision === 'accept') {
                await tx.aiActionPlanAction.updateMany({ where: { planId: plan.id, n: { in: accepted } }, data: { accepted: true } });
                for (const [n, value] of declarations) {
                    await tx.aiActionPlanAction.updateMany({ where: { planId: plan.id, n, accepted: true }, data: { textDeclaration: value } });
                }
                if (skipped.length) await tx.aiActionPlanAction.updateMany({ where: { planId: plan.id, n: { in: skipped } }, data: { state: 'skipped' } });
            } else {
                await tx.aiActionPlanAction.updateMany({ where: { planId: plan.id }, data: { state: 'skipped' } });
            }
            const payload: DecisionPayload = body.decision === 'accept'
                ? { planId: plan.id, decision: 'accept', accepted }
                : { planId: plan.id, decision: 'reject', ...(body.reason ? { reason: body.reason } : {}) };
            await tx.aiChatInboxItem.createMany({
                data: [{ id: `decision:${plan.id}`, sessionId: scope.sessionId, kind: 'plan_decision', payload: JSON.stringify(payload), source: 'api' }],
                skipDuplicates: true,
            });
            await recordPlanEvent(tx, scope.sessionId, 'plan_status', 'api', next);
            // `reject`, ou `accept` avec une action d'agent prête : la conversation repasse `queued` (12 §9).
            const agentReady = body.decision === 'accept'
                && readyActions(actions.map((a) => ({ ...a, accepted: accepted.includes(a.n), state: skipped.includes(a.n) ? 'skipped' as ActionState : a.state })), 'agent').length > 0;
            return body.decision === 'reject' || agentReady ? queueSession(tx, scope.sessionId, ctx.now) : false;
        });
        if (queued) await afterQueued(ctx, sessionRef(scope, session.value));
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        throw e;
    }
    return ok(await viewOf(ctx, plan.id));
}

// ---------------------------------------------------------------------------
// Claim d'une phase d'appareil
// ---------------------------------------------------------------------------

export async function claimPlan(
    ctx: ServiceCtx,
    scope: UserScope,
    planId: string,
    body: { deviceId: string; phase: number },
): Promise<Result<{ phase: number; claimExpiresAt: string }>> {
    const session = await userSession(ctx, scope);
    if (!session.ok) return session;
    let plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');

    // Claim expiré : actions d'appareil `executing` → `unknown_outcome`, claim libéré (12 §8.2).
    if (plan.claimExpiresAt && plan.claimExpiresAt.getTime() <= ctx.now.getTime()) {
        await ctx.db.$transaction(async (tx) => { await releaseExpiredClaim(tx, plan!, ctx.now); });
        plan = await findPlan(ctx, scope, planId);
        if (!plan) return err('not_found');
    }
    if (!isRunningPlan(plan.status) || plan.expiresAt.getTime() <= ctx.now.getTime()) return err('plan_not_claimable');
    const held = plan.claimDeviceId !== null && plan.claimExpiresAt !== null && plan.claimExpiresAt.getTime() > ctx.now.getTime();
    if (held && plan.claimDeviceId !== body.deviceId) return err('plan_claimed');

    const actions = await loadActions(ctx.db, plan.id);
    if (held) {
        // Prolongation par le même appareil : même phase.
        if (plan.claimPhase !== body.phase) return err('plan_phase_mismatch');
    } else if (body.phase !== plan.devicePhases + 1 || readyActions(actions, 'device').length === 0) {
        return err('plan_phase_mismatch');
    }

    const claimExpiresAt = new Date(ctx.now.getTime() + CLAIM_MS);
    const taken = await ctx.db.aiActionPlan.updateMany({
        where: {
            id: plan.id, status: { in: ['accepted', 'executing'] }, expiresAt: { gt: ctx.now },
            OR: [{ claimDeviceId: null }, { claimDeviceId: body.deviceId }, { claimExpiresAt: { lte: ctx.now } }],
        },
        data: { claimDeviceId: body.deviceId, claimPhase: body.phase, claimExpiresAt },
    });
    if (taken.count !== 1) return err('plan_claimed');
    return ok({ phase: body.phase, claimExpiresAt: claimExpiresAt.toISOString() });
}

// ---------------------------------------------------------------------------
// Progress d'une action d'appareil
// ---------------------------------------------------------------------------

export async function progressAction(
    ctx: ServiceCtx,
    scope: UserScope,
    planId: string,
    body: { deviceId: string; n: number; state: 'executing' | 'done' | 'failed' },
): Promise<Result<PlanView>> {
    const session = await userSession(ctx, scope);
    if (!session.ok) return session;
    const plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');
    const actions = await loadActions(ctx.db, plan.id);
    const action = actions.find((a) => a.n === body.n);
    if (!action || action.executor !== 'device') return err('invalid_body');

    // Même état rejoué après une coupure : 200 sans effet (12 §8.7).
    if (action.state === body.state) return ok(buildPlanView(plan, actions, ctx.now));

    const terminal = isTerminalPlanStatus(plan.status);
    // Plan terminal (arrêt) : une action en cours peut encore rapporter son terme ; le claim a été libéré à l'arrêt.
    if (!terminal) {
        const valid = plan.claimDeviceId === body.deviceId && plan.claimExpiresAt !== null && plan.claimExpiresAt.getTime() > ctx.now.getTime();
        if (!valid) {
            if (plan.claimExpiresAt && plan.claimExpiresAt.getTime() <= ctx.now.getTime()) {
                await ctx.db.$transaction(async (tx) => { await releaseExpiredClaim(tx, plan, ctx.now); });
            }
            return err('plan_claim_lost');
        }
    }

    const extendedClaim = new Date(ctx.now.getTime() + CLAIM_MS);
    try {
        await ctx.db.$transaction(async (tx) => {
            if (body.state === 'executing') {
                if (!isRunningPlan(plan.status) || plan.expiresAt.getTime() <= ctx.now.getTime()) throw new AbortTx('plan_not_executing');
                if (action.state !== 'pending' || !action.accepted) throw new AbortTx('action_state_conflict');
                if (readyActions(actions, 'device').every((a) => a.n !== action.n)) throw new AbortTx('plan_phase_mismatch');
                if (!(await transitionAction(tx, plan.id, action.n, 'pending', 'executing'))) throw new AbortTx('action_state_conflict');
                await tx.aiActionPlan.updateMany({ where: { id: plan.id, status: 'accepted' }, data: { status: 'executing' } });
            } else {
                if (action.state !== 'executing') throw new AbortTx('action_state_conflict');
                // `done` exige la sortie enregistrée par la route de création (12 §8.5), sauf plan clos (lien déjà purgé).
                if (body.state === 'done' && !terminal && action.output === null) throw new AbortTx('action_output_missing');
                if (!(await transitionAction(tx, plan.id, action.n, 'executing', body.state))) throw new AbortTx('action_state_conflict');
                if (body.state === 'failed') await skipDependents(tx, plan.id, [action.n]);
                await settlePlan(tx, plan.id, ctx.now);
            }
            if (!terminal) {
                await tx.aiActionPlan.updateMany({
                    where: { id: plan.id, claimDeviceId: body.deviceId, claimExpiresAt: { gt: ctx.now } },
                    data: { claimExpiresAt: extendedClaim },
                });
            }
        });
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        throw e;
    }
    return ok(await viewOf(ctx, plan.id));
}

// ---------------------------------------------------------------------------
// Arrêt du plan (PC55)
// ---------------------------------------------------------------------------

export async function stopPlan(ctx: ServiceCtx, scope: UserScope, planId: string): Promise<Result<PlanView>> {
    const session = await userSession(ctx, scope);
    if (!session.ok) return session;
    const plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');
    if (plan.status === 'stopped') return ok(await viewOf(ctx, plan.id));
    if (!isRunningPlan(plan.status)) return err('plan_not_executing');

    try {
        const queued = await ctx.db.$transaction(async (tx) => {
            if (!(await stopRunningPlan(tx, scope.sessionId, plan.id))) throw new AbortTx('plan_not_executing');
            return queueSession(tx, scope.sessionId, ctx.now);
        });
        if (queued) await afterQueued(ctx, sessionRef(scope, session.value));
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        throw e;
    }
    return ok(await viewOf(ctx, plan.id));
}

// ---------------------------------------------------------------------------
// Résultat de phase d'agent (POST …/agent-result, runtime)
// ---------------------------------------------------------------------------

export async function agentResult(
    ctx: ServiceCtx,
    runtimeId: string,
    conv: AuthorizedConversation,
    planId: string,
    body: AgentResultBody,
): Promise<Result<{ rev: number; status: string } | { status: string }>> {
    const scope: UserScope = { userId: conv.session.userId, orgId: conv.session.orgId, sessionId: conv.session.id };
    const plan = await findPlan(ctx, scope, planId);
    if (!plan) return err('not_found');
    // Lazy : une échéance dépassée vide les `pending` avant de juger « prête ».
    if (isRunningPlan(plan.status) && plan.expiresAt.getTime() <= ctx.now.getTime()) {
        await ctx.db.$transaction(async (tx) => { await settlePlan(tx, plan.id, ctx.now); });
    }
    const fresh = await findPlan(ctx, scope, planId);
    if (!fresh) return err('not_found');
    if (!isRunningPlan(fresh.status)) return err('plan_not_executing');
    if (body.phase !== fresh.agentPhases + 1) return err('plan_phase_mismatch');
    const abandoned = body.abandoned ?? [];
    // Un `n` hors du plan est une forme invalide (12 §12.2), pas un abandon ignoré.
    if (abandoned.some((a) => a.n > fresh.actionCount)) return err('invalid_body');

    const sessionId = conv.session.id;
    const before = conv.session.status;
    const leaseWhere = {
        id: sessionId, regime: 'runtime', runtimeId, leaseHolder: runtimeId, leaseEpoch: body.leaseEpoch,
        leaseExpiresAt: { gt: ctx.now }, rev: body.baseRev, status: 'running',
    };
    try {
        const done = await ctx.db.$transaction(async (tx) => {
            // 1. Abandons (PC74) : AVANT le contrôle des actions d'agent occupées, cascade PC54, règlement du plan.
            if (abandoned.length) {
                const changed = await abandonAgentActions(tx, plan.id, abandoned);
                if (changed.length) await settlePlan(tx, plan.id, ctx.now);
            }
            const settled = await tx.aiActionPlan.findUnique({ where: { id: plan.id }, select: { status: true } });
            const finalStatus = settled?.status ?? 'missing';
            const terminal = !isRunningPlan(finalStatus);
            const rows = await loadActions(tx, plan.id);
            // 2. Une action d'agent prête ou en cours APRÈS les abandons : le worker relit et continue.
            if (!terminal && agentBusy(rows) && isOpen(fresh, ctx.now)) throw new AbortTx('plan_phase_mismatch');
            if (!terminal && body.value === undefined) throw new AbortTx('invalid_body');

            if (body.value !== undefined) {
                const claimedPhase = await tx.aiActionPlan.updateMany({
                    where: { id: plan.id, status: { in: terminal ? [finalStatus] : ['accepted', 'executing'] }, agentPhases: body.phase - 1 },
                    data: { agentPhases: body.phase, agentResults: { ...readResults(fresh.agentResults), [String(body.phase)]: body.value } },
                });
                if (claimedPhase.count !== 1) throw new AbortTx('plan_phase_mismatch');
            }
            if (terminal) {
                // Plan devenu terminal : la conversation reste `running` (le worker ferme `propose_actions`) ; le bail est vérifié.
                if ((await tx.aiChatSession.count({ where: leaseWhere })) !== 1) throw new AbortTx('lease_conflict');
                return { status: finalStatus };
            }
            const w = await tx.aiChatSession.updateMany({
                where: leaseWhere,
                data: { status: 'awaiting_confirmation', rev: { increment: 1 }, lastErrorCode: null, awaitingKey: null, statusChangedAt: ctx.now },
            });
            if (w.count !== 1) throw new AbortTx('lease_conflict');
            return { rev: body.baseRev + 1 };
        });
        if (!('rev' in done)) return ok({ status: done.status });
        await recordStatusChange(ctx, {
            sessionId, userId: conv.session.userId, orgId: conv.session.orgId,
            from: before, to: 'awaiting_confirmation', actor: 'runtime', code: null, regime: 'runtime',
        });
        // Des actions d'appareil prêtes sans claim : « Votre plan continue » (push sans contenu, 12 §8.3).
        const after = await loadActions(ctx.db, plan.id);
        const planNow = await findPlan(ctx, scope, planId);
        const unclaimed = !planNow?.claimDeviceId || (planNow.claimExpiresAt !== null && planNow.claimExpiresAt.getTime() <= ctx.now.getTime());
        if (unclaimed && readyActions(after, 'device').length > 0) {
            await pushApiTransition(ctx, { id: sessionId, userId: conv.session.userId, orgId: conv.session.orgId }, 'awaiting_confirmation', null);
        }
        return ok({ rev: done.rev, status: 'awaiting_confirmation' });
    } catch (e) {
        if (e instanceof AbortTx) {
            if (e.code === 'plan_phase_mismatch' || e.code === 'invalid_body') return err(e.code);
            return err(await classifyConflict(ctx, runtimeId, sessionId, body.leaseEpoch));
        }
        throw e;
    }
}

const isOpen = (plan: PlanRow, now: Date): boolean => isRunningPlan(plan.status) && now.getTime() < plan.expiresAt.getTime();

function readResults(raw: unknown): Record<string, string> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

// ---------------------------------------------------------------------------
// Dépôt dans la boîte : `plan_result` (appareil ou WebSocket du runtime), le reste inchangé
// ---------------------------------------------------------------------------

type PlanResultFrame = Extract<InboxFrame, { t: 'plan_result' }>;

/** Point d'entrée UNIQUE des dépôts de boîte (routes utilisateur et canal) : `plan_result` a sa propre logique. */
export async function depositInbox(
    ctx: ServiceCtx,
    session: { id: string; userId: string; orgId: string },
    frame: InboxFrame,
    source: 'api' | 'ws',
): Promise<Result<InboxDepositResult>> {
    if (frame.t === 'plan_result') return depositPlanResult(ctx, session, frame, source);
    return depositInboxItem(ctx, session, frame, source);
}

/**
 * `plan_result:<k>` (12 §9) : la ligne existe pour cette conversation ; statut `accepted`/`executing`, ou état terminal
 * atteint pendant la phase ; `k` = nombre de phases d'appareil closes + 1 ; plus aucune action d'appareil prête ni
 * `executing` tant que le plan court. Doublon : 200. Le claim est libéré ; la conversation qui attendait passe `queued`
 * si une action d'agent est devenue prête ou si le plan est fini.
 */
async function depositPlanResult(
    ctx: ServiceCtx,
    session: { id: string; userId: string; orgId: string },
    frame: PlanResultFrame,
    source: 'api' | 'ws',
): Promise<Result<InboxDepositResult>> {
    const scope: UserScope = { userId: session.userId, orgId: session.orgId, sessionId: session.id };
    const current = await ctx.db.aiChatSession.findUnique({ where: { id: session.id }, select: { status: true, regime: true, runtimeId: true } });
    if (!current || current.regime !== 'runtime') return err('not_runtime');
    const plan = await findPlan(ctx, scope, frame.planId);
    if (!plan) return err('not_found');
    const id = frame.id;
    if (await ctx.db.aiChatInboxItem.findFirst({ where: { sessionId: session.id, id }, select: { id: true } })) {
        return ok({ id, status: current.status, duplicate: true });
    }

    // Échéance dépassée : les `pending` passent `skipped` avant tout jugement.
    if (isRunningPlan(plan.status) && plan.expiresAt.getTime() <= ctx.now.getTime()) {
        await ctx.db.$transaction(async (tx) => { await settlePlan(tx, plan.id, ctx.now); });
    }
    const fresh = await findPlan(ctx, scope, frame.planId);
    if (!fresh) return err('not_found');
    const allowed = isRunningPlan(fresh.status) || ['done', 'failed', 'interrupted', 'stopped', 'expired'].includes(fresh.status);
    if (!allowed) return err('plan_not_executing');
    if (frame.phase !== fresh.devicePhases + 1) return err('plan_phase_mismatch');
    const actions = await loadActions(ctx.db, plan.id);
    if (isRunningPlan(fresh.status) && deviceBusy(actions)) return err('plan_phase_mismatch');
    if ((await ctx.db.aiChatInboxItem.count({ where: { sessionId: session.id, consumedAt: null } })) >= MAX_UNCONSUMED_INBOX) return err('inbox_full');

    try {
        const queued = await ctx.db.$transaction(async (tx) => {
            const closed = await tx.aiActionPlan.updateMany({
                where: { id: plan.id, devicePhases: frame.phase - 1 },
                data: { devicePhases: frame.phase, claimDeviceId: null, claimPhase: null, claimExpiresAt: null },
            });
            if (closed.count !== 1) throw new AbortTx('plan_phase_mismatch');
            await tx.aiChatInboxItem.createMany({
                data: [{ id, sessionId: session.id, kind: 'plan_result', payload: JSON.stringify({ planId: frame.planId, phase: frame.phase, value: frame.value }), source }],
                skipDuplicates: true,
            });
            const finished = !isRunningPlan(fresh.status) || actions.every((a) => a.state !== 'pending' && a.state !== 'executing');
            return (finished || agentBusy(actions)) ? queueSession(tx, session.id, ctx.now) : false;
        });
        if (queued) {
            await recordStatusChange(ctx, {
                sessionId: session.id, userId: session.userId, orgId: session.orgId,
                from: 'awaiting_confirmation', to: 'queued', actor: 'user', code: null, regime: 'runtime',
            });
            if (source === 'api' && current.runtimeId) {
                const auth = await findActiveAuthorization(ctx, session.id);
                if (auth) await ctx.deps.notifyRuntime(current.runtimeId, { type: 'conversation.wake', sessionId: session.id, authId: auth.id, reason: WAKE });
            }
        }
        const after = await ctx.db.aiChatSession.findUnique({ where: { id: session.id }, select: { status: true } });
        return ok({ id, status: after?.status ?? current.status, duplicate: false });
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        throw e;
    }
}

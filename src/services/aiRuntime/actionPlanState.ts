import { Prisma } from '@prisma/client';
import type { Db } from './conversationDeps.js';
import {
    finishedStatus,
    indexByN,
    isReady,
    isTerminalPlanStatus,
    planLevels,
    transitiveDependents,
    type ActionState,
    type GraphAction,
    type PlanExecutor,
    type PlanStatus,
} from './actionPlanGraph.js';

/**
 * Machine à états des plans d'action côté API (synco_ai_runtime/docs/plan/12 §7, §8.5, §8.7), sans contenu :
 * l'API ne connaît que `executor`, `after`, l'état, la sortie enregistrée (identifiants) et les compteurs.
 * Toute transition est un `updateMany` conditionné à l'état lu (une ligne par action) ; le statut du plan est
 * recalculé dans la même transaction (`settlePlan`) pour que deux fins simultanées ne perdent rien.
 *
 * Module « feuille » : aucune dépendance vers les services de conversation (conversationLifecycle l'importe
 * pour le message arrivé pendant un plan, PC55).
 */

/** Tables touchées, pour accepter le client Prisma comme une transaction interactive. */
export type PlanDb = Pick<Db, 'aiActionPlan' | 'aiActionPlanAction' | 'aiChatSessionEvent'>;

export const LIVE_PLAN_STATUSES = ['proposed', 'accepted', 'executing'] as const;
export const RUNNING_PLAN_STATUSES = ['accepted', 'executing'] as const;
const RUNNING: readonly string[] = RUNNING_PLAN_STATUSES;

/** Prolongation du claim (12 §7.4) : 5 min, à chaque `progress` ou nouveau `claim` du même appareil. */
export const CLAIM_MS = 5 * 60 * 1000;

export interface PlanRow {
    id: string;
    sessionId: string;
    userId: string;
    orgId: string;
    toolCallId: string;
    authId: string;
    runtimeId: string;
    status: string;
    actionCount: number;
    serverDigests: unknown;
    devicePhases: number;
    agentPhases: number;
    agentResults: unknown;
    createdAt: Date;
    expiresAt: Date;
    decidedAt: Date | null;
    claimDeviceId: string | null;
    claimPhase: number | null;
    claimExpiresAt: Date | null;
}

export interface ActionRow extends GraphAction {
    output: unknown;
    /** L00j (12 §10.7) : déclaration du texte rangée à la décision. */
    textDeclaration: string | null;
}

export const PLAN_SELECT = {
    id: true, sessionId: true, userId: true, orgId: true, toolCallId: true, authId: true, runtimeId: true, status: true, actionCount: true,
    serverDigests: true, devicePhases: true, agentPhases: true, agentResults: true, createdAt: true, expiresAt: true,
    decidedAt: true, claimDeviceId: true, claimPhase: true, claimExpiresAt: true,
} as const;

export const ACTION_SELECT = { n: true, executor: true, after: true, accepted: true, state: true, output: true, textDeclaration: true } as const;

type ActionDbRow = { n: number; executor: string; after: number[]; accepted: boolean; state: string; output: unknown; textDeclaration?: string | null };

export const toActionRow = (a: ActionDbRow): ActionRow => ({
    n: a.n,
    executor: a.executor === 'agent' ? 'agent' : 'device',
    after: a.after,
    accepted: a.accepted,
    state: a.state as ActionState,
    output: a.output,
    textDeclaration: a.textDeclaration ?? null,
});

export async function loadActions(db: Pick<PlanDb, 'aiActionPlanAction'>, planId: string): Promise<ActionRow[]> {
    const rows = await db.aiActionPlanAction.findMany({ where: { planId }, orderBy: { n: 'asc' }, select: ACTION_SELECT });
    return rows.map(toActionRow);
}

/** Champs exportables d'une sortie (12 §4, §4.2) : identifiants seulement. */
export const OUTPUT_KEYS = ['id', 'spaceId', 'threadId', 'peerId'] as const;

export interface RecordedOutput {
    id?: string;
    spaceId?: string;
    /** `message.send` / `message.edit` (12 §4.2) : salon du message. */
    threadId?: string;
    /** `dm.send` / `dm.edit` (12 §4.2) : interlocuteur de la conversation privée. */
    peerId?: string;
}

/** Sortie enregistrée lue défensivement : identifiants (chaînes) seulement. */
export function readOutput(raw: unknown): RecordedOutput | null {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    const out: RecordedOutput = {};
    for (const key of OUTPUT_KEYS) if (typeof rec[key] === 'string') out[key] = rec[key] as string;
    return Object.keys(out).length === 0 ? null : out;
}

// ---------------------------------------------------------------------------
// Vue (PlanView, 12 §12.1)
// ---------------------------------------------------------------------------

export interface PlanView {
    planId: string;
    sessionId: string;
    toolCallId: string;
    status: string;
    actionCount: number;
    /** PC69 : `{ "<n>": "<hex>" }` des actions `server.call`, pour que l'app les compare à ce qu'elle recalcule. */
    serverDigests: Record<string, string>;
    createdAt: string;
    expiresAt: string;
    decidedAt: string | null;
    devicePhases: number;
    agentPhases: number;
    claim: { deviceId: string; phase: number; expiresAt: string } | null;
    actions: Array<{
        n: number;
        executor: PlanExecutor;
        after: number[];
        level: number;
        ready: boolean;
        state: string;
        output: RecordedOutput | null;
        /** L00j (12 §10.7) : segment `td1:` rangé à la décision, `null` sinon ou après la clôture (comme `output`). */
        textDeclaration: string | null;
    }>;
    agentResults: Array<{ phase: number; value: string }>;
}

/** `serverDigests` stocké (JSON libre) → `{ n: hex }` ; toute entrée mal formée est ignorée. */
export function readServerDigests(raw: unknown): Record<string, string> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (typeof v === 'string' && /^[1-9][0-9]*$/.test(k)) out[k] = v;
    return out;
}

function readAgentResults(raw: unknown): Array<{ phase: number; value: string }> {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    return Object.entries(raw as Record<string, unknown>)
        .flatMap(([k, v]) => (typeof v === 'string' && /^[1-9][0-9]*$/.test(k) ? [{ phase: Number(k), value: v }] : []))
        .sort((a, b) => a.phase - b.phase);
}

/** « Prête » = acceptée, pending, dépendances `done` ET plan en cours (aucune action ne démarre ailleurs). */
export function buildPlanView(plan: PlanRow, actions: readonly ActionRow[], now: Date): PlanView {
    const byN = indexByN(actions);
    const levels = planLevels(actions);
    const open = RUNNING.includes(plan.status) && now.getTime() < plan.expiresAt.getTime();
    return {
        planId: plan.id,
        sessionId: plan.sessionId,
        toolCallId: plan.toolCallId,
        status: plan.status,
        actionCount: plan.actionCount,
        serverDigests: readServerDigests(plan.serverDigests),
        createdAt: plan.createdAt.toISOString(),
        expiresAt: plan.expiresAt.toISOString(),
        decidedAt: plan.decidedAt ? plan.decidedAt.toISOString() : null,
        devicePhases: plan.devicePhases,
        agentPhases: plan.agentPhases,
        claim: plan.claimDeviceId && plan.claimExpiresAt && plan.claimPhase !== null
            ? { deviceId: plan.claimDeviceId, phase: plan.claimPhase, expiresAt: plan.claimExpiresAt.toISOString() }
            : null,
        actions: actions.map((a) => ({
            n: a.n,
            executor: a.executor,
            after: [...a.after],
            level: levels.get(a.n) ?? 1,
            ready: open && isReady(a, byN),
            state: a.state,
            // PC56 : jamais de sortie après la clôture, quoi qu'il reste en base.
            output: isTerminalPlanStatus(plan.status) ? null : readOutput(a.output),
            textDeclaration: isTerminalPlanStatus(plan.status) ? null : (a.textDeclaration ?? null),
        })),
        agentResults: readAgentResults(plan.agentResults),
    };
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** Efface les liens objet ↔ action d'un plan (PC56). */
export async function purgePlanOutputs(db: Pick<PlanDb, 'aiActionPlanAction'>, planId: string): Promise<number> {
    const { count } = await db.aiActionPlanAction.updateMany({
        where: { planId, output: { not: Prisma.DbNull } },
        data: { output: Prisma.DbNull },
    });
    // Envoi réservé mais jamais finalisé : plus de rattachement possible une fois le plan clos.
    await db.aiActionPlanAction.updateMany({ where: { planId, pendingUploadId: { not: null } }, data: { pendingUploadId: null } });
    // Déclaration du texte d'un message autonome (L00j, PC94) : le temps du plan seulement (07 §10).
    const declarations = await db.aiActionPlanAction.updateMany({ where: { planId, textDeclaration: { not: null } }, data: { textDeclaration: null } });
    return count + declarations.count;
}

export async function recordPlanEvent(db: Pick<PlanDb, 'aiChatSessionEvent'>, sessionId: string, type: string, actor: 'api' | 'runtime', code: string): Promise<void> {
    await db.aiChatSessionEvent.create({ data: { sessionId, type, actor, code } });
}

/**
 * Arrêt d'un plan en cours (PC55, PC70) : plus aucune nouvelle action (`pending` → `skipped`), les `executing` vont à leur
 * terme, claim libéré, liens objet purgés, dépôt `stop:<planId>` dans la boîte (le runtime en tire le bilan). `false` si le plan
 * n'était plus `accepted`/`executing` (déjà arrêté ou clos par une transition concurrente) : rien n'est écrit.
 */
export async function stopRunningPlan(
    db: Pick<Db, 'aiActionPlan' | 'aiActionPlanAction' | 'aiChatSessionEvent' | 'aiChatInboxItem'>,
    sessionId: string,
    planId: string,
): Promise<boolean> {
    const upd = await db.aiActionPlan.updateMany({
        where: { id: planId, status: { in: [...RUNNING_PLAN_STATUSES] } },
        data: { status: 'stopped', claimDeviceId: null, claimPhase: null, claimExpiresAt: null },
    });
    if (upd.count !== 1) return false;
    await db.aiActionPlanAction.updateMany({ where: { planId, state: 'pending' }, data: { state: 'skipped' } });
    await purgePlanOutputs(db, planId);
    await db.aiChatInboxItem.createMany({
        data: [{ id: `stop:${planId}`, sessionId, kind: 'plan_decision', payload: JSON.stringify({ planId, decision: 'stop' }), source: 'api' }],
        skipDuplicates: true,
    });
    await recordPlanEvent(db, sessionId, 'plan_status', 'api', 'stopped');
    return true;
}

/**
 * Sortie du régime runtime (08 §3) : tout plan non terminal de la conversation (`proposed`, `accepted`, `executing`)
 * passe `stopped`, ses actions `pending` `skipped`, ses liens objet sont purgés. Les actions `executing` vont à leur terme.
 * Une nouvelle autorisation ne reprend donc jamais un plan de l'ancienne.
 */
export async function stopLivePlans(
    db: Pick<Db, 'aiActionPlan' | 'aiActionPlanAction' | 'aiChatSessionEvent'>,
    sessionId: string,
): Promise<number> {
    const plans = await db.aiActionPlan.findMany({ where: { sessionId, status: { in: [...LIVE_PLAN_STATUSES] } }, select: { id: true } });
    let stopped = 0;
    for (const { id } of plans) {
        const upd = await db.aiActionPlan.updateMany({
            where: { id, status: { in: [...LIVE_PLAN_STATUSES] } },
            data: { status: 'stopped', claimDeviceId: null, claimPhase: null, claimExpiresAt: null },
        });
        if (upd.count !== 1) continue;
        await db.aiActionPlanAction.updateMany({ where: { planId: id, state: 'pending' }, data: { state: 'skipped' } });
        await purgePlanOutputs(db, id);
        await recordPlanEvent(db, sessionId, 'plan_status', 'api', 'stopped');
        stopped++;
    }
    return stopped;
}

/** `pending` → `skipped` pour les dépendantes transitives de `roots` (PC54), quel que soit leur exécutant. */
export async function skipDependents(db: Pick<PlanDb, 'aiActionPlanAction'>, planId: string, roots: readonly number[]): Promise<number[]> {
    if (!roots.length) return [];
    const actions = await db.aiActionPlanAction.findMany({ where: { planId }, select: { n: true, after: true } });
    const dependents = [...transitiveDependents(roots, actions)];
    if (!dependents.length) return [];
    await db.aiActionPlanAction.updateMany({ where: { planId, n: { in: dependents }, state: 'pending' }, data: { state: 'skipped' } });
    return dependents;
}

/**
 * Abandons d'actions d'agent (12 §8.7, PC74) : seules les actions d'exécutant `agent`, acceptées et `pending` passent à
 * l'état donné (`failed` ou `unknown_outcome`), jamais à `done`. Tout autre `n` (`executing`, final, `skipped`,
 * d'appareil, non accepté) est ignoré sans erreur : le rejeu est idempotent. La cascade PC54 suit. Rend les `n` changés.
 */
export async function abandonAgentActions(
    db: Pick<PlanDb, 'aiActionPlanAction'>,
    planId: string,
    abandoned: ReadonlyArray<{ n: number; state: 'failed' | 'unknown_outcome' }>,
): Promise<number[]> {
    const changed: number[] = [];
    for (const { n, state } of [...abandoned].sort((a, b) => a.n - b.n)) {
        const { count } = await db.aiActionPlanAction.updateMany({
            where: { planId, n, executor: 'agent', accepted: true, state: 'pending' },
            data: { state },
        });
        if (count === 1) changed.push(n);
    }
    await skipDependents(db, planId, changed);
    return changed;
}

/** Une transition d'action : `updateMany` conditionné à l'état lu. `true` si elle a eu lieu. */
export async function transitionAction(
    db: Pick<PlanDb, 'aiActionPlanAction'>,
    planId: string,
    n: number,
    from: ActionState,
    to: ActionState,
    extra: { output?: RecordedOutput | null } = {},
): Promise<boolean> {
    const { count } = await db.aiActionPlanAction.updateMany({
        where: { planId, n, state: from },
        data: { state: to, ...(extra.output ? { output: extra.output as Prisma.InputJsonValue } : {}) },
    });
    return count === 1;
}

/**
 * Recalcule le statut d'un plan en cours (12 §7.1), dans la transaction de la transition qui le justifie :
 *   - à `expiresAt` : plus aucune action ne démarre, les `pending` passent `skipped` (les `executing` vont à
 *     leur terme) ;
 *   - quand il ne reste ni `pending` ni `executing` : `failed`, `interrupted` ou `done` (`expired` si
 *     l'échéance est passée) ; les liens objet ↔ action sont alors purgés (PC56).
 * `updateMany` conditionné au statut lu : deux fins simultanées ne perdent rien. Rend le statut final.
 */
export async function settlePlan(db: PlanDb, planId: string, now: Date): Promise<{ status: string; closed: boolean }> {
    const plan = await db.aiActionPlan.findUnique({ where: { id: planId }, select: { status: true, expiresAt: true, sessionId: true } });
    if (!plan) return { status: 'missing', closed: false };
    if (!RUNNING.includes(plan.status)) {
        // Terminal ou proposé : jamais de lien objet après la clôture, même si une action en cours l'a posé après coup.
        if (isTerminalPlanStatus(plan.status)) await purgePlanOutputs(db, planId);
        return { status: plan.status, closed: isTerminalPlanStatus(plan.status) };
    }
    const expired = now.getTime() >= plan.expiresAt.getTime();
    if (expired) {
        await db.aiActionPlanAction.updateMany({ where: { planId, state: 'pending' }, data: { state: 'skipped' } });
    }
    const actions = await loadActions(db, planId);
    const fin = finishedStatus(actions);
    if (!fin) return { status: plan.status, closed: false };
    const next: PlanStatus = expired ? 'expired' : fin;
    const { count } = await db.aiActionPlan.updateMany({ where: { id: planId, status: { in: [...RUNNING_PLAN_STATUSES] } }, data: { status: next } });
    if (count === 1) {
        await purgePlanOutputs(db, planId);
        await recordPlanEvent(db, plan.sessionId, 'plan_status', 'api', next);
        return { status: next, closed: true };
    }
    const after = await db.aiActionPlan.findUnique({ where: { id: planId }, select: { status: true } });
    return { status: after?.status ?? next, closed: true };
}

/**
 * Claim perdu (12 §8.2) : les actions d'appareil `executing` passent `unknown_outcome` (dépendantes
 * `skipped`), le claim est libéré. `true` si un claim expiré a été traité.
 */
export async function releaseExpiredClaim(db: PlanDb, plan: Pick<PlanRow, 'id' | 'claimDeviceId' | 'claimExpiresAt'>, now: Date): Promise<boolean> {
    if (!plan.claimDeviceId || !plan.claimExpiresAt || plan.claimExpiresAt.getTime() > now.getTime()) return false;
    const freed = await db.aiActionPlan.updateMany({
        where: { id: plan.id, claimDeviceId: plan.claimDeviceId, claimExpiresAt: { lte: now } },
        data: { claimDeviceId: null, claimPhase: null, claimExpiresAt: null },
    });
    if (freed.count !== 1) return false;
    const actions = await loadActions(db, plan.id);
    const lost = actions.filter((a) => a.executor === 'device' && a.state === 'executing').map((a) => a.n);
    for (const n of lost) await transitionAction(db, plan.id, n, 'executing', 'unknown_outcome');
    await skipDependents(db, plan.id, lost);
    await settlePlan(db, plan.id, now);
    return true;
}

export const isRunningPlan = (status: string): boolean => RUNNING.includes(status);

/** Une action d'agent est-elle prête ou en cours ? (`agent-result` refusé, 12 §12.2). */
export function agentBusy(actions: readonly ActionRow[]): boolean {
    const byN = indexByN(actions);
    return actions.some((a) => a.executor === 'agent' && (a.state === 'executing' || isReady(a, byN)));
}

export function deviceBusy(actions: readonly ActionRow[]): boolean {
    const byN = indexByN(actions);
    return actions.some((a) => a.executor === 'device' && (a.state === 'executing' || isReady(a, byN)));
}

// ---------------------------------------------------------------------------
// Plan vivant d'une conversation (PC55)
// ---------------------------------------------------------------------------

/** Un plan accepté ou en cours existe : un message de l'utilisateur ne change pas l'état de la conversation. */
export async function hasRunningPlan(db: Pick<PlanDb, 'aiActionPlan'>, sessionId: string): Promise<boolean> {
    const p = await db.aiActionPlan.findFirst({ where: { sessionId, status: { in: [...RUNNING_PLAN_STATUSES] } }, select: { id: true } });
    return !!p;
}

/**
 * Message reçu AVANT la décision : le message remplace le plan (`rejected`, 12 §7.1, §8.6). Les actions passent
 * `skipped`, l'événement `plan_status` est journalisé. `true` si un plan `proposed` a été rejeté.
 */
export async function rejectProposedPlanOnMessage(db: PlanDb, sessionId: string): Promise<boolean> {
    const plan = await db.aiActionPlan.findFirst({ where: { sessionId, status: 'proposed' }, select: { id: true } });
    if (!plan) return false;
    const { count } = await db.aiActionPlan.updateMany({ where: { id: plan.id, status: 'proposed' }, data: { status: 'rejected' } });
    if (count !== 1) return false;
    await db.aiActionPlanAction.updateMany({ where: { planId: plan.id, state: 'pending' }, data: { state: 'skipped' } });
    await purgePlanOutputs(db, plan.id);
    await recordPlanEvent(db, sessionId, 'plan_status', 'api', 'rejected');
    return true;
}

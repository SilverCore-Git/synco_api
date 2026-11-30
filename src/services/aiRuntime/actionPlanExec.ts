import { Prisma } from '@prisma/client';
import { ARGS_REF, checkServerCall, indexByN, isReady, type ActionState } from './actionPlanGraph.js';
import {
    PLAN_SELECT,
    RUNNING_PLAN_STATUSES,
    isRunningPlan,
    loadActions,
    readOutput,
    type ActionRow,
    recordPlanEvent,
    settlePlan,
    skipDependents,
    transitionAction,
    type PlanRow,
    OUTPUT_KEYS,
    type RecordedOutput,
} from './actionPlanState.js';
import type { PlanRef } from './actionPlanSchemas.js';
import { AbortTx, err, errorTag, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { ID_PATTERN } from './conversationValidation.js';
import { parseTextDeclaration, targetDigest } from './textDeclaration.js';
import type { L03ErrorCode } from './conversationResult.js';

/**
 * Exécution des actions d'agent et enregistrement des sorties (synco_ai_runtime/docs/plan/12 §8.4, §8.5).
 *
 * VERROU `action_not_accepted` (PC38, PC47) : un appel du runtime à `POST …/tools/:name/execute` (outil dont la
 * politique effective est `ask`) ou à `POST /e2ee/threads` (quand celle de `create_thread` est `ask`) doit porter
 * `plan: { planId, n }`. Contrôles, dans l'ordre de la spec :
 *   1. plan de CETTE conversation, de l'utilisateur, de l'org, de CETTE autorisation et du runtime signataire, sinon 403
 *      `action_not_accepted` (un retour en local puis une nouvelle autorisation ne reprend pas les actions acceptées) ;
 *   2. statut `accepted`/`executing` avec décision écrite par la route utilisateur (`decidedAt`) : sinon
 *      `action_not_accepted` (jamais décidé) ou 409 `plan_not_executing` (clos, arrêté, expiré, `expiresAt` passé) ;
 *   3. action `n` acceptée (sinon 403), `pending` (sinon 409 `action_state_conflict`), d'exécutant `agent` et
 *      prête (sinon 409 `plan_phase_mismatch`) ;
 *   4. `server.call` : condensat de l'appel REÇU = `serverDigests[n]`, `refs` = sorties ENREGISTRÉES PAR L'API ;
 *   5. `thread.create` : aucun condensat (il n'existe que pour `server.call`) ; l'action doit seulement être
 *      acceptée et prête (risque accepté PC57 : `refs` non recontrôlées) ;
 *   6. `message.send`, `message.edit`, `thread.add_members` d'exécutant agent (L15-rt) : condensat de la CIBLE annoncée
 *      (`SHA-256(JCS({ kind, target, argsRefs }))`) = `serverDigests[n]`, `refs` = sorties ENREGISTRÉES, puis
 *      `target ∪ refs` ÉGALE la cible réelle de la requête (chemin, `replyToId`, ensemble des `userIds`) ; enfin le
 *      contrôle propre de la route (`td` de l'`iv` = déclaration rangée), toujours AVANT toute écriture.
 * UNE SEULE exécution par `(planId, n)` : l'entrée en `executing` est un `updateMany` conditionné à `pending`.
 */

export type ActionKind = 'server_call' | 'thread_create' | 'file_create' | 'targeted';

/** Kinds ciblés exécutés par le runtime (12 §4.2). */
export type TargetedKind = 'message.send' | 'message.edit' | 'thread.add_members';

export interface TargetedCall {
    kind: TargetedKind;
    /** Cible annoncée, NON résolue (sans les champs venus par `argsRefs`). */
    target: Readonly<Record<string, string | readonly string[]>>;
    argsRefs?: Readonly<Record<string, string>>;
    refs?: Readonly<Record<string, string>>;
    /** Cible RÉELLE de la requête (chemin, `replyToId`, `userIds` triés sans doublon). */
    routeTarget: Readonly<Record<string, string | readonly string[]>>;
    /** Contrôle propre de la route sur l'action verrouillée (`td` de l'`iv`), avant l'entrée en `executing`. */
    check?: (action: ActionRow) => 'ok' | L03ErrorCode;
}

/** `userIds` comparés comme ensembles (12 §8.4 point 6) ; le reste chaîne pour chaîne. */
function sameTarget(a: Readonly<Record<string, string | readonly string[]>>, b: Readonly<Record<string, string | readonly string[]>>): boolean {
    const norm = (v: string | readonly string[]) => (typeof v === 'string' ? v : JSON.stringify([...new Set(v)].sort()));
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && norm(a[k]!) === norm(b[k]!));
}

/**
 * L'action rangée est-elle du kind de la route ? `message.send` / `message.edit` : déclaration rangée lisible de ce
 * kind ; autre kind ciblé : aucune déclaration rangée.
 */
export function targetedKindMatches(kind: TargetedKind, storedTextDeclaration: string | null): boolean {
    if (kind === 'message.send' || kind === 'message.edit') {
        return storedTextDeclaration !== null && parseTextDeclaration(storedTextDeclaration)?.kind === kind;
    }
    return storedTextDeclaration === null;
}

/** Point 6 du verrou : condensat de la cible annoncée, `refs` = sorties enregistrées, `target ∪ refs` = cible réelle. */
export function checkTargetedCall(expectedDigest: string | undefined, call: TargetedCall, actions: readonly ActionRow[], after: readonly number[]): boolean {
    if (expectedDigest === undefined || targetDigest(call.kind, call.target, call.argsRefs) !== expectedDigest) return false;
    const argsRefs = call.argsRefs ?? {};
    const refs = call.refs ?? {};
    if (Object.keys(refs).length !== Object.keys(argsRefs).length) return false;
    const effective: Record<string, string | readonly string[]> = { ...call.target };
    for (const [field, target] of Object.entries(argsRefs)) {
        const match = ARGS_REF.exec(target);
        const given = refs[field];
        if (!match || typeof given !== 'string' || Object.prototype.hasOwnProperty.call(call.target, field)) return false;
        const m = Number(match[1]);
        const exported = match[2] as 'id' | 'spaceId' | 'threadId' | 'peerId';
        if (!after.includes(m)) return false;
        const source = actions.find((a) => a.n === m);
        const recorded = source && source.state === 'done' ? readOutput(source.output)?.[exported] : undefined;
        if (recorded !== given) return false;
        effective[field] = given;
    }
    return sameTarget(effective, call.routeTarget);
}

export interface ServerCallInput {
    tool: string;
    args: Record<string, unknown>;
    argsRefs?: Record<string, string>;
    refs?: Record<string, string>;
}

export interface LockedAction {
    plan: PlanRow;
    n: number;
    /** `args` ∪ `refs` pour un `server.call` ; vide pour `thread.create`. */
    effectiveArgs: Record<string, unknown>;
}

const OUTPUT_ID = (v: unknown): v is string => typeof v === 'string' && ID_PATTERN.test(v);

/**
 * Vérifie le verrou (sans rien écrire) puis fait entrer l'action en `executing` (`updateMany` conditionné à
 * `pending` : une seconde tentative reçoit `action_state_conflict`). `scope` vient de l'autorisation.
 */
export async function beginAgentAction(
    ctx: ServiceCtx,
    scope: { sessionId: string; userId: string; orgId: string; authId: string; runtimeId: string },
    ref: PlanRef,
    kind: ActionKind,
    call?: ServerCallInput,
    targeted?: TargetedCall,
): Promise<Result<LockedAction>> {
    // 1. Plan de cette conversation, de cet utilisateur, de cette org, proposé sous CETTE autorisation et par CE runtime.
    const plan = await ctx.db.aiActionPlan.findFirst({
        where: { id: ref.planId, sessionId: scope.sessionId, userId: scope.userId, orgId: scope.orgId, authId: scope.authId, runtimeId: scope.runtimeId },
        select: PLAN_SELECT,
    });
    if (!plan) return err('action_not_accepted');
    // 2. Décision écrite par la route utilisateur, plan en cours, échéance non dépassée.
    if (plan.status === 'proposed' || plan.status === 'rejected' || plan.decidedAt === null) return err('action_not_accepted');
    if (!isRunningPlan(plan.status) || plan.expiresAt.getTime() <= ctx.now.getTime()) return err('plan_not_executing');

    const actions = await loadActions(ctx.db, plan.id);
    const action = actions.find((a) => a.n === ref.n);
    // 3. Acceptée, pending, d'exécutant agent, prête.
    if (!action || !action.accepted) return err('action_not_accepted');
    if (action.state !== 'pending') return err('action_state_conflict');
    if (action.executor !== 'agent' || !isReady(action, indexByN(actions))) return err('plan_phase_mismatch');

    const digests = typeof plan.serverDigests === 'object' && plan.serverDigests !== null ? (plan.serverDigests as Record<string, unknown>) : {};
    const digest = typeof digests[String(ref.n)] === 'string' ? (digests[String(ref.n)] as string) : undefined;
    let effectiveArgs: Record<string, unknown> = {};
    if (kind === 'server_call') {
        if (!call) return err('action_not_accepted');
        // 4. Condensat de l'appel reçu, puis chaque `ref` contre la sortie enregistrée par l'API.
        const checked = checkServerCall({
            expectedDigest: digest,
            after: action.after,
            states: new Map(actions.map((a) => [a.n, a.state])),
            outputs: new Map(actions.map((a) => [a.n, readOutput(a.output)])),
            call,
        });
        if (!checked.ok) return err('action_not_accepted');
        effectiveArgs = checked.effectiveArgs;
    } else if (kind === 'targeted') {
        // 6. Cible engagée par le condensat, cible réelle de la requête, puis contrôle de la route (td).
        if (!targeted || !checkTargetedCall(digest, targeted, actions, action.after)) return err('action_not_accepted');
        // Kind de l'action rangée = kind de la route (relecture M6), explicitement, en plus du condensat : une action
        // de message porte la déclaration de SON kind, toute autre action ciblée n'en porte aucune.
        if (!targetedKindMatches(targeted.kind, action.textDeclaration)) return err('action_not_accepted');
        const own = targeted.check ? targeted.check(action) : 'ok';
        if (own !== 'ok') return err(own);
    } else if (digest !== undefined) {
        // 5. Une action qui porte un condensat est un `server.call` (ou une action ciblée) : elle ne se joue pas par la
        // création de salon.
        return err('action_not_accepted');
    }

    try {
        await ctx.db.$transaction(async (tx) => {
            if (!(await transitionAction(tx, plan.id, ref.n, 'pending', 'executing'))) throw new AbortTx('action_state_conflict');
            await tx.aiActionPlan.updateMany({ where: { id: plan.id, status: 'accepted' }, data: { status: 'executing' } });
        });
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        throw e;
    }
    return ok({ plan, n: ref.n, effectiveArgs });
}

/**
 * Clôt une action d'agent : `executing` → `done` / `failed` / `unknown_outcome`, sortie enregistrée (identifiant seulement,
 * `data.id` d'un `server.call` ou `id` + `spaceId` du salon créé), dépendantes `skipped` en cas d'échec (PC54), statut du
 * plan recalculé dans la même transaction, journal `plan_action` sans identifiant d'objet (12 §10.5).
 */
export async function finishAgentAction(
    ctx: ServiceCtx,
    locked: Pick<LockedAction, 'plan' | 'n'>,
    outcome: { state: Extract<ActionState, 'done' | 'failed' | 'unknown_outcome'>; output?: RecordedOutput | null },
): Promise<void> {
    const { plan, n } = locked;
    await ctx.db.$transaction(async (tx) => {
        const output = outcome.state === 'done' ? sanitizeOutput(outcome.output) : null;
        if (!(await transitionAction(tx, plan.id, n, 'executing', outcome.state, { output }))) return;
        if (outcome.state !== 'done') await skipDependents(tx, plan.id, [n]);
        await recordPlanEvent(tx, plan.sessionId, 'plan_action', 'runtime', `${plan.id}.${n}`);
        await settlePlan(tx, plan.id, ctx.now);
    });
}

/** Identifiants seulement (ID_PATTERN) : jamais de valeur libre dans le lien objet ↔ action (PC56). */
function sanitizeOutput(output: RecordedOutput | null | undefined): RecordedOutput | null {
    if (!output) return null;
    const out: RecordedOutput = {};
    for (const key of OUTPUT_KEYS) {
        const value = output[key];
        if (OUTPUT_ID(value)) out[key] = value;
    }
    return Object.keys(out).length === 0 ? null : out;
}

// ---------------------------------------------------------------------------
// Sortie d'une action d'appareil (en-tête X-Synco-Plan, 12 §8.5)
// ---------------------------------------------------------------------------

/**
 * Appelée par les routes normales de création (catégorie, salon, dossier, fichier texte) avec l'en-tête
 * `X-Synco-Plan: <planId>/<n>`, APRÈS la création de l'objet. Enregistre `{ id, spaceId }` quand l'action `n` est
 * `executing`, d'exécutant `device`, dans un plan de CET utilisateur sous claim valide ; une seule fois
 * (`updateMany` conditionné à une sortie vide). Une seconde création sous le même en-tête aboutit normalement mais
 * n'est pas enregistrée : journal `plan_duplicate_create` (`<planId>.<n>`), SANS identifiant d'objet.
 *
 * L'objet doit être de l'org du plan (`orgId` donnée par la route, sinon celle de l'espace de `output.spaceId`) et la
 * conversation du plan encore en régime runtime, de cet utilisateur et de cette org : un en-tête ne rattache jamais un
 * objet d'une autre org à un plan.
 *
 * N'altère jamais la réponse de la route : aucun refus, aucun droit changé ; toute erreur est journalisée et avalée.
 */
export async function recordDevicePlanOutput(
    ctx: ServiceCtx,
    userId: string,
    ref: PlanRef,
    output: RecordedOutput,
    orgId?: string,
): Promise<void> {
    try {
        await writeDeviceOutput(ctx, userId, ref, output, orgId, { claimRequired: true, field: 'output' });
    } catch (error) {
        console.error('[aiRuntime] sortie du plan non enregistrée:', errorTag(error));
    }
}

/**
 * Envoi CDN d'une action d'appareil (`POST /api/cdn/uploads` avec `X-Synco-Plan`) : à l'OUVERTURE, seul l'identifiant du
 * fichier à venir est réservé sur l'action (`pendingUploadId`, une fois) ; aucune sortie n'est enregistrée. Un envoi
 * abandonné ou refusé ne laisse donc aucun lien. Mêmes contrôles que `recordDevicePlanOutput`.
 */
export async function reserveDevicePlanUpload(
    ctx: ServiceCtx,
    userId: string,
    ref: PlanRef,
    output: RecordedOutput,
    orgId?: string,
): Promise<void> {
    try {
        await writeDeviceOutput(ctx, userId, ref, output, orgId, { claimRequired: true, field: 'pendingUploadId' });
    } catch (error) {
        console.error('[aiRuntime] envoi du plan non réservé:', errorTag(error));
    }
}

/**
 * FINALISATION de l'envoi (le CDN a écrit le blob, le fichier existe) : si une action `executing` du plan de l'utilisateur
 * avait réservé ce `fileId`, la sortie `{ id, spaceId }` est enregistrée maintenant. Le claim n'est plus exigé (l'envoi a pu
 * durer plus que lui : un claim expiré a déjà fait passer l'action `unknown_outcome`, ce qui l'exclut ici).
 */
export async function recordDevicePlanUpload(ctx: ServiceCtx, userId: string, output: RecordedOutput, orgId?: string): Promise<void> {
    try {
        if (!OUTPUT_ID(output.id)) return;
        const action = await ctx.db.aiActionPlanAction.findFirst({
            where: { pendingUploadId: output.id, state: 'executing', executor: 'device' },
            select: { planId: true, n: true },
        });
        if (!action) return;
        await writeDeviceOutput(ctx, userId, { planId: action.planId, n: action.n }, output, orgId, { claimRequired: false, field: 'output' });
    } catch (error) {
        console.error('[aiRuntime] envoi du plan non enregistré:', errorTag(error));
    }
}

async function writeDeviceOutput(
    ctx: ServiceCtx,
    userId: string,
    ref: PlanRef,
    output: RecordedOutput,
    orgId: string | undefined,
    opts: { claimRequired: boolean; field: 'output' | 'pendingUploadId' },
): Promise<void> {
    const objectOrgId = orgId ?? (output.spaceId ? (await ctx.db.workSpace.findUnique({ where: { id: output.spaceId }, select: { orgId: true } }))?.orgId : undefined);
    if (!objectOrgId) return;
    const plan = await ctx.db.aiActionPlan.findFirst({ where: { id: ref.planId, userId, orgId: objectOrgId }, select: PLAN_SELECT });
    if (!plan || !isRunningPlan(plan.status)) return;
    const session = await ctx.db.aiChatSession.findFirst({ where: { id: plan.sessionId, userId, orgId: objectOrgId, regime: 'runtime' }, select: { id: true } });
    if (!session) return;
    const claimValid = plan.claimDeviceId !== null && plan.claimExpiresAt !== null && plan.claimExpiresAt.getTime() > ctx.now.getTime();
    if (opts.claimRequired && !claimValid) return;
    const action = await ctx.db.aiActionPlanAction.findFirst({
        where: { planId: plan.id, n: ref.n },
        select: { executor: true, state: true, output: true },
    });
    if (!action || action.executor !== 'device' || action.state !== 'executing') return;
    const clean = sanitizeOutput(output);
    if (!clean) return;
    // Statut du plan dans la condition : un plan clos entre la lecture et l'écriture ne reçoit jamais de lien (PC56).
    const base = { planId: plan.id, n: ref.n, state: 'executing', executor: 'device', plan: { status: { in: [...RUNNING_PLAN_STATUSES] } } } satisfies Prisma.AiActionPlanActionWhereInput;
    if (opts.field === 'pendingUploadId') {
        if (!clean.id) return;
        await ctx.db.aiActionPlanAction.updateMany({
            where: { ...base, output: { equals: Prisma.DbNull }, pendingUploadId: null },
            data: { pendingUploadId: clean.id },
        });
        return;
    }
    const { count } = await ctx.db.aiActionPlanAction.updateMany({
        where: { ...base, output: { equals: Prisma.DbNull } },
        data: { output: clean as Prisma.InputJsonValue },
    });
    if (count === 0) {
        // Doublon seulement si une sortie existe déjà ; un plan clos entre-temps n'est pas une seconde création.
        const now = await ctx.db.aiActionPlanAction.findFirst({ where: { planId: plan.id, n: ref.n }, select: { output: true } });
        if (readOutput(now?.output) !== null) await recordPlanEvent(ctx.db, plan.sessionId, 'plan_duplicate_create', 'api', `${plan.id}.${ref.n}`);
    }
}

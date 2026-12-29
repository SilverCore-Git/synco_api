import type { Db } from './conversationDeps.js';
import type { ServiceCtx } from './conversationResult.js';
import { AUTONOMY_WITHDRAWN } from './featurePolicyContract.js';
import { errorTag } from './conversationResult.js';

/**
 * Retrait du mode autonome (synco_ai_runtime/docs/plan/12 §11.4, PC40, PC45), à appeler DANS la transaction de
 * l'écriture qui le provoque (changement de mode, retrait de membres, `DELETE` de l'opt-in) :
 *
 *   1. opt-in supprimés (sauf pour le `DELETE` de l'opt-in lui-même, déjà fait par l'appelant) ;
 *   2. délégations actives `mode = auto` (mandat v2) → `revoked`, raison `autonomy_withdrawn`, entrées supprimées ;
 *   3. conversations en régime runtime : les autorisations de session NE sont PAS révoquées (exemptées de
 *      `sweepOrphanAuthorizations` tant que la conversation est en pause) ; `queued` / `running` →
 *      `awaiting_key`, `awaitingKey = "delegation:<runtimeId>"` ; les autres états sont inchangés ;
 *   4. lignes `AiFeaturePolicyEvent` `revoked` (une par personne touchée).
 *
 * Tout est fait par requêtes d'ensemble (aucune boucle de requêtes par membre). Ce qui ne peut pas être annulé
 * (notification du runtime, ligne de la liste des notifications, socket) est renvoyé dans `WithdrawalEffects` et
 * ne s'exécute QU'APRÈS la validation de la transaction (`runWithdrawalEffects`).
 */

export type WithdrawalDb = Pick<
    Db,
    'aiFeatureOptIn' | 'aiFeaturePolicyEvent' | 'aiRuntimeDelegation' | 'aiRuntimeDelegationEntry' | 'aiSessionAuthorization' | 'aiChatSession' | 'aiChatSessionEvent'
>;

export interface WithdrawalEffects {
    /** Délégations révoquées (le runtime reçoit `delegation.revoked`). */
    delegations: Array<{ id: string; userId: string; runtimeId: string }>;
    /** Conversations mises en pause (l'app reçoit `ai:session-status`). */
    pausedSessions: Array<{ id: string; userId: string; orgId: string }>;
    /** Personnes touchées (opt-in retiré ou délégation révoquée) : notifiées sauf l'auteur d'un `DELETE` personnel. */
    affectedUserIds: string[];
}

export const EMPTY_WITHDRAWAL: WithdrawalEffects = { delegations: [], pausedSessions: [], affectedUserIds: [] };

export interface WithdrawalScope {
    /** Absent : toute l'org (passage à `none` ou `list`). Présent : ces utilisateurs seulement (≤ 100 par requête). */
    userIds?: readonly string[];
    /** Toute l'org SAUF ces identifiants (≤ 1 000, la nouvelle liste) : le passage `all` → `list` ne retire que les exclus. */
    exceptUserIds?: readonly string[];
    /** Supprimer aussi les `AiFeatureOptIn` (faux pour le `DELETE` de l'opt-in, déjà supprimé par l'appelant). */
    removeOptIns: boolean;
}

/** Lots de 100 identifiants pour les requêtes `in` (jamais de liste non bornée). */
function* chunksOf(ids: readonly string[], size = 100): Generator<string[]> {
    for (let i = 0; i < ids.length; i += size) yield ids.slice(i, i + size);
}

export async function withdrawAutonomy(
    tx: WithdrawalDb,
    now: Date,
    orgId: string,
    actorId: string,
    scope: WithdrawalScope,
): Promise<WithdrawalEffects> {
    const feature = 'autonomous_mode';
    const userFilter = scope.userIds
        ? { userId: { in: [...scope.userIds] } }
        : scope.exceptUserIds ? { userId: { notIn: [...scope.exceptUserIds] } } : {};
    const affected = new Set<string>();

    // Filtres d'ensemble sur { orgId, feature } (ou la liste ≤ 100 de `scope.userIds`) : jamais de `in` sur des identifiants lus.
    if (scope.removeOptIns) {
        const where = { orgId, feature, ...userFilter };
        const optIns = await tx.aiFeatureOptIn.findMany({ where, select: { userId: true } });
        await tx.aiFeatureOptIn.deleteMany({ where });
        for (const o of optIns) affected.add(o.userId);
    }

    // Délégations `auto` actives : lecture puis `updateMany` sur le MÊME filtre (même transaction).
    const autoWhere = { orgId, status: 'active', mandateVersion: { gte: 2 }, mode: 'auto', ...userFilter };
    const delegations: WithdrawalEffects['delegations'] = await tx.aiRuntimeDelegation.findMany({
        where: autoWhere,
        select: { id: true, userId: true, runtimeId: true },
    });
    await tx.aiRuntimeDelegation.updateMany({
        where: autoWhere,
        data: { status: 'revoked', activeKey: null, revokedAt: now, revokedReason: AUTONOMY_WITHDRAWN },
    });
    for (const ids of chunksOf(delegations.map((d) => d.id))) {
        await tx.aiRuntimeDelegationEntry.deleteMany({ where: { delegationId: { in: ids } } });
    }
    for (const d of delegations) affected.add(d.userId);

    // Conversations : mises en pause, autorisations gardées.
    const pausedSessions: WithdrawalEffects['pausedSessions'] = [];
    if (delegations.length) {
        const auths: Array<{ sessionId: string; runtimeId: string }> = [];
        for (const ids of chunksOf(delegations.map((d) => d.id))) {
            auths.push(...await tx.aiSessionAuthorization.findMany({
                where: { delegationId: { in: ids }, revokedAt: null, activeSessionId: { not: null } },
                select: { sessionId: true, runtimeId: true },
            }));
        }
        const runtimeOf = new Map(auths.map((a) => [a.sessionId, a.runtimeId]));
        if (auths.length) {
            const running: Array<{ id: string; userId: string; orgId: string; status: string }> = [];
            for (const ids of chunksOf(auths.map((a) => a.sessionId))) {
                running.push(...await tx.aiChatSession.findMany({
                    where: { id: { in: ids }, regime: 'runtime', status: { in: ['queued', 'running'] } },
                    select: { id: true, userId: true, orgId: true, status: true },
                }));
            }
            const byRuntime = new Map<string, typeof running>();
            for (const s of running) {
                const runtimeId = runtimeOf.get(s.id);
                if (!runtimeId) continue;
                byRuntime.set(runtimeId, [...(byRuntime.get(runtimeId) ?? []), s]);
            }
            const events: Array<{ sessionId: string; type: string; actor: string; fromState: string; toState: string; code: string }> = [];
            for (const [runtimeId, sessions] of byRuntime) {
                const key = `delegation:${runtimeId}`;
                const movedIds = new Set<string>();
                for (const ids of chunksOf(sessions.map((s) => s.id))) {
                    await tx.aiChatSession.updateMany({
                        where: { id: { in: ids }, regime: 'runtime', status: { in: ['queued', 'running'] } },
                        data: { status: 'awaiting_key', awaitingKey: key, statusChangedAt: now },
                    });
                    const moved = await tx.aiChatSession.findMany({
                        where: { id: { in: ids }, status: 'awaiting_key', awaitingKey: key, statusChangedAt: now },
                        select: { id: true },
                    });
                    for (const m of moved) movedIds.add(m.id);
                }
                for (const s of sessions) {
                    if (!movedIds.has(s.id)) continue;
                    pausedSessions.push({ id: s.id, userId: s.userId, orgId: s.orgId });
                    events.push({ sessionId: s.id, type: 'status', actor: 'api', fromState: s.status, toState: 'awaiting_key', code: AUTONOMY_WITHDRAWN });
                }
            }
            if (events.length) await tx.aiChatSessionEvent.createMany({ data: events });
        }
    }

    const affectedUserIds = [...affected];
    if (affectedUserIds.length) {
        await tx.aiFeaturePolicyEvent.createMany({
            data: affectedUserIds.map((userId) => ({ orgId, feature, type: 'revoked', actorId, userId })),
        });
    }
    return { delegations, pausedSessions, affectedUserIds };
}

/**
 * Effets externes du retrait, APRÈS la validation de la transaction : `delegation.revoked` au runtime,
 * `ai:session-status` aux conversations en pause, notification `AI_AUTONOMY_WITHDRAWN` (sauf `skipNotify` :
 * `DELETE` fait par l'utilisateur lui-même). Ne lève jamais : l'écriture est faite, la maintenance rattrape.
 */
export async function runWithdrawalEffects(
    ctx: ServiceCtx,
    orgId: string,
    effects: WithdrawalEffects,
    options: { skipNotify?: boolean } = {},
): Promise<void> {
    for (const d of effects.delegations) {
        try {
            await ctx.deps.notifyRuntime(d.runtimeId, { type: 'delegation.revoked', userId: d.userId, delegationId: d.id, reason: AUTONOMY_WITHDRAWN });
        } catch (error) {
            console.error('[aiRuntime] delegation.revoked non émis:', errorTag(error));
        }
    }
    for (const s of effects.pausedSessions) {
        try {
            await ctx.deps.emitSessionStatus(s.userId, { orgId: s.orgId, sessionId: s.id, status: 'awaiting_key', lastErrorCode: null, regime: 'runtime' });
        } catch (error) {
            console.error('[aiRuntime] statut de conversation non émis:', errorTag(error));
        }
    }
    if (options.skipNotify) return;
    for (const userId of effects.affectedUserIds) {
        try {
            await ctx.deps.sendPush(userId, 'AI_AUTONOMY_WITHDRAWN', { orgId });
        } catch (error) {
            console.error('[aiRuntime] notification de retrait non envoyée:', errorTag(error));
        }
    }
}

// ---------------------------------------------------------------------------
// Retrait de l'accès web (L00i, 12 §11.4)
// ---------------------------------------------------------------------------

/** Personnes dont l'accès web vient d'être retiré (opt-in supprimé) : trame `feature.revoked` à chacune. */
export interface WebAccessWithdrawal {
    userIds: string[];
}

export const EMPTY_WEB_WITHDRAWAL: WebAccessWithdrawal = { userIds: [] };

/**
 * Retrait de `web_access`, DANS la transaction de l'écriture qui le provoque : opt-in supprimés (sauf `DELETE` de
 * l'opt-in lui-même, fait par l'appelant), lignes `AiFeaturePolicyEvent` `revoked`. Aucune délégation ni
 * conversation n'est touchée. Seules les personnes qui l'avaient activé perdent un accès effectif : ce sont elles
 * que vise la trame `feature.revoked` (les autres n'avaient pas de socket `web`).
 */
export async function withdrawWebAccess(
    tx: Pick<WithdrawalDb, 'aiFeatureOptIn' | 'aiFeaturePolicyEvent'>,
    orgId: string,
    actorId: string,
    scope: Omit<WithdrawalScope, 'removeOptIns'>,
): Promise<WebAccessWithdrawal> {
    const feature = 'web_access';
    const userFilter = scope.userIds
        ? { userId: { in: [...scope.userIds] } }
        : scope.exceptUserIds ? { userId: { notIn: [...scope.exceptUserIds] } } : {};
    const where = { orgId, feature, ...userFilter };
    const optIns = await tx.aiFeatureOptIn.findMany({ where, select: { userId: true } });
    if (!optIns.length) return EMPTY_WEB_WITHDRAWAL;
    await tx.aiFeatureOptIn.deleteMany({ where });
    const userIds = [...new Set(optIns.map((o) => o.userId))];
    await tx.aiFeaturePolicyEvent.createMany({ data: userIds.map((userId) => ({ orgId, feature, type: 'revoked', actorId, userId })) });
    return { userIds };
}

/**
 * Effets du retrait de l'accès web, APRÈS la validation : `feature.revoked { userId, feature: "web_access" }` au
 * runtime actif de l'org (le superviseur ferme le socket `web` des workers de la personne), puis notification
 * `AI_WEB_ACCESS_WITHDRAWN` (sauf `skipNotify` : `DELETE` fait par l'utilisateur lui-même). Ne lève jamais.
 */
export async function runWebAccessEffects(
    ctx: ServiceCtx,
    orgId: string,
    withdrawal: WebAccessWithdrawal,
    options: { skipNotify?: boolean } = {},
): Promise<void> {
    if (!withdrawal.userIds.length) return;
    let runtimeId: string | null = null;
    try {
        runtimeId = (await ctx.db.aiRuntime.findFirst({ where: { activeOrgId: orgId, status: 'active' }, select: { id: true } }))?.id ?? null;
    } catch (error) {
        console.error('[aiRuntime] runtime de l\'org illisible:', errorTag(error));
    }
    for (const userId of withdrawal.userIds) {
        if (runtimeId) {
            try {
                await ctx.deps.notifyRuntime(runtimeId, { type: 'feature.revoked', userId, feature: 'web_access' });
            } catch (error) {
                console.error('[aiRuntime] feature.revoked non émis:', errorTag(error));
            }
        }
        if (options.skipNotify) continue;
        try {
            await ctx.deps.sendPush(userId, 'AI_WEB_ACCESS_WITHDRAWN', { orgId });
        } catch (error) {
            console.error('[aiRuntime] notification de retrait de l\'accès web non envoyée:', errorTag(error));
        }
    }
}

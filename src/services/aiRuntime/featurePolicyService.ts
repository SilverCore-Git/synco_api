import { AbortTx, err, errorTag, ok, type Result, type ServiceCtx } from './conversationResult.js';
import {
    ACTIVE_FEATURES,
    FEATURE_LIST_MAX_MEMBERS,
    isOptInFeature,
    warningVersionOf,
    type ActiveFeature,
    type PolicyFeature,
    type PolicyMode,
} from './featurePolicyContract.js';
import { withdrawMemoryDelegations } from '@/services/ai/memory/memoryLifecycle.js';
import { isFeatureAllowed, readEffectivePolicy, type EffectivePolicy, type PolicyReadDb } from './featurePolicy.js';
import {
    EMPTY_WEB_WITHDRAWAL,
    EMPTY_WITHDRAWAL,
    runWebAccessEffects,
    runWithdrawalEffects,
    withdrawAutonomy,
    withdrawWebAccess,
    type WebAccessWithdrawal,
    type WithdrawalDb,
    type WithdrawalEffects,
} from './featurePolicyWithdrawal.js';
import { withdrawPersonalProviders } from '../ai/personalProviders.js';
import { orgWebRoute, type WebProvider } from './webAccessService.js';
import { enforceOrgRuntimePolicy } from './delegationService.js';
import type { Db } from './conversationDeps.js';

/**
 * Politiques d'org des fonctionnalités IA : écritures et lectures des routes de 12 §12.3.
 *
 * - Chaque écriture qui peut retirer le mode autonome le fait DANS sa transaction (`withdrawAutonomy`) ; les
 *   effets externes (runtime, sockets, notifications) ne partent qu'après la validation.
 * - Retrait de `runtime_mode` : révocation existante `member_not_allowed` (`enforceOrgRuntimePolicy`), inchangée.
 * - Retrait de `web_access` (L00i) : opt-in supprimés et journal DANS la transaction (`withdrawWebAccess`), puis
 *   `feature.revoked` au runtime et notification `AI_WEB_ACCESS_WITHDRAWN` après la validation.
 * - Première écriture sur `runtime_mode` : la ligne est créée à partir de `aiConfig.runtime` (12 §11.5), avec ses
 *   membres ; ensuite la ligne fait foi.
 * - Orgs de 1 000 membres et plus : aucune requête ni réponse par membre non bornée (liste `list` ≤ 1 000, pages ≤ 100,
 *   écritures ≤ 100 identifiants).
 */

type WriteDb = PolicyReadDb & WithdrawalDb & Pick<Db, 'orgMember' | 'user' | 'aiPersonalProvider'>;

const TX_OPTIONS = { timeout: 20_000, maxWait: 5_000 } as const;

export const MEMBERS_PAGE_MAX = 100;
export const EVENTS_PAGE_MAX = 100;
export const MEMBER_WRITE_MAX = 100;

// ---------------------------------------------------------------------------
// Lectures
// ---------------------------------------------------------------------------

export interface PolicySummary {
    feature: ActiveFeature;
    mode: PolicyMode;
    memberCount: number;
    enabledCount: number;
    updatedAt: Date | null;
    updatedBy: string | null;
}

/** Nombre de personnes pour qui la fonctionnalité est « activée » (annoncé avant d'enregistrer un retrait). */
async function enabledCountOf(db: PolicyReadDb, ctx: ServiceCtx, orgId: string, feature: ActiveFeature, memberCount: number): Promise<number> {
    switch (feature) {
        case 'autonomous_mode':
        case 'web_access':
            return db.aiFeatureOptIn.count({ where: { orgId, feature, warningVersion: warningVersionOf(feature) ?? 0 } });
        case 'runtime_mode':
            // Une délégation active par (utilisateur, runtime) et un runtime actif par org : une par personne.
            return db.aiRuntimeDelegation.count({ where: { orgId, status: 'active', expiresAt: { gt: ctx.now } } });
        case 'subagents':
        case 'agent_memory':
        case 'call_transcription':
        case 'voice_note_transcription':
        case 'cloud_transcription':
            return memberCount; // sans opt-in : « activé » suit « autorisé »
        case 'personal_ai_providers':
            // Nombre de fournisseurs personnels en service (annoncé avant un retrait : leurs clés sont effacées, PC145).
            return ctx.db.aiPersonalProvider.count({ where: { orgId, withdrawnAt: null, blockedAt: null } });
        case 'tool_auto_accept':
            return memberCount; // réglage local de l'app : le serveur ne le connaît pas, « activé » suit « autorisé »
    }
}

async function memberCountOf(ctx: ServiceCtx, orgId: string, feature: ActiveFeature, eff: EffectivePolicy): Promise<number> {
    if (eff.mode === 'none') return 0;
    if (eff.mode === 'all') return ctx.db.orgMember.count({ where: { organizationId: orgId } });
    if (eff.source === 'config') return eff.configMemberIds.length;
    return ctx.db.aiFeaturePolicyMember.count({ where: { orgId, feature } });
}

export async function listPolicies(ctx: ServiceCtx, orgId: string): Promise<PolicySummary[]> {
    const out: PolicySummary[] = [];
    for (const feature of ACTIVE_FEATURES) {
        const eff = await readEffectivePolicy(ctx.db, orgId, feature);
        const memberCount = await memberCountOf(ctx, orgId, feature, eff);
        out.push({
            feature,
            mode: eff.mode,
            memberCount,
            enabledCount: await enabledCountOf(ctx.db, ctx, orgId, feature, memberCount),
            updatedAt: eff.updatedAt,
            updatedBy: eff.updatedBy,
        });
    }
    return out;
}

export interface MemberView {
    userId: string;
    addedAt: Date;
    enabled: boolean;
}

/** `enabled` de la page seulement (≤ 100 identifiants). */
async function enabledAmong(ctx: ServiceCtx, orgId: string, feature: ActiveFeature, userIds: string[]): Promise<Set<string>> {
    if (!userIds.length) return new Set();
    if (feature === 'autonomous_mode' || feature === 'web_access') {
        const rows = await ctx.db.aiFeatureOptIn.findMany({
            where: { orgId, feature, userId: { in: userIds }, warningVersion: warningVersionOf(feature) ?? 0 },
            select: { userId: true },
        });
        return new Set(rows.map((r) => r.userId));
    }
    if (feature === 'runtime_mode') {
        const rows = await ctx.db.aiRuntimeDelegation.findMany({
            where: { orgId, userId: { in: userIds }, status: 'active', expiresAt: { gt: ctx.now } },
            select: { userId: true },
        });
        return new Set(rows.map((r) => r.userId));
    }
    return new Set(userIds);
}

/**
 * Membres de la liste, par pages de `limit` (≤ 100) triées par identifiant. `q` cherche dans les noms (colonnes
 * chiffrées côté serveur : filtre en mémoire sur la liste, bornée à 1 000 membres, jamais sur l'org entière).
 */
export async function listMembers(
    ctx: ServiceCtx,
    orgId: string,
    feature: ActiveFeature,
    query: { after?: string; limit: number; q?: string },
): Promise<{ members: MemberView[]; next: string | null }> {
    const eff = await readEffectivePolicy(ctx.db, orgId, feature);
    const limit = Math.min(Math.max(query.limit, 1), MEMBERS_PAGE_MAX);
    let page: Array<{ userId: string; addedAt: Date }>;
    if (eff.source === 'config') {
        // Repli (§11.5) : la liste vient de `aiConfig.runtime.memberIds`, pas de ligne de membre.
        let ids = [...eff.configMemberIds].sort();
        if (query.q) ids = await filterByName(ctx, ids, query.q);
        if (query.after) ids = ids.filter((id) => id > query.after!);
        page = ids.slice(0, limit + 1).map((userId) => ({ userId, addedAt: new Date(0) }));
    } else if (query.q) {
        const all = await ctx.db.aiFeaturePolicyMember.findMany({
            where: { orgId, feature },
            orderBy: { userId: 'asc' },
            take: FEATURE_LIST_MAX_MEMBERS,
            select: { userId: true, addedAt: true },
        });
        const keep = new Set(await filterByName(ctx, all.map((m) => m.userId), query.q));
        page = all.filter((m) => keep.has(m.userId) && (!query.after || m.userId > query.after)).slice(0, limit + 1);
    } else {
        page = await ctx.db.aiFeaturePolicyMember.findMany({
            where: { orgId, feature, ...(query.after ? { userId: { gt: query.after } } : {}) },
            orderBy: { userId: 'asc' },
            take: limit + 1,
            select: { userId: true, addedAt: true },
        });
    }
    const hasMore = page.length > limit;
    const rows = page.slice(0, limit);
    const enabled = await enabledAmong(ctx, orgId, feature, rows.map((r) => r.userId));
    return {
        members: rows.map((r) => ({ userId: r.userId, addedAt: r.addedAt, enabled: enabled.has(r.userId) })),
        next: hasMore ? rows[rows.length - 1].userId : null,
    };
}

async function filterByName(ctx: ServiceCtx, userIds: string[], q: string): Promise<string[]> {
    if (!userIds.length) return [];
    const needle = q.trim().toLowerCase();
    if (!needle) return userIds;
    const users = await ctx.db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, pseudo: true } });
    const hit = new Set(
        users.filter((u) => u.name.toLowerCase().includes(needle) || (u.pseudo ?? '').toLowerCase().includes(needle)).map((u) => u.id),
    );
    return userIds.filter((id) => hit.has(id));
}

export interface EventView {
    id: string;
    type: string;
    actorId: string;
    userId: string | null;
    fromMode: string | null;
    toMode: string | null;
    /** `mode_changed` quittant `list` : membres retirés de la liste vidée. */
    removedCount: number | null;
    createdAt: Date;
}

/** Journal, du plus récent au plus ancien ; `before` = identifiant du dernier évènement de la page précédente. */
export async function listEvents(
    ctx: ServiceCtx,
    orgId: string,
    feature: ActiveFeature,
    query: { before?: string; limit: number },
): Promise<Result<{ events: EventView[]; next: string | null }>> {
    const limit = Math.min(Math.max(query.limit, 1), EVENTS_PAGE_MAX);
    let cursor: Record<string, unknown> = {};
    if (query.before) {
        const ref = await ctx.db.aiFeaturePolicyEvent.findFirst({
            where: { id: query.before, orgId, feature },
            select: { id: true, createdAt: true },
        });
        if (!ref) return err('invalid_body');
        cursor = { OR: [{ createdAt: { lt: ref.createdAt } }, { createdAt: ref.createdAt, id: { lt: ref.id } }] };
    }
    const rows = await ctx.db.aiFeaturePolicyEvent.findMany({
        where: { orgId, feature, ...cursor },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        select: { id: true, type: true, actorId: true, userId: true, fromMode: true, toMode: true, removedCount: true, createdAt: true },
    });
    const events = rows.slice(0, limit);
    return ok({ events, next: rows.length > limit ? events[events.length - 1].id : null });
}

export interface MyFeature {
    feature: ActiveFeature;
    allowed: boolean;
    enabled: boolean;
    /** Version courante de l'avertissement ; `null` pour une fonctionnalité sans opt-in. */
    warningVersion: number | null;
    /** `web_access` seulement : service de recherche de l'org (avertissement, 12 §11.3). */
    provider?: WebProvider | null;
    /** `web_access` seulement : par où passe la recherche (`runtime` s'il y en a un actif, sinon `api`), `null` si aucun chemin. */
    via?: 'runtime' | 'api' | null;
}

export async function myFeatures(ctx: ServiceCtx, orgId: string, userId: string): Promise<MyFeature[]> {
    const out: MyFeature[] = [];
    for (const feature of ACTIVE_FEATURES) {
        const d = await isFeatureAllowed(ctx.db, orgId, userId, feature, ctx.now);
        const entry: MyFeature = { feature, allowed: d.allowed, enabled: d.enabled, warningVersion: warningVersionOf(feature) };
        if (feature === 'web_access') {
            const route = await orgWebRoute(ctx, orgId);
            entry.provider = route?.provider ?? null;
            entry.via = route?.via ?? null;
        }
        out.push(entry);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Écritures
// ---------------------------------------------------------------------------

/**
 * Première écriture : la ligne est créée avec l'état en vigueur (défaut, ou `aiConfig.runtime` pour `runtime_mode`),
 * membres compris (12 §11.5). Sans effet si la ligne existe.
 */
async function ensureRow(tx: WriteDb, orgId: string, feature: PolicyFeature, eff: EffectivePolicy, actorId: string): Promise<void> {
    if (eff.source === 'row') return;
    await tx.aiFeaturePolicy.createMany({ data: [{ orgId, feature, mode: eff.mode, updatedBy: actorId }], skipDuplicates: true });
    if (eff.mode === 'list' && eff.configMemberIds.length) {
        await tx.aiFeaturePolicyMember.createMany({
            data: eff.configMemberIds.map((userId) => ({ orgId, feature, userId })),
            skipDuplicates: true,
        });
    }
}

/** Le passage de `from` à `to` retire-t-il des personnes de la liste des autorisés ? (`none`→`list` : personne.) */
const shrinks = (from: PolicyMode, to: PolicyMode): boolean => from !== to && (to === 'none' || (to === 'list' && from === 'all'));

export async function setMode(
    ctx: ServiceCtx,
    orgId: string,
    feature: ActiveFeature,
    mode: PolicyMode,
    actorId: string,
): Promise<Result<{ feature: ActiveFeature; mode: PolicyMode; revoked: number }>> {
    let effects: WithdrawalEffects = EMPTY_WITHDRAWAL;
    let web: WebAccessWithdrawal = EMPTY_WEB_WITHDRAWAL;
    let personal = 0;
    let changed = false;
    let prevMode: PolicyMode = mode;
    await ctx.db.$transaction(async (tx) => {
        const eff = await readEffectivePolicy(tx, orgId, feature);
        await ensureRow(tx, orgId, feature, eff, actorId);
        if (eff.mode === mode) return;
        changed = true;
        prevMode = eff.mode;
        await tx.aiFeaturePolicy.updateMany({ where: { orgId, feature }, data: { mode, updatedBy: actorId } });
        // Hors de `list`, la liste n'a plus de sens : elle est vidée (jamais de membres périmés au retour en `list`).
        // Le nombre de membres retirés figure au journal.
        const removedCount = eff.mode === 'list' ? (await tx.aiFeaturePolicyMember.deleteMany({ where: { orgId, feature } })).count : null;
        await tx.aiFeaturePolicyEvent.create({ data: { orgId, feature, type: 'mode_changed', actorId, fromMode: eff.mode, toMode: mode, removedCount } });
        if (feature === 'autonomous_mode' && shrinks(eff.mode, mode)) {
            effects = await withdrawAutonomy(tx, ctx.now, orgId, actorId, { removeOptIns: true });
        }
        if (feature === 'web_access' && shrinks(eff.mode, mode)) web = await withdrawWebAccess(tx, orgId, actorId, {});
        if (feature === 'personal_ai_providers' && shrinks(eff.mode, mode)) {
            personal = await withdrawPersonalProviders(tx, ctx.now, orgId, actorId, {});
        }
    }, TX_OPTIONS);
    await runWithdrawalEffects(ctx, orgId, effects);
    await runWebAccessEffects(ctx, orgId, web);
    // Mémoire de l'agent (L17-mem-api) : fermer la politique retire l'entrée `memory` des délégations actives.
    if ((feature as PolicyFeature) === 'agent_memory' && changed && shrinks(prevMode, mode)) await withdrawMemoryDelegations(ctx, orgId, {});
    let revoked = effects.delegations.length + web.userIds.length + personal;
    if (feature === 'runtime_mode' && changed) revoked = await enforceRuntime(ctx, orgId);
    return ok({ feature, mode, revoked });
}

/**
 * `PUT /:feature` `{ mode: 'list', userIds }` : passage en liste ET membres en UNE transaction (12 §11.4). Depuis `all`
 * ou `none`, la liste devient `userIds` et le retrait du mode autonome ne touche que les personnes HORS de la liste
 * (jamais celles qui la gardent). Déjà en `list` : les `userIds` sont ajoutés, personne n'est retiré.
 */
export async function setModeList(
    ctx: ServiceCtx,
    orgId: string,
    feature: ActiveFeature,
    userIds: readonly string[],
    actorId: string,
): Promise<Result<{ feature: ActiveFeature; mode: 'list'; revoked: number; added: number }>> {
    const ids = unique(userIds);
    let effects: WithdrawalEffects = EMPTY_WITHDRAWAL;
    let web: WebAccessWithdrawal = EMPTY_WEB_WITHDRAWAL;
    let personal = 0;
    let changed = false;
    let added = 0;
    let memoryShrunk = false;
    try {
        await ctx.db.$transaction(async (tx) => {
            const members = await tx.orgMember.findMany({ where: { organizationId: orgId, userId: { in: ids } }, select: { userId: true } });
            if (members.length !== ids.length) throw new AbortTx('invalid_body');
            const eff = await readEffectivePolicy(tx, orgId, feature);
            await ensureRow(tx, orgId, feature, eff, actorId);
            if (eff.mode !== 'list') {
                changed = true;
                await tx.aiFeaturePolicy.updateMany({ where: { orgId, feature }, data: { mode: 'list', updatedBy: actorId } });
                await tx.aiFeaturePolicyEvent.create({ data: { orgId, feature, type: 'mode_changed', actorId, fromMode: eff.mode, toMode: 'list', removedCount: null } });
            } else {
                // Verrou de ligne (cf. addMembers) : le plafond se compte après les ajouts concurrents.
                await tx.aiFeaturePolicy.updateMany({ where: { orgId, feature }, data: { updatedBy: actorId } });
            }
            const already = new Set(
                (await tx.aiFeaturePolicyMember.findMany({ where: { orgId, feature, userId: { in: ids } }, select: { userId: true } })).map((m) => m.userId),
            );
            const fresh = ids.filter((id) => !already.has(id));
            if ((await tx.aiFeaturePolicyMember.count({ where: { orgId, feature } })) + fresh.length > FEATURE_LIST_MAX_MEMBERS) throw new AbortTx('invalid_body');
            if (fresh.length) {
                await tx.aiFeaturePolicyMember.createMany({ data: fresh.map((userId) => ({ orgId, feature, userId })), skipDuplicates: true });
                await tx.aiFeaturePolicyEvent.createMany({ data: fresh.map((userId) => ({ orgId, feature, type: 'member_added', actorId, userId })) });
            }
            added = fresh.length;
            if (changed && feature === 'autonomous_mode' && eff.mode === 'all') {
                effects = await withdrawAutonomy(tx, ctx.now, orgId, actorId, { exceptUserIds: ids, removeOptIns: true });
            }
            if (changed && feature === 'web_access' && eff.mode === 'all') {
                web = await withdrawWebAccess(tx, orgId, actorId, { exceptUserIds: ids });
            }
            memoryShrunk = changed && eff.mode === 'all';
            if (changed && feature === 'personal_ai_providers' && eff.mode === 'all') {
                personal = await withdrawPersonalProviders(tx, ctx.now, orgId, actorId, { exceptUserIds: ids });
            }
        }, TX_OPTIONS);
    } catch (error) {
        if (error instanceof AbortTx) return err(error.code);
        throw error;
    }
    await runWithdrawalEffects(ctx, orgId, effects);
    await runWebAccessEffects(ctx, orgId, web);
    if ((feature as PolicyFeature) === 'agent_memory' && memoryShrunk) await withdrawMemoryDelegations(ctx, orgId, { exceptUserIds: ids });
    let revoked = effects.delegations.length + web.userIds.length + personal;
    if (feature === 'runtime_mode' && changed) revoked = await enforceRuntime(ctx, orgId);
    return ok({ feature, mode: 'list', revoked, added });
}

/** `member_not_allowed` : révocation existante des délégations des membres qui ne sont plus autorisés. */
async function enforceRuntime(ctx: ServiceCtx, orgId: string): Promise<number> {
    try {
        return (await enforceOrgRuntimePolicy(ctx, orgId)).revoked.length;
    } catch (error) {
        console.error('[aiRuntime] politique runtime non appliquée:', errorTag(error));
        return 0; // la maintenance (sweepPolicyViolations) rejoue la règle
    }
}

/** Identifiants dédoublonnés, conservés dans l'ordre. */
const unique = (ids: readonly string[]): string[] => [...new Set(ids)];

/** Ajout de membres (idempotent). Seuls des membres de l'org, jamais ceux d'une autre. */
export async function addMembers(
    ctx: ServiceCtx,
    orgId: string,
    feature: ActiveFeature,
    userIds: readonly string[],
    actorId: string,
): Promise<Result<{ added: number }>> {
    const ids = unique(userIds);
    try {
        const added = await ctx.db.$transaction(async (tx) => {
            // Appartenance relue DANS la transaction (face à une expulsion concurrente) : seuls des membres de l'org.
            const members = await tx.orgMember.findMany({ where: { organizationId: orgId, userId: { in: ids } }, select: { userId: true } });
            if (members.length !== ids.length) throw new AbortTx('invalid_body');
            const eff = await readEffectivePolicy(tx, orgId, feature);
            if (eff.mode !== 'list') throw new AbortTx('policy_not_list'); // une liste n'existe qu'en mode `list`
            await ensureRow(tx, orgId, feature, eff, actorId);
            const freshOf = async (): Promise<string[]> => {
                const already = new Set(
                    (await tx.aiFeaturePolicyMember.findMany({ where: { orgId, feature, userId: { in: ids } }, select: { userId: true } })).map((m) => m.userId),
                );
                return ids.filter((id) => !already.has(id));
            };
            if (!(await freshOf()).length) return 0;
            // Verrou de ligne sur la politique (écriture `updatedBy`) : deux ajouts concurrents passent l'un après l'autre,
            // le second compte les membres du premier. Sans cela, chacun compterait ses seules lignes (PC30).
            await tx.aiFeaturePolicy.updateMany({ where: { orgId, feature }, data: { updatedBy: actorId } });
            const fresh = await freshOf();
            if (!fresh.length) return 0;
            if ((await tx.aiFeaturePolicyMember.count({ where: { orgId, feature } })) + fresh.length > FEATURE_LIST_MAX_MEMBERS) throw new AbortTx('invalid_body');
            await tx.aiFeaturePolicyMember.createMany({ data: fresh.map((userId) => ({ orgId, feature, userId })), skipDuplicates: true });
            await tx.aiFeaturePolicyEvent.createMany({ data: fresh.map((userId) => ({ orgId, feature, type: 'member_added', actorId, userId })) });
            return fresh.length;
        }, TX_OPTIONS);
        return ok({ added });
    } catch (error) {
        if (error instanceof AbortTx) return err(error.code);
        throw error;
    }
}

/** Retrait de membres (idempotent) ; applique le §11.4 à leurs délégations `auto` pour `autonomous_mode`. */
export async function removeMembers(
    ctx: ServiceCtx,
    orgId: string,
    feature: ActiveFeature,
    userIds: readonly string[],
    actorId: string,
): Promise<Result<{ removed: number; revoked: number }>> {
    const ids = unique(userIds);
    let effects: WithdrawalEffects = EMPTY_WITHDRAWAL;
    let web: WebAccessWithdrawal = EMPTY_WEB_WITHDRAWAL;
    let personal = 0;
    let removed: string[] = [];
    await ctx.db.$transaction(async (tx) => {
        const eff = await readEffectivePolicy(tx, orgId, feature);
        if (eff.mode !== 'list') return;
        await ensureRow(tx, orgId, feature, eff, actorId);
        removed = (await tx.aiFeaturePolicyMember.findMany({ where: { orgId, feature, userId: { in: ids } }, select: { userId: true } })).map((m) => m.userId);
        if (!removed.length) return;
        await tx.aiFeaturePolicyMember.deleteMany({ where: { orgId, feature, userId: { in: removed } } });
        await tx.aiFeaturePolicyEvent.createMany({ data: removed.map((userId) => ({ orgId, feature, type: 'member_removed', actorId, userId })) });
        await tx.aiFeaturePolicy.updateMany({ where: { orgId, feature }, data: { updatedBy: actorId } });
        if (feature === 'autonomous_mode') effects = await withdrawAutonomy(tx, ctx.now, orgId, actorId, { userIds: removed, removeOptIns: true });
        if (feature === 'web_access') web = await withdrawWebAccess(tx, orgId, actorId, { userIds: removed });
        if (feature === 'personal_ai_providers') personal = await withdrawPersonalProviders(tx, ctx.now, orgId, actorId, { userIds: removed });
    }, TX_OPTIONS);
    await runWithdrawalEffects(ctx, orgId, effects);
    await runWebAccessEffects(ctx, orgId, web);
    if ((feature as PolicyFeature) === 'agent_memory' && removed.length) await withdrawMemoryDelegations(ctx, orgId, { userIds: removed });
    let revoked = effects.delegations.length + web.userIds.length + personal;
    if (feature === 'runtime_mode' && removed.length) revoked = await enforceRuntime(ctx, orgId);
    return ok({ removed: removed.length, revoked });
}

/**
 * `PUT …/me/:feature/opt-in` (`autonomous_mode`, `web_access`) : autorisé requis (sinon `feature_not_allowed`) ;
 * `warningVersion` = version courante de l'avertissement de CETTE fonctionnalité.
 */
export async function optIn(
    ctx: ServiceCtx,
    orgId: string,
    userId: string,
    feature: ActiveFeature,
    warningVersion: number,
): Promise<Result<{ feature: ActiveFeature; enabled: true }>> {
    if (!isOptInFeature(feature)) return err('not_found');
    if (warningVersion !== warningVersionOf(feature)) return err('invalid_body');
    try {
        await ctx.db.$transaction(async (tx) => {
            const eff = await readEffectivePolicy(tx, orgId, feature);
            const member = await tx.orgMember.findFirst({ where: { organizationId: orgId, userId }, select: { id: true } });
            if (!member) throw new AbortTx('forbidden');
            const allowed = eff.mode === 'all'
                || (eff.mode === 'list' && !!(await tx.aiFeaturePolicyMember.findFirst({ where: { orgId, feature, userId }, select: { userId: true } })));
            if (!allowed) throw new AbortTx('feature_not_allowed');
            const existing = await tx.aiFeatureOptIn.findFirst({ where: { orgId, userId, feature }, select: { warningVersion: true } });
            if (existing && existing.warningVersion === warningVersion) return;
            await tx.aiFeatureOptIn.deleteMany({ where: { orgId, userId, feature } });
            await tx.aiFeatureOptIn.create({ data: { orgId, userId, feature, enabledAt: ctx.now, warningVersion } });
            await tx.aiFeaturePolicyEvent.create({ data: { orgId, feature, type: 'opt_in', actorId: userId, userId } });
        }, TX_OPTIONS);
        return ok({ feature, enabled: true });
    } catch (error) {
        if (error instanceof AbortTx) return err(error.code);
        throw error;
    }
}

/**
 * `DELETE …/me/autonomous_mode/opt-in` : l'opt-in est supprimé, puis le §11.4 s'applique aux délégations `auto` qui
 * resteraient (pas de notification : l'utilisateur est l'auteur du geste).
 * `DELETE …/me/web_access/opt-in` : opt-in supprimé, `feature.revoked` au runtime (socket `web` fermé), aucune
 * notification ; `revoked` toujours vide (aucune délégation touchée).
 */
export async function optOut(
    ctx: ServiceCtx,
    orgId: string,
    userId: string,
    feature: ActiveFeature,
): Promise<Result<{ feature: ActiveFeature; enabled: false; revoked: string[] }>> {
    if (feature === 'web_access') {
        let removedOptIn = false;
        await ctx.db.$transaction(async (tx) => {
            const { count } = await tx.aiFeatureOptIn.deleteMany({ where: { orgId, userId, feature } });
            removedOptIn = count > 0;
            if (removedOptIn) await tx.aiFeaturePolicyEvent.create({ data: { orgId, feature, type: 'opt_out', actorId: userId, userId } });
        }, TX_OPTIONS);
        if (removedOptIn) await runWebAccessEffects(ctx, orgId, { userIds: [userId] }, { skipNotify: true });
        return ok({ feature, enabled: false, revoked: [] });
    }
    if (feature !== 'autonomous_mode') return err('not_found');
    let effects: WithdrawalEffects = EMPTY_WITHDRAWAL;
    await ctx.db.$transaction(async (tx) => {
        const { count } = await tx.aiFeatureOptIn.deleteMany({ where: { orgId, userId, feature } });
        effects = await withdrawAutonomy(tx, ctx.now, orgId, userId, { userIds: [userId], removeOptIns: false });
        if (count > 0 || effects.delegations.length) {
            await tx.aiFeaturePolicyEvent.create({ data: { orgId, feature, type: 'opt_out', actorId: userId, userId } });
        }
    }, TX_OPTIONS);
    await runWithdrawalEffects(ctx, orgId, effects, { skipNotify: true });
    return ok({ feature, enabled: false, revoked: effects.delegations.map((d) => d.id) });
}

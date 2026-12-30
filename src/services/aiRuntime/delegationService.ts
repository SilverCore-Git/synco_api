import { createHash } from 'crypto';
import {
    DELEGATION_CLOCK_SKEW_SECS,
    DELEGATION_MIN_SECS,
    MAX_ENTRIES_PER_DELEGATION,
    checkEntryKind,
    parseAwaitingKey,
    type DelegableKind,
    type DelegationEntryInput,
    type RawEntry,
} from './conversationValidation.js';
import { EMPTY_WITHDRAWAL, runWithdrawalEffects, withdrawAutonomy, type WithdrawalEffects } from './featurePolicyWithdrawal.js';
import { AbortTx, err, errorTag, isUniqueViolation, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { checkRuntimeEligibility, exitRuntimeRegime, recordStatusChange, type ExitReason } from './conversationLifecycle.js';
import { z } from 'zod';
import { boundedConfigMembers } from './featurePolicy.js';
import { AUTONOMY_WITHDRAWN } from './featurePolicyContract.js';
import { wrapGeneration, type delegationDepositSchema } from './conversationValidation.js';
import { canonicalEncryptionKey } from '@/utils/identitySig.js';
import { isMemoryEnabledFor } from '@/services/ai/memory/memoryService.js';

/**
 * Délégations (synco_ai_runtime/docs/plan/03) : dépôt, ajout d'entrées, clés manquantes (P11),
 * révocations, mandat public. L'API stocke wrap, mandat et entrées comme valeurs OPAQUES : elle
 * ne contrôle que la forme, le contexte (org, runtime, utilisateur, durée) et la détention des
 * clés (03 §2, §12).
 */

export type DelegationDeposit = z.infer<typeof delegationDepositSchema>;

export interface KeyRef {
    kind: DelegableKind;
    ref: string;
    version: number;
}

const keyOf = (k: KeyRef): string => `${k.kind}|${k.ref}|${k.version}`;

/** b64u(SHA-256(utf8(wrap))) (03 §4, §10). */
export function wrapHashOf(wrap: string): string {
    return createHash('sha256').update(wrap, 'utf8').digest('base64url');
}

async function orgSpaceIds(ctx: ServiceCtx, orgId: string): Promise<string[]> {
    const spaces = await ctx.db.workSpace.findMany({ where: { orgId }, select: { id: true } });
    return spaces.map((s) => s.id);
}

/**
 * Clés du §2 que l'utilisateur DÉTIENT dans l'org : ThreadKey des salons de l'org, toutes les
 * versions de WorkspaceKey des espaces de l'org, CK de ses conversations en régime runtime.
 */
export async function listHeldKeys(ctx: ServiceCtx, userId: string, orgId: string): Promise<KeyRef[]> {
    const spaceIds = await orgSpaceIds(ctx, orgId);
    const threads = await ctx.db.thread.findMany({
        where: { OR: [{ organizationId: orgId }, { workspaceId: { in: spaceIds } }] },
        select: { id: true },
    });
    const threadIds = threads.map((t) => t.id);
    const [threadKeys, spaceKeys, sessions] = await Promise.all([
        threadIds.length
            ? ctx.db.threadKey.findMany({ where: { userId, threadId: { in: threadIds } }, select: { threadId: true, version: true } })
            : Promise.resolve([]),
        spaceIds.length
            ? ctx.db.workspaceKey.findMany({
                  where: { userId, workspaceId: { in: spaceIds } },
                  select: { workspaceId: true, version: true },
              })
            : Promise.resolve([]),
        ctx.db.aiChatSession.findMany({ where: { userId, orgId, regime: 'runtime' }, select: { id: true } }),
    ]);
    const convKeys = sessions.length
        ? await ctx.db.aiConversationKey.findMany({
              where: { userId, sessionId: { in: sessions.map((s) => s.id) } },
              select: { sessionId: true, version: true },
          })
        : [];
    // Mémoire (03 §2, 15 §4.4) : la `MK` courante de l'utilisateur dans CETTE org, seulement si la politique `agent_memory`
    // l'autorise ET si son interrupteur « Utiliser ma mémoire » est allumé (PC160).
    const memoryKeys: KeyRef[] = [];
    if ((await isMemoryEnabledFor(ctx.db, userId)) && (await ctx.deps.isFeatureAllowed(orgId, userId, 'agent_memory')).allowed) {
        const mk = await ctx.db.aiMemoryKey.findFirst({ where: { userId, orgId }, orderBy: { mkVersion: 'desc' }, select: { mkVersion: true } });
        if (mk) memoryKeys.push({ kind: 'memory', ref: userId, version: mk.mkVersion });
    }
    return [
        ...threadKeys.map((k) => ({ kind: 'thread' as const, ref: k.threadId, version: k.version })),
        ...spaceKeys.map((k) => ({ kind: 'space' as const, ref: k.workspaceId, version: k.version })),
        ...convKeys.map((k) => ({ kind: 'conv' as const, ref: k.sessionId, version: k.version })),
        ...memoryKeys,
    ];
}

/**
 * Contrôle de 03 §2 : `kind` en liste blanche, et clé détenue par l'utilisateur dans CETTE org.
 * Toute entrée refusée fait échouer la requête entière (`delegation_entry_forbidden`).
 */
export async function checkEntries(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    raw: RawEntry[],
): Promise<Result<DelegationEntryInput[]>> {
    const entries: DelegationEntryInput[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
        const e = checkEntryKind(r);
        if (!e) return err('delegation_entry_forbidden');
        // `memory` : `ref` = le délégant lui-même, jamais un autre utilisateur (03 §2 : 400 invalid_body).
        if (e.kind === 'memory' && e.ref !== userId) return err('invalid_body');
        const k = keyOf(e);
        if (seen.has(k)) return err('delegation_invalid');
        seen.add(k);
        entries.push(e);
    }
    if (entries.length === 0) return ok(entries);
    const held = new Set((await listHeldKeys(ctx, userId, orgId)).map(keyOf));
    if (entries.some((e) => !held.has(keyOf(e)))) return err('delegation_entry_forbidden');
    return ok(entries);
}

/** État public d'une délégation renvoyé au client. */
export interface DelegationView {
    delegationId: string;
    runtimeId: string;
    scope: string;
    iat: number;
    exp: number;
    status: string;
    runtimeStatus: string | null;
    entryCount: number;
    /** Mandat v2 (03 §4.1) ; une délégation existante vaut `1` / `plan`. */
    mandateVersion: number;
    mode: string;
}

const toSecs = (d: Date): number => Math.floor(d.getTime() / 1000);

/** Dépôt (03 §7.1) : remplace atomiquement la délégation active de (utilisateur, runtime). */
export async function depositDelegation(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    body: DelegationDeposit,
): Promise<Result<DelegationView>> {
    const eligible = await checkRuntimeEligibility(ctx, userId, orgId);
    if (!eligible.ok) return eligible;
    if (eligible.value.runtimeId !== body.runtimeId) return err('runtime_unavailable');
    const mandateVersion = body.mandateVersion ?? 1;
    // D43 : l'enveloppe et le mandat suivent la génération du runtime. v2 : `srd2` + mandat v3, tout compte ;
    // v1 : `srd1` + mandat v1 / v2, compte v4 seulement (un compte v5 n'a ni clé RSA ni clé ECDSA à y mettre).
    if (eligible.value.runtimeGen === 2) {
        if (wrapGeneration(body.wrap) !== 2 || mandateVersion !== 3) return err('delegation_invalid');
    } else {
        const owner = await ctx.db.user.findUnique({ where: { id: userId }, select: { publicKey: true } });
        if (owner?.publicKey && canonicalEncryptionKey(owner.publicKey)?.generation === 'v5') return err('runtime_update_required');
        if (wrapGeneration(body.wrap) !== 1 || mandateVersion === 3) return err('delegation_invalid');
    }
    // Mode autonome (12 §11.3, §12.1) : « autorisé ET activé » par la politique de l'org, sinon refus.
    const mode = body.mode ?? 'plan';
    if (mode === 'auto') {
        const decision = await ctx.deps.isFeatureAllowed(orgId, userId, 'autonomous_mode');
        if (!decision.allowed || !decision.enabled) return err('feature_not_allowed');
    }

    const nowSecs = toSecs(ctx.now);
    const maxSecs = Math.floor(eligible.value.maxDelegationDays * 86_400);
    if (Math.abs(body.iat - nowSecs) > DELEGATION_CLOCK_SKEW_SECS) return err('delegation_invalid');
    const duration = body.exp - body.iat;
    if (duration < DELEGATION_MIN_SECS || duration > maxSecs) return err('delegation_invalid');

    const checked = await checkEntries(ctx, userId, orgId, body.entries);
    if (!checked.ok) return checked;

    const activeKey = `${userId}:${body.runtimeId}`;
    const expiresAt = new Date(body.exp * 1000);
    try {
        await ctx.db.$transaction(async (tx) => {
            // Revalidation de l'appartenance dans la transaction (M1, face à revokeOrgMembership) ;
            // le reliquat de course est rattrapé par la maintenance (sweepOrphanDelegations).
            const stillMember = await tx.orgMember.findFirst({ where: { organizationId: orgId, userId }, select: { id: true } });
            if (!stillMember) throw new AbortTx('forbidden');
            // Mémoire : la clé (version courante) et la politique sont relues DANS la transaction (course avec « Tout effacer » ou une fermeture).
            for (const e of checked.value.filter((x) => x.kind === 'memory')) {
                const mk = await tx.aiMemoryKey.findFirst({ where: { userId, orgId }, orderBy: { mkVersion: 'desc' }, select: { mkVersion: true } });
                if (!mk || mk.mkVersion !== e.version) throw new AbortTx('delegation_entry_forbidden');
                if (!(await ctx.deps.isFeatureAllowed(orgId, userId, 'agent_memory', tx)).allowed) throw new AbortTx('delegation_entry_forbidden');
                // Interrupteur éteint entre le contrôle et la transaction (PC160) : l'entrée ne passe pas.
                if (!(await isMemoryEnabledFor(tx, userId))) throw new AbortTx('delegation_entry_forbidden');
            }
            // Mode autonome : l'autorisation et l'opt-in sont relus DANS la transaction (course avec un retrait,
            // 12 §11.4) ; un retrait validé entre le contrôle ci-dessus et ici ne laisse pas de délégation `auto`.
            if (mode === 'auto') {
                const again = await ctx.deps.isFeatureAllowed(orgId, userId, 'autonomous_mode', tx);
                if (!again.allowed || !again.enabled) throw new AbortTx('feature_not_allowed');
            }
            const previous = await tx.aiRuntimeDelegation.findMany({
                where: { activeKey },
                select: { id: true },
            });
            await tx.aiRuntimeDelegation.updateMany({
                where: { activeKey },
                data: { status: 'superseded', activeKey: null, revokedAt: ctx.now, revokedReason: 'superseded' },
            });
            await tx.aiRuntimeDelegation.create({
                data: {
                    id: body.delegationId,
                    runtimeId: body.runtimeId,
                    orgId,
                    userId,
                    scope: body.scope,
                    issuedAt: new Date(body.iat * 1000),
                    expiresAt,
                    wrap: body.wrap,
                    mandateSignature: body.mandateSignature,
                    wrapHash: wrapHashOf(body.wrap),
                    status: 'active',
                    activeKey,
                    mandateVersion,
                    mode,
                    ownerRsaSpkiHex: body.ownerRsaSpkiHex ?? null,
                    ownerEncKeyFp: body.ownerEncKeyFp ?? null,
                },
            });
            if (checked.value.length) {
                await tx.aiRuntimeDelegationEntry.createMany({
                    data: checked.value.map((e) => ({ delegationId: body.delegationId, ...e, writtenBy: 'client' })),
                });
            }
            // Les autorisations actives suivent la nouvelle délégation (04 §3.1).
            await tx.aiSessionAuthorization.updateMany({
                where: { userId, runtimeId: body.runtimeId, revokedAt: null, activeSessionId: { not: null } },
                data: { delegationId: body.delegationId, expiresAt },
            });
            // Les entrées des délégations remplacées ne servent plus : effacées (03 §9).
            const previousIds = previous.map((p) => p.id);
            if (previousIds.length) {
                await tx.aiRuntimeDelegationEntry.deleteMany({ where: { delegationId: { in: previousIds } } });
            }
        });
    } catch (e) {
        if (e instanceof AbortTx) return err(e.code);
        if (isUniqueViolation(e)) return err('delegation_invalid');
        throw e;
    }

    await ctx.deps.notifyRuntime(body.runtimeId, { type: 'delegation.updated', userId, delegationId: body.delegationId });
    await wakeAwaitingKey(ctx, userId, body.runtimeId, body.delegationId, checked.value);
    await wakeAwaitingDelegation(ctx, userId, body.runtimeId, body.delegationId);
    return ok({
        delegationId: body.delegationId,
        runtimeId: body.runtimeId,
        scope: body.scope,
        iat: body.iat,
        exp: body.exp,
        status: 'active',
        runtimeStatus: null,
        entryCount: checked.value.length,
        mandateVersion,
        mode,
    });
}

/** Délégation active et non expirée de l'utilisateur dans l'org (au plus une : un runtime actif par org). */
export async function findActiveDelegation(ctx: ServiceCtx, userId: string, orgId: string) {
    return ctx.db.aiRuntimeDelegation.findFirst({
        where: { userId, orgId, status: 'active', expiresAt: { gt: ctx.now } },
        orderBy: { createdAt: 'desc' },
        select: {
            id: true, runtimeId: true, scope: true, issuedAt: true, expiresAt: true,
            status: true, runtimeStatus: true, mandateVersion: true, mode: true,
        },
    });
}

export async function getCurrentDelegation(ctx: ServiceCtx, userId: string, orgId: string): Promise<DelegationView | null> {
    const d = await findActiveDelegation(ctx, userId, orgId);
    if (!d) return null;
    const entryCount = await ctx.db.aiRuntimeDelegationEntry.count({ where: { delegationId: d.id } });
    return {
        delegationId: d.id,
        runtimeId: d.runtimeId,
        scope: d.scope,
        iat: toSecs(d.issuedAt),
        exp: toSecs(d.expiresAt),
        status: d.status,
        runtimeStatus: d.runtimeStatus,
        entryCount,
        mandateVersion: d.mandateVersion,
        mode: d.mode,
    };
}

/** P11 (03 §7.2) : clés détenues sans entrée dans la délégation active. */
export async function listMissingKeys(ctx: ServiceCtx, userId: string, orgId: string): Promise<Result<KeyRef[]>> {
    const d = await findActiveDelegation(ctx, userId, orgId);
    if (!d) return err('not_found');
    const [held, entries] = await Promise.all([
        listHeldKeys(ctx, userId, orgId),
        ctx.db.aiRuntimeDelegationEntry.findMany({
            where: { delegationId: d.id },
            select: { kind: true, ref: true, version: true },
        }),
    ]);
    const present = new Set(entries.map((e) => `${e.kind}|${e.ref}|${e.version}`));
    return ok(held.filter((k) => !present.has(keyOf(k))).slice(0, MAX_ENTRIES_PER_DELEGATION));
}

/** Dernier curseur d'entrée (ordre createdAt, id) : `after` de `delegation.entries_added`. */
async function lastEntryCursor(ctx: ServiceCtx, delegationId: string): Promise<string> {
    const last = await ctx.db.aiRuntimeDelegationEntry.findFirst({
        where: { delegationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { id: true },
    });
    return last?.id ?? '';
}

/**
 * Ajout d'entrées à une délégation active, par le client (03 §7.2) ou par le runtime (03 §10).
 * Les doublons exacts (kind, ref, version) sont ignorés.
 */
export async function addEntries(
    ctx: ServiceCtx,
    delegation: { id: string; userId: string; runtimeId: string },
    entries: DelegationEntryInput[],
    writtenBy: 'client' | 'runtime',
): Promise<Result<{ added: number }>> {
    const count = await ctx.db.aiRuntimeDelegationEntry.count({ where: { delegationId: delegation.id } });
    if (count + entries.length > MAX_ENTRIES_PER_DELEGATION) return err('delegation_invalid');
    const after = await lastEntryCursor(ctx, delegation.id);
    const { count: added } = await ctx.db.aiRuntimeDelegationEntry.createMany({
        data: entries.map((e) => ({ delegationId: delegation.id, ...e, writtenBy })),
        skipDuplicates: true,
    });
    if (added > 0 && writtenBy === 'client') {
        await ctx.deps.notifyRuntime(delegation.runtimeId, { type: 'delegation.entries_added', delegationId: delegation.id, after });
    }
    if (added > 0) await wakeAwaitingKey(ctx, delegation.userId, delegation.runtimeId, delegation.id, entries);
    return ok({ added });
}

export async function addClientEntries(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    delegationId: string,
    raw: RawEntry[],
): Promise<Result<{ added: number }>> {
    const d = await ctx.db.aiRuntimeDelegation.findFirst({
        where: { id: delegationId, userId, orgId },
        select: { id: true, userId: true, runtimeId: true, status: true, expiresAt: true },
    });
    if (!d) return err('not_found');
    if (d.status !== 'active') return err(d.status === 'expired' ? 'delegation_expired' : 'delegation_revoked');
    if (d.expiresAt.getTime() <= ctx.now.getTime()) return err('delegation_expired');
    const checked = await checkEntries(ctx, userId, orgId, raw);
    if (!checked.ok) return checked;
    return addEntries(ctx, d, checked.value, 'client');
}

/**
 * `awaiting_key` → `queued` quand l'entrée attendue (`awaitingKey = "<kind>:<ref>"`) arrive
 * (08 §2, 03 §11), puis réveil du runtime (`reason: keys`).
 */
export async function wakeAwaitingKey(
    ctx: ServiceCtx,
    userId: string,
    runtimeId: string,
    delegationId: string,
    entries: DelegationEntryInput[],
): Promise<void> {
    if (!entries.length) return;
    // `awaitingKey` = `<kind>:<ref>` ou `<kind>:<ref>@<minVersion>` (14 §7) : réveil quand une entrée de version ≥ min arrive.
    const highest = new Map<string, number>();
    for (const e of entries) highest.set(`${e.kind}:${e.ref}`, Math.max(highest.get(`${e.kind}:${e.ref}`) ?? 0, e.version));
    const waiting = await ctx.db.aiChatSession.findMany({
        where: { userId, runtimeId, regime: 'runtime', status: 'awaiting_key' },
        select: { id: true, orgId: true, awaitingKey: true },
    });
    for (const s of waiting) {
        if (!s.awaitingKey) continue;
        const wanted = parseAwaitingKey(s.awaitingKey);
        const got = wanted ? highest.get(`${wanted.kind}:${wanted.ref}`) : undefined;
        if (!wanted || got === undefined || got < wanted.minVersion) continue;
        const moved = await ctx.db.aiChatSession.updateMany({
            where: { id: s.id, status: 'awaiting_key', awaitingKey: s.awaitingKey },
            data: { status: 'queued', awaitingKey: null, statusChangedAt: ctx.now },
        });
        if (moved.count !== 1) continue;
        await recordStatusChange(ctx, {
            sessionId: s.id, userId, orgId: s.orgId, from: 'awaiting_key', to: 'queued', actor: 'api', code: null, regime: 'runtime',
        });
        const auth = await ctx.db.aiSessionAuthorization.findFirst({
            where: { activeSessionId: s.id, revokedAt: null, delegationId },
            select: { id: true },
        });
        if (auth) {
            await ctx.deps.notifyRuntime(runtimeId, { type: 'conversation.wake', sessionId: s.id, authId: auth.id, reason: 'keys' });
        }
    }
}

/**
 * Reprise après un retrait du mode autonome (PC40, PC45 ; 12 §11.4) : au dépôt d'une nouvelle délégation, les
 * conversations de l'utilisateur en pause (`awaiting_key`, `awaitingKey = "delegation:<runtimeId>"`) repassent `queued`
 * (leurs autorisations ont déjà suivi la nouvelle délégation, dépôt) et le runtime est réveillé (`reason: keys`).
 */
export async function wakeAwaitingDelegation(ctx: ServiceCtx, userId: string, runtimeId: string, delegationId: string): Promise<void> {
    const key = `delegation:${runtimeId}`;
    const waiting = await ctx.db.aiChatSession.findMany({
        where: { userId, runtimeId, regime: 'runtime', status: 'awaiting_key', awaitingKey: key },
        select: { id: true, orgId: true },
    });
    for (const s of waiting) {
        const moved = await ctx.db.aiChatSession.updateMany({
            where: { id: s.id, status: 'awaiting_key', awaitingKey: key },
            data: { status: 'queued', awaitingKey: null, statusChangedAt: ctx.now },
        });
        if (moved.count !== 1) continue;
        await recordStatusChange(ctx, {
            sessionId: s.id, userId, orgId: s.orgId, from: 'awaiting_key', to: 'queued', actor: 'api', code: null, regime: 'runtime',
        });
        const auth = await ctx.db.aiSessionAuthorization.findFirst({
            where: { activeSessionId: s.id, revokedAt: null, delegationId },
            select: { id: true },
        });
        if (auth) await ctx.deps.notifyRuntime(runtimeId, { type: 'conversation.wake', sessionId: s.id, authId: auth.id, reason: 'keys' });
    }
}

/**
 * Révocations décidées par l'org sans geste explicite sur la délégation (L03b, relecture M2) :
 * `org_banned` (bannissement), `ai_disabled` (module IA coupé), `runtime_disabled` (mode runtime
 * désactivé), `member_not_allowed` (membre retiré de la liste des membres autorisés).
 */
export type PolicyRevokeReason = 'org_banned' | 'ai_disabled' | 'runtime_disabled' | 'member_not_allowed';

export type RevokeReason = 'user_revoked' | 'admin_revoked' | 'member_left' | 'runtime_unpaired' | 'expired' | 'user_banned' | 'account_deleted' | PolicyRevokeReason;
// `autonomy_withdrawn` n'est pas dans `RevokeReason` : le retrait du mode autonome (featurePolicyWithdrawal.ts) révoque dans la transaction
// de l'écriture qui le provoque et garde les conversations en pause (12 §11.4), il n'emprunte pas `revokeDelegations`.

const EXIT_REASON: Record<RevokeReason, ExitReason> = {
    user_revoked: 'delegation_revoked',
    admin_revoked: 'delegation_revoked',
    org_banned: 'delegation_revoked',
    ai_disabled: 'delegation_revoked',
    runtime_disabled: 'delegation_revoked',
    member_not_allowed: 'delegation_revoked',
    user_banned: 'delegation_revoked',
    // Suppression du compte (R2, C2 §9 point 2) : le runtime efface les clés de la personne.
    account_deleted: 'delegation_revoked',
    member_left: 'member_left',
    runtime_unpaired: 'runtime_unpaired',
    expired: 'delegation_expired',
};

/**
 * Révoque (ou fait expirer) les délégations actives qui correspondent au filtre : statut
 * `revoked`/`expired`, entrées effacées, autorisations révoquées, conversations runtime de
 * l'utilisateur sur ce runtime repassées en local (08 §3), runtime notifié. Renvoie les ids.
 */
export async function revokeDelegations(
    ctx: ServiceCtx,
    filter: { orgId?: string; userId?: string; delegationId?: string; runtimeId?: string; expiredOnly?: boolean },
    reason: RevokeReason,
): Promise<string[]> {
    const where = {
        status: 'active',
        ...(filter.orgId ? { orgId: filter.orgId } : {}),
        ...(filter.userId ? { userId: filter.userId } : {}),
        ...(filter.delegationId ? { id: filter.delegationId } : {}),
        ...(filter.runtimeId ? { runtimeId: filter.runtimeId } : {}),
        ...(filter.expiredOnly ? { expiresAt: { lte: ctx.now } } : {}),
    };
    const targets = await ctx.db.aiRuntimeDelegation.findMany({ where, select: { id: true, userId: true, runtimeId: true } });
    const done: string[] = [];
    for (const d of targets) {
        // Une erreur sur une délégation n'interrompt pas les suivantes (M1) ; la maintenance
        // (sweepOrphanAuthorizations) termine ce qui serait resté à mi-chemin.
        try {
            if (await revokeOne(ctx, d, reason)) done.push(d.id);
        } catch (error) {
            console.error('[aiRuntime] révocation de délégation interrompue:', errorTag(error));
        }
    }
    return done;
}

async function revokeOne(
    ctx: ServiceCtx,
    d: { id: string; userId: string; runtimeId: string },
    reason: RevokeReason,
): Promise<boolean> {
    const moved = await ctx.db.aiRuntimeDelegation.updateMany({
        where: { id: d.id, status: 'active' },
        data: {
            status: reason === 'expired' ? 'expired' : 'revoked',
            activeKey: null,
            revokedAt: ctx.now,
            revokedReason: reason === 'expired' ? null : reason,
        },
    });
    if (moved.count !== 1) return false;
    await closeAuthorizationsOf(ctx, d.id, EXIT_REASON[reason], reason === 'user_revoked' ? 'user' : 'api');
    await ctx.db.aiRuntimeDelegationEntry.deleteMany({ where: { delegationId: d.id } });
    await ctx.deps.notifyRuntime(d.runtimeId, { type: 'delegation.revoked', userId: d.userId, delegationId: d.id, reason });
    if (USER_REVOKED_REASONS.has(reason)) {
        await ctx.deps.notifyRuntime(d.runtimeId, { type: 'user.revoked', userId: d.userId, until: userRevokedUntil(ctx.now) });
    }
    return true;
}

/**
 * Raisons qui émettent `user.revoked` (00 §6 Q13 = A, L03c) : toute RÉVOCATION de la délégation
 * active d'un utilisateur vers un runtime — il n'en a qu'une par runtime (`activeKey`), la révoquer
 * révoque donc toutes ses délégations vers ce runtime. Pas pour `expired` (fin normale, le runtime
 * efface les clés à `exp` de lui-même) ni `runtime_unpaired` (le runtime reçoit `runtime.unpaired`
 * et son flux est fermé).
 */
const USER_REVOKED_REASONS: ReadonlySet<RevokeReason> = new Set<RevokeReason>([
    'user_revoked', 'admin_revoked', 'member_left', 'member_not_allowed', 'user_banned',
    'org_banned', 'ai_disabled', 'runtime_disabled', 'account_deleted',
]);

/**
 * `until` de `user.revoked` (02 §8) : secondes Unix, BORNE HAUTE de la seconde courante, pour
 * qu'un ticket `srt1` émis dans la même seconde que la révocation (`iat` tronqué) soit refusé lui aussi.
 */
export const userRevokedUntil = (now: Date): number => Math.ceil(now.getTime() / 1000);

/** Sort du régime runtime chaque conversation autorisée par cette délégation, puis clôt les autorisations. */
async function closeAuthorizationsOf(
    ctx: ServiceCtx,
    delegationId: string,
    reason: ExitReason,
    actor: 'user' | 'api',
    options: { keepPaused?: boolean } = {},
): Promise<void> {
    const auths = await ctx.db.aiSessionAuthorization.findMany({
        where: { delegationId, revokedAt: null, activeSessionId: { not: null } },
        select: { sessionId: true },
    });
    // `keepPaused` (12 §11.4, « autres états inchangés ») : après un retrait `autonomy_withdrawn`, seules les conversations
    // `queued` / `running` (jamais mises en pause) et celles finies (`failed`, dont `key_timeout`, `cancelled`) perdent leur autorisation.
    const paused = options.keepPaused
        ? new Set(
              (
                  await ctx.db.aiChatSession.findMany({
                      where: { id: { in: auths.map((a) => a.sessionId) }, regime: 'runtime', status: { notIn: ['queued', 'running', 'failed', 'cancelled'] } },
                      select: { id: true },
                  })
              ).map((s) => s.id),
          )
        : new Set<string>();
    for (const a of auths) {
        if (paused.has(a.sessionId)) continue;
        try {
            await exitRuntimeRegime(ctx, a.sessionId, reason, actor);
        } catch (error) {
            console.error('[aiRuntime] sortie du régime runtime interrompue:', errorTag(error));
        }
    }
    // Filet : toute autorisation encore rattachée à cette délégation est close.
    await ctx.db.aiSessionAuthorization.updateMany({
        where: { delegationId, revokedAt: null, ...(paused.size ? { sessionId: { notIn: [...paused] } } : {}) },
        data: { activeSessionId: null, revokedAt: ctx.now, revokedReason: reason },
    });
}

/**
 * Maintenance (M1) : autorisations actives dont la délégation n'est plus active ou a expiré
 * (révocation interrompue, course bascule/révocation) → conversations repassées en local.
 */
export async function sweepOrphanAuthorizations(ctx: ServiceCtx): Promise<number> {
    const auths = await ctx.db.aiSessionAuthorization.findMany({
        where: { revokedAt: null, activeSessionId: { not: null } },
        select: { delegationId: true },
    });
    const ids = [...new Set(auths.map((a) => a.delegationId))];
    if (!ids.length) return 0;
    const live = await ctx.db.aiRuntimeDelegation.findMany({
        where: { id: { in: ids }, status: 'active', expiresAt: { gt: ctx.now } },
        select: { id: true },
    });
    const liveIds = new Set(live.map((d) => d.id));
    // Exception (PC45, 12 §11.4) : délégation révoquée `autonomy_withdrawn` : les conversations en pause
    // (`awaiting_key` `delegation:<runtimeId>`) et celles dans un autre état (`awaiting_confirmation`, `idle`…) gardent
    // leur autorisation jusqu'au dépôt suivant ou à `key_timeout` ; `queued` / `running` (jamais en pause) et les
    // conversations finies restent closes.
    const withdrawn = await ctx.db.aiRuntimeDelegation.findMany({
        where: { id: { in: ids }, status: 'revoked', revokedReason: AUTONOMY_WITHDRAWN },
        select: { id: true },
    });
    const withdrawnIds = new Set(withdrawn.map((d) => d.id));
    let closed = 0;
    for (const id of ids) {
        if (liveIds.has(id)) continue;
        try {
            if (withdrawnIds.has(id)) {
                await closeAuthorizationsOf(ctx, id, 'delegation_revoked', 'api', { keepPaused: true });
                closed++;
                continue;
            }
            await closeAuthorizationsOf(ctx, id, 'delegation_revoked', 'api');
            closed++;
        } catch (error) {
            console.error('[aiRuntime] autorisations orphelines non closes:', errorTag(error));
        }
    }
    return closed;
}

/**
 * Maintenance (M1) : délégation active d'un utilisateur qui n'est plus membre de l'org (dépôt
 * concurrent d'un départ) → révoquée (`member_left`).
 */
export async function sweepOrphanDelegations(ctx: ServiceCtx): Promise<number> {
    const active = await ctx.db.aiRuntimeDelegation.findMany({ where: { status: 'active' }, select: { userId: true, orgId: true } });
    let revoked = 0;
    const seen = new Set<string>();
    for (const d of active) {
        const key = `${d.userId}|${d.orgId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const member = await ctx.db.orgMember.findFirst({ where: { organizationId: d.orgId, userId: d.userId }, select: { id: true } });
        if (!member) revoked += (await revokeDelegations(ctx, { orgId: d.orgId, userId: d.userId }, 'member_left')).length;
    }
    return revoked;
}

/**
 * M2 (L03b) : fait respecter l'état IA de l'org par ses délégations actives. Appelée après tout
 * changement de cet état (enregistrement des modules / de la config IA, bannissement, levée) et
 * par la maintenance (filet : écriture hors de ces routes, autre instance). Idempotente.
 *   - org bannie → toutes révoquées (`org_banned`) ;
 *   - module IA coupé (`features` sans `ai` ou `activeModules.ai !== true`) → `ai_disabled` ;
 *   - mode runtime désactivé (`aiConfig.runtime` absent ou `enabled: false`) → `runtime_disabled` ;
 *   - sinon, délégation d'un membre absent de `allowedMembers` → `member_not_allowed`.
 * Le second verrou refusait déjà ces requêtes du canal ; ici les délégations cessent aussi d'être
 * listées (`GET /delegations`, `current`) et les conversations repassent en local (08 §3).
 */
export async function enforceOrgRuntimePolicy(ctx: ServiceCtx, orgId: string): Promise<{ reason: PolicyRevokeReason | null; revoked: string[] }> {
    const active = await ctx.db.aiRuntimeDelegation.findMany({ where: { orgId, status: 'active' }, select: { userId: true } });
    if (!active.length) return { reason: null, revoked: [] };
    const org = await ctx.db.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true, bannedAt: true } });
    // Org supprimée : la cascade emporte les délégations, rien à faire ici.
    if (!org) return { reason: null, revoked: [] };
    const features = Array.isArray(org.features) ? (org.features as unknown[]) : [];
    const modules = (org.activeModules ?? {}) as Record<string, unknown>;
    let orgWide: PolicyRevokeReason | null = null;
    if (org.bannedAt) orgWide = 'org_banned';
    else if (!features.includes('ai') || modules.ai !== true) orgWide = 'ai_disabled';
    const policy = orgWide ? null : await ctx.deps.readPolicy(modules.aiConfig);
    if (policy && !policy.enabled) orgWide = 'runtime_disabled';
    if (orgWide) return { reason: orgWide, revoked: await revokeDelegations(ctx, { orgId }, orgWide) };

    // Liste des membres : politique `runtime_mode` en base si elle existe, sinon `aiConfig.runtime` (12 §11.2, §11.5).
    const holders = [...new Set(active.map((d) => d.userId))];
    const policyRow = await ctx.db.aiFeaturePolicy.findFirst({ where: { orgId, feature: 'runtime_mode' }, select: { mode: true } });
    let removed: string[];
    if (!policyRow) {
        const allowed = policy?.allowedMembers ?? 'all';
        if (allowed === 'all') return { reason: null, revoked: [] };
        const bounded = boundedConfigMembers(allowed); // même liste que `isRuntimeModeAllowed`
        removed = holders.filter((userId) => !bounded.includes(userId));
    } else if (policyRow.mode === 'all') {
        return { reason: null, revoked: [] };
    } else if (policyRow.mode === 'list') {
        const listed = await ctx.db.aiFeaturePolicyMember.findMany({
            where: { orgId, feature: 'runtime_mode', userId: { in: holders } },
            select: { userId: true },
        });
        const ok = new Set(listed.map((m) => m.userId));
        removed = holders.filter((userId) => !ok.has(userId));
    } else {
        removed = holders; // `none` (ou valeur inconnue : refus)
    }
    const revoked: string[] = [];
    for (const userId of removed) revoked.push(...(await revokeDelegations(ctx, { orgId, userId }, 'member_not_allowed')));
    return { reason: revoked.length ? 'member_not_allowed' : null, revoked };
}

const AUTONOMY_SWEEP_USERS_PER_ORG = 1000;
const AUTONOMY_SWEEP_CHUNK = 100;

/**
 * Filet du §11.4 : toute délégation `auto` active dont l'autonomie n'est plus « autorisée et activée » est retirée
 * comme au retrait normal (`autonomy_withdrawn`, conversations en pause), dans une transaction par lot de 100 personnes.
 * Renvoie le nombre de délégations révoquées.
 */
export async function enforceAutonomyPolicy(ctx: ServiceCtx, orgId: string): Promise<number> {
    const autos = await ctx.db.aiRuntimeDelegation.findMany({
        where: { orgId, status: 'active', mandateVersion: { gte: 2 }, mode: 'auto' },
        select: { userId: true },
        take: AUTONOMY_SWEEP_USERS_PER_ORG,
    });
    const denied: string[] = [];
    for (const userId of new Set(autos.map((d) => d.userId))) {
        const decision = await ctx.deps.isFeatureAllowed(orgId, userId, 'autonomous_mode');
        if (!decision.allowed || !decision.enabled) denied.push(userId);
    }
    let revoked = 0;
    for (let i = 0; i < denied.length; i += AUTONOMY_SWEEP_CHUNK) {
        const userIds = denied.slice(i, i + AUTONOMY_SWEEP_CHUNK);
        let effects: WithdrawalEffects = EMPTY_WITHDRAWAL;
        await ctx.db.$transaction(async (tx) => {
            effects = await withdrawAutonomy(tx, ctx.now, orgId, 'system', { userIds, removeOptIns: false });
        }, { timeout: 20_000, maxWait: 5_000 });
        await runWithdrawalEffects(ctx, orgId, effects);
        revoked += effects.delegations.length;
    }
    return revoked;
}

/** Maintenance (M2) : `enforceOrgRuntimePolicy` pour chaque org qui a des délégations actives. */
export async function sweepPolicyViolations(ctx: ServiceCtx): Promise<number> {
    const active = await ctx.db.aiRuntimeDelegation.findMany({ where: { status: 'active' }, select: { orgId: true } });
    let revoked = 0;
    for (const orgId of new Set(active.map((d) => d.orgId))) {
        try {
            revoked += (await enforceOrgRuntimePolicy(ctx, orgId)).revoked.length;
            revoked += await enforceAutonomyPolicy(ctx, orgId);
        } catch (error) {
            console.error('[aiRuntime] politique runtime non appliquée:', errorTag(error));
        }
    }
    return revoked;
}

/**
 * Utilisateur banni de la plateforme (00 §6 Q17 = C, L03c) : TOUTES ses délégations, dans toutes
 * ses orgs, sont révoquées (`user_banned`). Le second verrou et `loadAuthorizedConversation`
 * refusent déjà ses requêtes (`auth_invalid`) ; ici le runtime efface ses clés et ses
 * conversations repassent en local. La levée du bannissement ne restaure rien.
 */
export async function revokeBannedUserDelegations(ctx: ServiceCtx, userId: string): Promise<string[]> {
    const user = await ctx.db.user.findUnique({ where: { id: userId }, select: { bannedAt: true } });
    if (!user?.bannedAt) return [];
    return revokeDelegations(ctx, { userId }, 'user_banned');
}

/** Maintenance (Q17, filet) : délégations actives d'un utilisateur banni → révoquées (`user_banned`). */
export async function sweepBannedUserDelegations(ctx: ServiceCtx): Promise<number> {
    const active = await ctx.db.aiRuntimeDelegation.findMany({ where: { status: 'active' }, select: { userId: true } });
    const userIds = [...new Set(active.map((d) => d.userId))];
    if (!userIds.length) return 0;
    const banned = await ctx.db.user.findMany({ where: { id: { in: userIds }, bannedAt: { not: null } }, select: { id: true } });
    let revoked = 0;
    for (const u of banned) {
        try {
            revoked += (await revokeDelegations(ctx, { userId: u.id }, 'user_banned')).length;
        } catch (error) {
            console.error('[aiRuntime] délégations d’un utilisateur banni non révoquées:', errorTag(error));
        }
    }
    return revoked;
}

/** Révocation par un admin : délégation de cette org (03 §8). */
export async function adminRevokeDelegation(ctx: ServiceCtx, orgId: string, delegationId: string): Promise<Result<{ revoked: boolean }>> {
    const d = await ctx.db.aiRuntimeDelegation.findFirst({ where: { id: delegationId, orgId }, select: { id: true } });
    if (!d) return err('not_found');
    const done = await revokeDelegations(ctx, { orgId, delegationId }, 'admin_revoked');
    return ok({ revoked: done.length > 0 });
}

/** Mandat public (03 §10) : tout membre de l'org ; l'enveloppe elle-même n'est jamais servie. */
export async function getMandate(ctx: ServiceCtx, orgId: string, delegationId: string) {
    const d = await ctx.db.aiRuntimeDelegation.findFirst({
        where: { id: delegationId, orgId },
        select: {
            id: true, userId: true, orgId: true, runtimeId: true, scope: true, issuedAt: true, expiresAt: true,
            wrapHash: true, mandateSignature: true, mandateVersion: true, mode: true, ownerRsaSpkiHex: true, ownerEncKeyFp: true,
        },
    });
    if (!d) return null;
    const runtime = await ctx.db.aiRuntime.findUnique({ where: { id: d.runtimeId }, select: { certificate: true } });
    return {
        delegationId: d.id,
        userId: d.userId,
        orgId: d.orgId,
        runtimeId: d.runtimeId,
        scope: d.scope,
        iat: toSecs(d.issuedAt),
        exp: toSecs(d.expiresAt),
        wrapHash: d.wrapHash,
        signature: d.mandateSignature,
        // Mandat v2 (03 §4.1) / v3 (D41) : `plan` et `null` pour une délégation v1.
        version: d.mandateVersion,
        mode: d.mandateVersion >= 2 ? d.mode : 'plan',
        ownerRsaSpkiHex: d.mandateVersion === 2 ? d.ownerRsaSpkiHex : null,
        ownerEncKeyFp: d.mandateVersion === 3 ? d.ownerEncKeyFp : null,
        certificate: runtime?.certificate ?? null,
    };
}

/**
 * Perte d'accès à un espace (revokeSpaceMembership) : retire des délégations actives de ces
 * utilisateurs les entrées de l'espace et de ses salons, puis notifie le runtime (03 §8).
 */
export async function removeEntriesForSpace(
    ctx: ServiceCtx,
    userIds: string[],
    spaceId: string,
    threadIds: string[],
): Promise<void> {
    if (!userIds.length) return;
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { userId: { in: userIds }, status: 'active' },
        select: { id: true, runtimeId: true },
    });
    for (const d of delegations) {
        const where = {
            delegationId: d.id,
            OR: [{ kind: 'space', ref: spaceId }, ...(threadIds.length ? [{ kind: 'thread', ref: { in: threadIds } }] : [])],
        };
        const gone = await ctx.db.aiRuntimeDelegationEntry.findMany({ where, select: { kind: true, ref: true, version: true } });
        if (!gone.length) continue;
        await ctx.db.aiRuntimeDelegationEntry.deleteMany({ where });
        await ctx.deps.notifyRuntime(d.runtimeId, {
            type: 'delegation.entries_removed',
            delegationId: d.id,
            entries: gone.map((g) => ({ kind: g.kind as 'thread' | 'space' | 'conv' | 'memory', ref: g.ref, version: g.version })),
        });
    }
}


/**
 * Retrait d'accès à un salon (remove_thread_members) : retire des délégations actives de ces utilisateurs
 * l'entrée `thread:<id>`, puis notifie le runtime (03 §8).
 */
export async function removeEntriesForThread(ctx: ServiceCtx, userIds: string[], threadId: string): Promise<void> {
    if (!userIds.length) return;
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { userId: { in: userIds }, status: 'active' },
        select: { id: true, runtimeId: true },
    });
    for (const d of delegations) {
        const where = { delegationId: d.id, kind: 'thread', ref: threadId };
        const gone = await ctx.db.aiRuntimeDelegationEntry.findMany({ where, select: { kind: true, ref: true, version: true } });
        if (!gone.length) continue;
        await ctx.db.aiRuntimeDelegationEntry.deleteMany({ where });
        await ctx.deps.notifyRuntime(d.runtimeId, {
            type: 'delegation.entries_removed',
            delegationId: d.id,
            entries: gone.map((g) => ({ kind: g.kind as 'thread' | 'space' | 'conv' | 'memory', ref: g.ref, version: g.version })),
        });
    }
}

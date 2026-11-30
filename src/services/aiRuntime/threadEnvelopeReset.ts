import type { PermissionResult } from '@/utils/getPermission.js';
import { err, errorTag, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { threadOrg } from './conversationE2ee.js';
import { ID_PATTERN } from './conversationValidation.js';
import { isAutoDelegation, isAutonomyPermitted } from './autonomy.js';

/**
 * Réparation d'une enveloppe `rt1` fausse (00 §6 Q21, décision PC23 : « la solution qui fixe le
 * problème » ; L03d). Option retenue : C (réinitialisation par un humain autorisé, journalisée) +
 * nouvelle pose par le runtime créateur, qui détient la clé du salon.
 *
 * Pourquoi pas B (remplacement par le runtime tant qu'aucun client n'a épinglé) : l'API ne sait pas
 * si un client a épinglé (l'épinglage est local), et un runtime fautif pourrait remplacer en boucle ;
 * la décision de remettre en cause une enveloppe revient à un humain qui constate le refus. Pourquoi
 * pas C seul (suppression) : le salon resterait en TOFU pour toujours ; la nouvelle pose rétablit la
 * preuve d'origine. La sécurité ne repose pas sur l'API : toute nouvelle enveloppe reste signée par
 * la clé `csk` du runtime certifié (vérifiée par les clients contre le certificat épinglé) et
 * `commitment` est vérifié contre la clé réelle ; un serveur malveillant ne peut que réinitialiser,
 * jamais forger.
 *
 * Qui : un administrateur de l'org (propriétaire ou `ORG_AI`), ou le délégant pour qui le runtime a
 * créé le salon (propriétaire des ThreadKey `rt1:<sa délégation>`) — dans les deux cas avec l'accès
 * ACTUEL au salon (relecture M2). Salon inconnu, d'une autre org ou inaccessible : `forbidden`.
 * Effets, sur toutes les ThreadKey `rt1:` du salon qui portent une enveloppe :
 *   - `commitment` et `signature` remis à null ; `envelopeResetAt` = maintenant,
 *     `envelopeResetBy` = auteur (champs servis aux clients : une enveloppe épinglée qui disparaît ou
 *     change est signalée, jamais acceptée en silence) ;
 *   - socket `thread:key-envelope-reset` `{ orgId, threadId, resetAt, resetBy }` : membres d'un
 *     salon privé, `space:<id>` pour un salon d'espace, `org:<id>` sinon ;
 *   - flux du runtime de chaque délégation créatrice : `thread.envelope_reset { threadId, userId,
 *     delegationId }` (`delegationId` = délégation ACTIVE du délégant vers ce runtime, à signer) → le runtime repose par `POST /e2ee/threads/:threadId/key-envelope/repose`
 *     (route S, sans conversation ni bail : conversationE2ee.ts, relecture I2).
 * Refus préalable (relecture I2) : runtime créateur désappairé, ou aucune délégation active du délégant
 * vers lui → `409 repose_unavailable`, rien n'est modifié.
 * Journal : `AiThreadEnvelopeEvent` (`type: 'reset'`, auteur, nombre de clés), écrit dans la même
 * transaction ; la nouvelle pose y ajoute `type: 'repose'` (relecture M4).
 */

export interface EnvelopeResetResult {
    threadId: string;
    /** Nombre de ThreadKey dont l'enveloppe a été retirée. */
    reset: number;
    envelopeResetAt: string;
}

const RT1_PREFIX = 'rt1:';

export interface EnvelopeReposer {
    runtimeId: string;
    userId: string;
    activeDelegationId: string;
}

/**
 * Règle unique de « qui peut reposer » (relecture I2), partagée par la réinitialisation et par la route
 * S des réinitialisations en attente (L03f) : pour chaque délégation créatrice, son runtime doit être
 * encore appairé (actif, même org) et son délégant doit avoir une délégation ACTIVE et non expirée vers
 * lui, dans l'org, et cette délégation doit être `auto` et autorisée par la politique (12 §10.4).
 * `activeDelegationId` est celle à signer. Une paire (runtime, délégant) une seule fois.
 */
export async function activeReposers(
    ctx: ServiceCtx,
    orgId: string,
    delegations: ReadonlyArray<{ runtimeId: string; userId: string }>,
): Promise<EnvelopeReposer[]> {
    const reposers: EnvelopeReposer[] = [];
    for (const d of delegations) {
        const runtime = await ctx.db.aiRuntime.findUnique({ where: { id: d.runtimeId }, select: { status: true, orgId: true } });
        if (!runtime || runtime.status !== 'active' || runtime.orgId !== orgId) continue;
        const active = await ctx.db.aiRuntimeDelegation.findFirst({
            where: { userId: d.userId, runtimeId: d.runtimeId, orgId, status: 'active', expiresAt: { gt: ctx.now } },
            select: { id: true, mandateVersion: true, mode: true },
        });
        // 12 §10.4 : seules les délégations `auto` autorisées par la politique reposent une enveloppe `rt1`
        // (un client n'accepte plus une enveloppe `rt1` sous un mandat `plan`).
        if (active && !isAutoDelegation(active)) continue;
        if (active && !(await isAutonomyPermitted(ctx, orgId, d.userId))) continue;
        if (active && !reposers.some((r) => r.runtimeId === d.runtimeId && r.userId === d.userId)) {
            reposers.push({ runtimeId: d.runtimeId, userId: d.userId, activeDelegationId: active.id });
        }
    }
    return reposers;
}
const isAdmin = (perm: PermissionResult): boolean => perm.isOwner || perm.permissions['ORG_AI'] === true;

export async function resetRuntimeThreadEnvelope(
    ctx: ServiceCtx,
    input: { orgId: string; userId: string; perm: PermissionResult; threadId: string },
): Promise<Result<EnvelopeResetResult>> {
    const { orgId, userId, perm, threadId } = input;
    // Relecture M2 (décision de l'utilisateur) : accès ACTUEL au salon exigé de TOUS, administrateur
    // compris, et vérifié AVANT toute autre information. Salon inconnu, d'une autre org ou sans accès :
    // une seule réponse (`forbidden`), pour n'ouvrir aucun oracle d'existence ni de nature du salon.
    if (!ID_PATTERN.test(threadId) || (await threadOrg(ctx, threadId)) !== orgId) return err('forbidden');
    if (!(await ctx.deps.requireThreadAccess(userId, threadId)).ok) return err('forbidden');
    // Rotation des clés (docs/plan/14 §5.2) : l'enveloppe `rt1` ne concerne que la version 1 ; sur un salon renouvelé,
    // elle n'existe plus sur aucune copie.
    const renewed = await ctx.db.thread.findUnique({ where: { id: threadId }, select: { keyVersion: true } });
    if (renewed && renewed.keyVersion >= 2) return err('key_rotated');

    const keys = await ctx.db.threadKey.findMany({
        where: { threadId, creatorId: { startsWith: RT1_PREFIX } },
        select: { creatorId: true, commitment: true, signature: true },
    });
    if (!keys.length) return err('not_found'); // salon qui n'a pas été créé par un runtime

    const delegationIds = [...new Set(keys.map((k) => String(k.creatorId).slice(RT1_PREFIX.length)))];
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { id: { in: delegationIds }, orgId },
        select: { id: true, userId: true, runtimeId: true },
    });

    // Administrateur de l'org ou délégant créateur (l'accès au salon est déjà vérifié ci-dessus).
    if (!isAdmin(perm) && !delegations.some((d) => d.userId === userId)) return err('forbidden');

    if (!keys.some((k) => k.commitment !== null || k.signature !== null)) return err('envelope_not_set');

    // Relecture I2 : jamais de salon cassé sans voie de retour. La nouvelle pose exige le runtime
    // créateur encore appairé (actif, même org) et une délégation ACTIVE du délégant vers lui.
    const reposers = await activeReposers(ctx, orgId, delegations);
    if (!reposers.length) return err('repose_unavailable');

    const resetAt = ctx.now;
    // Écriture et évènement persistant (relecture M4) dans la même transaction.
    const count = await ctx.db.$transaction(async (tx) => {
        const { count: n } = await tx.threadKey.updateMany({
            where: {
                threadId,
                creatorId: { startsWith: RT1_PREFIX },
                OR: [{ commitment: { not: null } }, { signature: { not: null } }],
            },
            data: { commitment: null, signature: null, envelopeDelegationId: null, envelopeResetAt: resetAt, envelopeResetBy: userId },
        });
        if (n > 0) {
            await tx.aiThreadEnvelopeEvent.create({ data: { threadId, orgId, type: 'reset', actor: 'user', actorId: userId, keys: n, createdAt: resetAt } });
        }
        return n;
    });
    if (count === 0) return err('envelope_not_set'); // course perdue contre une autre réinitialisation

    // Salles de newMessageNotif.ts (relecture M3) : membres d'un salon privé, salle de l'espace pour un
    // salon d'espace, salle de l'org sinon.
    const thread = await ctx.db.thread.findUnique({ where: { id: threadId }, select: { isPrivate: true, membersId: true, workspaceId: true } });
    const rooms = thread?.isPrivate
        ? thread.membersId.map((id) => `user:${id}`)
        : thread?.workspaceId ? [`space:${thread.workspaceId}`] : [`org:${orgId}`];
    try {
        await ctx.deps.emitThreadEnvelopeReset(rooms, { orgId, threadId, resetAt: resetAt.toISOString(), resetBy: userId });
    } catch (error) {
        console.error('[aiRuntime] thread:key-envelope-reset non émis:', errorTag(error));
    }
    // `delegationId` = délégation ACTIVE avec laquelle reposer (celle que la route de repose exige).
    for (const r of reposers) {
        await ctx.deps.notifyRuntime(r.runtimeId, { type: 'thread.envelope_reset', threadId, userId: r.userId, delegationId: r.activeDelegationId });
    }
    return ok({ threadId, reset: count, envelopeResetAt: resetAt.toISOString() });
}

// ---------------------------------------------------------------------------
// Réinitialisations en attente (L03f, PC31) : relues par le runtime à chaque reconnexion
// ---------------------------------------------------------------------------

export interface PendingEnvelopeReset {
    threadId: string;
    userId: string;
    delegationId: string;
    resetAt: string;
}

export interface PendingEnvelopeResetsPage {
    items: PendingEnvelopeReset[];
    nextCursor: string | null;
}

interface ResetCursor {
    t: number;
    th: string;
    u: string;
}

const encodeCursor = (c: ResetCursor): string => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(raw: string): ResetCursor | null {
    try {
        const v: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
        if (typeof v !== 'object' || v === null) return null;
        const { t, th, u } = v as Record<string, unknown>;
        return typeof t === 'number' && Number.isFinite(t) && typeof th === 'string' && typeof u === 'string' ? { t, th, u } : null;
    } catch {
        return null;
    }
}

/**
 * `GET /e2ee/threads/envelope-resets` (route S seule). `notifyRuntime(thread.envelope_reset)` n'est qu'un
 * réveil : un runtime hors ligne le perd, et une seconde réinitialisation donnerait `envelope_not_set`.
 * Le runtime relit donc ici, à chaque reconnexion, les paires (salon, délégant) à reposer. Une paire est
 * servie si ET SEULEMENT SI :
 *   - une ThreadKey `rt1:<d>` du salon désigne une délégation de CE runtime et de SON org, avec
 *     `envelopeResetAt` non nul et `commitment` comme `signature` nuls ;
 *   - le salon est de l'org du runtime ;
 *   - le délégant n'est pas banni et a accès au salon maintenant (comme la route de repose) ;
 *   - il a une délégation active et non expirée vers ce runtime (`activeReposers`, règle de la
 *     réinitialisation) : c'est le `delegationId` à signer.
 * Rien d'autre n'est exposé (ni clé, ni enveloppe, ni contenu). Ordre stable : `resetAt`, `threadId`
 * (puis `userId`, pour départager). Curseur opaque (base64url).
 */
export async function listPendingEnvelopeResets(
    ctx: ServiceCtx,
    rt: { runtimeId: string; orgId: string },
    limit: number,
    cursor: string | undefined,
): Promise<Result<PendingEnvelopeResetsPage>> {
    const after = cursor === undefined ? null : decodeCursor(cursor);
    if (cursor !== undefined && !after) return err('invalid_body');

    // Délégations de CE runtime et de SON org : seules leurs ThreadKey `rt1:` sont lues.
    const delegations = await ctx.db.aiRuntimeDelegation.findMany({
        where: { runtimeId: rt.runtimeId, orgId: rt.orgId },
        select: { id: true, userId: true },
    });
    if (!delegations.length) return ok({ items: [], nextCursor: null });
    const owner = new Map(delegations.map((d) => [`${RT1_PREFIX}${d.id}`, d.userId]));

    const keys = await ctx.db.threadKey.findMany({
        where: { envelopeResetAt: { not: null }, creatorId: { in: [...owner.keys()] }, commitment: null, signature: null },
        select: { threadId: true, creatorId: true, envelopeResetAt: true },
    });

    // Une paire (salon, délégant) par réinitialisation ; `resetAt` = la plus ancienne de ses clés.
    const pairs = new Map<string, { threadId: string; userId: string; resetAt: number }>();
    for (const k of keys) {
        const userId = owner.get(String(k.creatorId));
        if (userId === undefined || !k.envelopeResetAt) continue;
        const at = k.envelopeResetAt.getTime();
        const id = `${k.threadId}\u0000${userId}`;
        const known = pairs.get(id);
        if (!known) pairs.set(id, { threadId: k.threadId, userId, resetAt: at });
        else if (at < known.resetAt) known.resetAt = at;
    }
    const ordered = [...pairs.values()]
        .sort((a, b) => a.resetAt - b.resetAt || (a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0) || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
        .filter((p) => !after || p.resetAt > after.t
            || (p.resetAt === after.t && (p.threadId > after.th || (p.threadId === after.th && p.userId > after.u))));

    // Budget de paires EXAMINÉES par appel (écartées comprises) : le coût d'une page reste borné même si
    // beaucoup de paires sont inéligibles. Budget épuisé : on rend les items trouvés et un curseur placé
    // après la dernière paire examinée, pour que le parcours avance (les paires écartées ne se revoient
    // qu'au prochain parcours complet).
    const budget = Math.min(4 * limit, 2000);
    const userCreators = new Map<string, string[]>();
    for (const [creatorId, userId] of owner) userCreators.set(userId, [...(userCreators.get(userId) ?? []), creatorId]);
    // Caches par appel.
    const orgOf = new Map<string, string | null>();
    const bannedOf = new Map<string, boolean>();
    const reposerOf = new Map<string, string | null>();

    const items: PendingEnvelopeReset[] = [];
    let last: ResetCursor | null = null;
    let examined = 0;
    let more = false;
    for (const p of ordered) {
        if (items.length === limit || examined === budget) { more = true; break; }
        examined++;
        last = { t: p.resetAt, th: p.threadId, u: p.userId };
        if (!orgOf.has(p.threadId)) orgOf.set(p.threadId, (await threadOrg(ctx, p.threadId)) ?? null);
        if (orgOf.get(p.threadId) !== rt.orgId) continue;
        if (!bannedOf.has(p.userId)) {
            const user = await ctx.db.user.findUnique({ where: { id: p.userId }, select: { bannedAt: true } });
            bannedOf.set(p.userId, !user || !!user.bannedAt);
        }
        if (bannedOf.get(p.userId)) continue;
        if (!(await ctx.deps.requireThreadAccess(p.userId, p.threadId)).ok) continue;
        if (!reposerOf.has(p.userId)) {
            const [reposer] = await activeReposers(ctx, rt.orgId, [{ runtimeId: rt.runtimeId, userId: p.userId }]);
            reposerOf.set(p.userId, reposer?.activeDelegationId ?? null);
        }
        const delegationId = reposerOf.get(p.userId);
        if (!delegationId) continue;
        // Même règle que `reposeRuntimeThreadEnvelope` : une autre clé réinitialisée du même délégant qui
        // porte déjà une enveloppe donnerait `envelope_exists` à la repose, la paire n'est donc pas servie.
        const posed = await ctx.db.threadKey.findFirst({
            where: {
                threadId: p.threadId,
                creatorId: { in: userCreators.get(p.userId) ?? [] },
                envelopeResetAt: { not: null },
                OR: [{ commitment: { not: null } }, { signature: { not: null } }],
            },
            select: { id: true },
        });
        if (posed) continue;
        items.push({ threadId: p.threadId, userId: p.userId, delegationId, resetAt: new Date(p.resetAt).toISOString() });
    }
    return ok({ items, nextCursor: more && last ? encodeCursor(last) : null });
}

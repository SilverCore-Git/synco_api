import type { PermissionResult } from '@/utils/getPermission.js';
import { err, errorTag, ok, type Result, type ServiceCtx } from './conversationResult.js';
import { threadOrg } from './conversationE2ee.js';
import { ID_PATTERN } from './conversationValidation.js';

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
    const reposers: Array<{ runtimeId: string; userId: string; activeDelegationId: string }> = [];
    for (const d of delegations) {
        const runtime = await ctx.db.aiRuntime.findUnique({ where: { id: d.runtimeId }, select: { status: true, orgId: true } });
        if (!runtime || runtime.status !== 'active' || runtime.orgId !== orgId) continue;
        const active = await ctx.db.aiRuntimeDelegation.findFirst({
            where: { userId: d.userId, runtimeId: d.runtimeId, orgId, status: 'active', expiresAt: { gt: ctx.now } },
            select: { id: true },
        });
        if (active && !reposers.some((r) => r.runtimeId === d.runtimeId && r.userId === d.userId)) {
            reposers.push({ runtimeId: d.runtimeId, userId: d.userId, activeDelegationId: active.id });
        }
    }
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

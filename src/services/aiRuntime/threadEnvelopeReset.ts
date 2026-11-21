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
 * créé le salon (propriétaire des ThreadKey `rt1:<sa délégation>`), s'il a encore accès au salon.
 * Effets, sur toutes les ThreadKey `rt1:` du salon qui portent une enveloppe :
 *   - `commitment` et `signature` remis à null ; `envelopeResetAt` = maintenant,
 *     `envelopeResetBy` = auteur (champs servis aux clients : une enveloppe épinglée qui disparaît ou
 *     change est signalée, jamais acceptée en silence) ;
 *   - socket `thread:key-envelope-reset` `{ orgId, threadId, resetAt, resetBy }` aux mêmes salles que
 *     `thread:created` ;
 *   - flux du runtime de chaque délégation créatrice : `thread.envelope_reset { threadId, userId,
 *     delegationId }` → le runtime repose par `POST /e2ee/threads/:threadId/key-envelope`.
 * Journal : les deux champs ci-dessus (dernière réinitialisation) et une ligne de journal serveur
 * (identifiants seulement, aucun secret).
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
    // Salon inconnu ou d'une autre org : même réponse.
    if (!ID_PATTERN.test(threadId) || (await threadOrg(ctx, threadId)) !== orgId) return err('not_found');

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

    let allowed = isAdmin(perm);
    if (!allowed && delegations.some((d) => d.userId === userId)) {
        allowed = (await ctx.deps.requireThreadAccess(userId, threadId)).ok;
    }
    if (!allowed) return err('forbidden');

    if (!keys.some((k) => k.commitment !== null || k.signature !== null)) return err('envelope_not_set');

    const resetAt = ctx.now;
    const { count } = await ctx.db.threadKey.updateMany({
        where: {
            threadId,
            creatorId: { startsWith: RT1_PREFIX },
            OR: [{ commitment: { not: null } }, { signature: { not: null } }],
        },
        data: { commitment: null, signature: null, envelopeDelegationId: null, envelopeResetAt: resetAt, envelopeResetBy: userId },
    });
    if (count === 0) return err('envelope_not_set'); // course perdue contre une autre réinitialisation

    console.info('[aiRuntime] enveloppe rt1 réinitialisée', { orgId, threadId, by: userId, keys: count });

    const thread = await ctx.db.thread.findUnique({ where: { id: threadId }, select: { isPrivate: true, membersId: true } });
    const rooms = thread?.isPrivate ? thread.membersId.map((id) => `user:${id}`) : [`org:${orgId}`];
    try {
        await ctx.deps.emitThreadEnvelopeReset(rooms, { orgId, threadId, resetAt: resetAt.toISOString(), resetBy: userId });
    } catch (error) {
        console.error('[aiRuntime] thread:key-envelope-reset non émis:', errorTag(error));
    }
    for (const d of delegations) {
        await ctx.deps.notifyRuntime(d.runtimeId, { type: 'thread.envelope_reset', threadId, userId: d.userId, delegationId: d.id });
    }
    return ok({ threadId, reset: count, envelopeResetAt: resetAt.toISOString() });
}

import { invalidateOrgAiState } from './runtimeStore.js';
import { defaultConversationDeps, type ConversationDeps } from './conversationDeps.js';
import { errorTag, makeCtx } from './conversationResult.js';
import { enforceOrgRuntimePolicy, revokeBannedUserDelegations } from './delegationService.js';

/**
 * Point d'appel unique après un changement de l'état IA d'une org (L03b, relecture M2 de L03) :
 *   - modules ou configuration IA enregistrés (`PATCH /api/orgs/:orgId`, routes/orgs.ts) ;
 *   - abonnement modifié par un super-admin (`PATCH /api/admin/organizations/:id`, `features`) ;
 *   - bannissement / levée du bannissement de l'org (routes/admin.ts).
 *
 * 1. Invalide le cache de 5 s de l'état IA de l'org lu par le second verrou (runtimeStore.ts) : le
 *    refus est opposable dès la requête suivante du runtime.
 * 2. Révoque les délégations que l'état ne permet plus (`enforceOrgRuntimePolicy`).
 *
 * Ne lève jamais : l'écriture de l'appelant est déjà faite, et la maintenance (60 s) rejoue la
 * même règle (`sweepPolicyViolations`) si cette passe échoue.
 */
export async function onOrgAiStateChanged(orgId: string, deps: ConversationDeps = defaultConversationDeps): Promise<void> {
    invalidateOrgAiState(orgId);
    try {
        await enforceOrgRuntimePolicy(await makeCtx(deps), orgId);
    } catch (error) {
        console.error('[aiRuntime] politique runtime non appliquée après changement de l’org:', errorTag(error));
    }
}

/**
 * Après le bannissement d'un UTILISATEUR de la plateforme (`POST /api/admin/users/:id/ban`,
 * 00 §6 Q17 = C, L03c) : révoque toutes ses délégations (`user_banned`). Le refus immédiat est
 * assuré par le second verrou (`isUserBanned`, cache de banService invalidé par la route) et par
 * `loadAuthorizedConversation` (lecture en base). Ne lève jamais : le bannissement est déjà
 * enregistré, et la maintenance rejoue la révocation (`sweepBannedUserDelegations`).
 */
export async function onUserBanned(userId: string, deps: ConversationDeps = defaultConversationDeps): Promise<void> {
    try {
        await revokeBannedUserDelegations(await makeCtx(deps), userId);
    } catch (error) {
        console.error('[aiRuntime] délégations non révoquées après bannissement:', errorTag(error));
    }
}

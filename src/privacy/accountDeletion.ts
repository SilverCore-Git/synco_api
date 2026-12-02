import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { deletePersonalProvidersOf } from '@/services/ai/personalProviders.js';
import { deleteUserPolicyRows } from '@/services/aiRuntime/featurePolicyCleanup.js';
import { deleteMemoryOfUser } from '@/services/ai/memory/memoryLifecycle.js';
import { subjectHash } from './subjectHash.js';

/**
 * Service unique d'effacement d'un compte (R2, C2 §9, art. 17 RGPD). Appelé par
 * `DELETE /api/users/me`, `DELETE /api/admin/users/:id` et le script de rejeu des tombstones
 * (`privacy:replay-tombstones`, après une restauration de sauvegarde).
 *
 * Ordre :
 * 1. gardes : super-admin et propriétaire d'organisation refusés (`AccountDeletionRefused`) ;
 * 2. identité Keycloak (obligatoire ou au mieux, selon l'appelant) ;
 * 3. tombstone `DeletedSubject` (empreinte seule) : écrite AVANT le nettoyage, pour qu'un échec
 *    en cours de route soit rattrapé par le rejeu ;
 * 4. tickets CDN, délégations Synco AI (`account_deleted`, le runtime est prévenu), agendas Google
 *    (canal arrêté, jeton révoqué chez Google), appartenances (`revokeOrgMembership`), invitations
 *    à son adresse, notifications SAV : chaque étape est isolée, une erreur n'arrête pas la suite.
 *    Si `delegations` ou `calendars` échoue, la transaction n'est PAS lancée : le pointeur vers ces
 *    accès externes (ligne `User`, connexions) et la tombstone restent, `AccountDeletionIncomplete`
 *    est levée et la tâche périodique `privacy.tombstoneReplay` rejoue l'effacement ;
 * 5. une transaction : restes sans clé étrangère (listes de membres, clés de salon, surcharges de
 *    droits, clés de conversation IA, états OAuth, rôles d'équipe, politiques IA),
 *    pseudonymisation de `TaskEvent`, puis le compte (cascades).
 *
 * Le sort de chaque colonne est déclaré dans `accountDeletionScope.ts`. Le keyguard est effacé par
 * l'app (`DELETE /v1/setup`) avant l'appel, et en filet par la liste signée des tombstones.
 */

export type AccountDeletionRefusal = 'super_admin' | 'org_owner';

export class AccountDeletionRefused extends Error {
    constructor(readonly code: AccountDeletionRefusal) {
        super(code);
        this.name = 'AccountDeletionRefused';
    }
}

/** Échec de la suppression de l'identité en mode `required` : rien n'a été effacé. */
export class IdentityDeletionFailed extends Error {
    constructor(readonly cause: unknown) {
        super('identity_deletion_failed');
        this.name = 'IdentityDeletionFailed';
    }
}

/** `required` : un échec Keycloak arrête tout (rien n'est effacé) ; `best_effort` : journalisé, on continue. */
export type IdentityMode = 'required' | 'best_effort';

/**
 * Étapes externes (runtime, Google) en échec : rien de local n'est effacé, pour garder de quoi les
 * reprendre. L'identité Keycloak peut déjà être supprimée ; la tombstone est écrite.
 */
export class AccountDeletionIncomplete extends Error {
    constructor(readonly failedSteps: readonly string[]) {
        super('account_deletion_incomplete');
        this.name = 'AccountDeletionIncomplete';
    }
}

/**
 * Étapes dont l'échec bloque la suppression des lignes locales (elles seules savent où révoquer). `memberships` : la
 * révocation d'appartenance crée les rotations exigées de chaque clé détenue (docs/plan/14 §4.1) ; si elle échoue,
 * effacer ses copies (`deleteLocalRows`) ferait disparaître la trace des clés à renouveler — le rejeu reprend tout.
 */
export const BLOCKING_STEPS: readonly string[] = ['delegations', 'calendars', 'memberships'];

export interface AccountDeletionDeps {
    db: Db;
    now(): Date;
    deleteIdentity(userId: string): Promise<void>;
    /** Le compte existe-t-il dans Keycloak ? (suppression par un admin : un identifiant inconnu partout est refusé). */
    identityExists(userId: string): Promise<boolean>;
    revokeTickets(userId: string): Promise<unknown>;
    revokeDelegations(userId: string): Promise<unknown>;
    disconnectCalendar(connection: { id: string; userId: string; organizationId: string }): Promise<unknown>;
    revokeMembership(orgId: string, orgMemberId: string, userId: string): Promise<void>;
    deleteSupportNotifications(userId: string): Promise<unknown>;
    log(step: string, error: unknown): void;
}

export interface AccountDeletionReport {
    /** Étapes non bloquantes qui ont échoué (journalisées ; les étapes bloquantes lèvent `AccountDeletionIncomplete`). */
    failedSteps: string[];
    invitesDeleted: number;
}

const INVITE_PAGE = 500;

/** Refus éventuel, sans rien modifier (les routes gardent leurs propres codes et messages). */
export async function accountDeletionRefusal(db: Db, userId: string): Promise<AccountDeletionRefusal | null> {
    if (userId === SUPER_ADMIN_ID) return 'super_admin';
    // Une org dont `ownerId` pointe vers ce compte n'a pas de clé étrangère : la supprimer
    // laisserait l'organisation orpheline pour ses autres membres.
    if (await db.organization.count({ where: { ownerId: userId } }) > 0) return 'org_owner';
    return null;
}

export async function recordTombstone(db: Pick<Db, 'deletedSubject'>, userId: string, now: Date): Promise<string> {
    const hash = subjectHash(userId);
    // Un rejeu garde la date de l'effacement d'origine : la durée de 60 jours court depuis elle.
    await db.deletedSubject.upsert({ where: { subjectHash: hash }, create: { subjectHash: hash, deletedAt: now }, update: {} });
    return hash;
}

const sameEmail = (a: string | null | undefined, b: string): boolean => !!a && a.trim().toLowerCase() === b;

/**
 * Invitations d'organisation adressées à `email` : le champ est chiffré au repos (non filtrable en
 * base), la comparaison se fait en mémoire, page par page.
 */
export async function deleteInvitesForEmail(db: Pick<Db, 'orgInvite'>, email: string): Promise<number> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return 0;
    let deleted = 0;
    let cursor: string | undefined;
    for (;;) {
        const page = await db.orgInvite.findMany({
            where: { email: { not: null }, ...(cursor ? { id: { gt: cursor } } : {}) },
            orderBy: { id: 'asc' },
            take: INVITE_PAGE,
            select: { id: true, email: true },
        });
        const doomed = page.filter((invite) => sameEmail(invite.email, normalized)).map((invite) => invite.id);
        if (doomed.length) deleted += (await db.orgInvite.deleteMany({ where: { id: { in: doomed } } })).count;
        if (page.length < INVITE_PAGE) return deleted;
        cursor = page[page.length - 1]!.id;
    }
}

const without = (ids: readonly string[], userId: string): string[] => ids.filter((id) => id !== userId);

/** Restes sans clé étrangère, pseudonymisation, puis le compte : tout ou rien. */
async function deleteLocalRows(db: Db, userId: string): Promise<void> {
    await db.$transaction(async (tx) => {
        // Listes de membres d'orgs déjà quittées (anciens départs, avant revokeOrgMembership).
        const [spaces, categories, threads] = await Promise.all([
            tx.workSpace.findMany({ where: { membersId: { has: userId } }, select: { id: true, membersId: true } }),
            tx.category.findMany({ where: { membersId: { has: userId } }, select: { id: true, membersId: true } }),
            tx.thread.findMany({
                where: { OR: [{ membersId: { has: userId } }, { writersId: { has: userId } }] },
                select: { id: true, membersId: true, writersId: true },
            }),
        ]);
        for (const s of spaces) await tx.workSpace.update({ where: { id: s.id }, data: { membersId: without(s.membersId, userId) } });
        for (const c of categories) await tx.category.update({ where: { id: c.id }, data: { membersId: without(c.membersId, userId) } });
        for (const t of threads) {
            await tx.thread.update({ where: { id: t.id }, data: { membersId: without(t.membersId, userId), writersId: without(t.writersId, userId) } });
        }

        await tx.threadKey.deleteMany({ where: { userId } });
        // Rotation des clés (14 §9) : copies préparées supprimées ; le bail et le maillon restent, sans l'identifiant.
        await tx.e2eeKeyRotationCopy.deleteMany({ where: { userId } });
        await tx.e2eeKeyRotation.updateMany({ where: { claimedBy: userId }, data: { claimedBy: null } });
        await tx.e2eeKeyChainLink.updateMany({ where: { createdBy: userId }, data: { createdBy: null } });
        await tx.aiConversationKey.deleteMany({ where: { userId } });
        await tx.spacePermission.deleteMany({ where: { userId } });
        await tx.folderPermission.deleteMany({ where: { userId } });
        await tx.filePermission.deleteMany({ where: { userId } });
        await tx.externalCalendarOAuthState.deleteMany({ where: { userId } });
        await tx.adminGrant.deleteMany({ where: { userId } });
        await tx.moderatorGrant.deleteMany({ where: { userId } });
        await tx.privacyGrant.deleteMany({ where: { userId } });
        await deletePersonalProvidersOf(tx, undefined, userId); // L17-model+byok : fournisseurs personnels et accords (PC145, PC151)
        await deleteUserPolicyRows(tx, userId);
        // Mémoire de l'agent (15 §4.6) : souvenirs et clés de la personne, dans toutes ses orgs.
        await deleteMemoryOfUser(tx, userId);

        // Liens d'invitation créés par la personne (org et salon) : ils portent son identifiant, ils partent avec elle.
        await tx.orgInvite.deleteMany({ where: { creatorId: userId } });
        await tx.threadInvite.deleteMany({ where: { creatorId: userId } });

        // Messages postés par un webhook que la personne avait créé : le contenu reste (il est à l'org), pas son identifiant.
        await tx.message.updateMany({ where: { webhookCreatorId: userId }, data: { webhookCreatorId: null } });

        // Historique des tâches de l'org : gardé (2 ans), sans l'identifiant de la personne (C2 §9 point 8).
        await tx.taskEvent.updateMany({ where: { actorId: userId }, data: { actorId: null } });
        await tx.taskEvent.updateMany({ where: { targetUserId: userId }, data: { targetUserId: null } });

        // deleteMany : un rejeu sur un compte déjà effacé ne lève pas d'erreur.
        await tx.user.deleteMany({ where: { id: userId } });
    });
}

/**
 * Suppression par un admin : un identifiant connu ni de la base ni de Keycloak n'écrit pas de
 * tombstone (elle polluerait la liste signée et l'empreinte d'un identifiant inventé). Une erreur
 * Keycloak se propage : dans le doute, on n'efface rien.
 */
export async function accountKnown(deps: Pick<AccountDeletionDeps, 'db' | 'identityExists'>, userId: string): Promise<boolean> {
    if (await deps.db.user.findUnique({ where: { id: userId }, select: { id: true } })) return true;
    return deps.identityExists(userId);
}

export async function deleteAccount(
    userId: string,
    options: { identity: IdentityMode },
    deps: AccountDeletionDeps,
): Promise<AccountDeletionReport> {
    const { db } = deps;
    const refusal = await accountDeletionRefusal(db, userId);
    if (refusal) throw new AccountDeletionRefused(refusal);

    const account = await db.user.findUnique({ where: { id: userId }, select: { email: true } });

    if (options.identity === 'required') {
        try {
            await deps.deleteIdentity(userId);
        } catch (error) {
            throw new IdentityDeletionFailed(error);
        }
    } else {
        try {
            await deps.deleteIdentity(userId);
        } catch (error) {
            deps.log('identity', error);
        }
    }

    await recordTombstone(db, userId, deps.now());

    const failedSteps: string[] = [];
    const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
        try {
            await fn();
        } catch (error) {
            failedSteps.push(name);
            deps.log(name, error);
        }
    };

    await step('cdnTickets', () => deps.revokeTickets(userId));
    await step('delegations', () => deps.revokeDelegations(userId));
    await step('calendars', async () => {
        const connections = await db.externalCalendarConnection.findMany({ where: { userId }, select: { id: true, userId: true, organizationId: true } });
        for (const connection of connections) await deps.disconnectCalendar(connection);
    });
    await step('memberships', async () => {
        const memberships = await db.orgMember.findMany({ where: { userId }, select: { id: true, organizationId: true } });
        for (const m of memberships) await deps.revokeMembership(m.organizationId, m.id, userId);
    });
    let invitesDeleted = 0;
    if (account?.email) {
        const email = account.email;
        await step('invites', async () => { invitesDeleted = await deleteInvitesForEmail(db, email); });
    }
    // Ses tickets SAV partent en cascade : retirer d'abord les notifications qui les visent chez les modérateurs.
    await step('supportNotifications', () => deps.deleteSupportNotifications(userId));

    // Étapes externes non reprises : on garde le pointeur (User, connexions) et la tombstone ; la
    // tâche périodique `privacy.tombstoneReplay` rejoue alors l'effacement complet.
    const blocking = failedSteps.filter((name) => BLOCKING_STEPS.includes(name));
    if (blocking.length > 0) throw new AccountDeletionIncomplete(blocking);

    await deleteLocalRows(db, userId);
    return { failedSteps, invitesDeleted };
}

/** Dépendances réelles (Keycloak, CDN, runtime, Google, sockets). */
export async function defaultAccountDeletionDeps(): Promise<AccountDeletionDeps> {
    const [{ prisma }, keycloak, cdn, delegation, conv, result, calendar, membership, support] = await Promise.all([
        import('@/lib/prisma.js'),
        import('@/lib/keycloak.js'),
        import('@/cdn/cdnClient.js'),
        import('@/services/aiRuntime/delegationService.js'),
        import('@/services/aiRuntime/conversationDeps.js'),
        import('@/services/aiRuntime/conversationResult.js'),
        import('@/services/externalCalendarService.js'),
        import('@/services/membershipRevocation.js'),
        import('@/services/supportService.js'),
    ]);
    return {
        db: prisma,
        now: () => new Date(),
        async deleteIdentity(userId) {
            const admin = await keycloak.getAdminClient();
            await admin.users.del({ id: userId });
        },
        async identityExists(userId) {
            const admin = await keycloak.getAdminClient();
            return Boolean(await admin.users.findOne({ id: userId }));
        },
        revokeTickets: (userId) => cdn.revokeUserTickets(userId),
        async revokeDelegations(userId) {
            await delegation.revokeDelegations(await result.makeCtx(conv.defaultConversationDeps), { userId }, 'account_deleted');
        },
        async disconnectCalendar(connection) {
            const outcome = await calendar.disconnectConnection(connection.userId, connection.organizationId, connection.id);
            if (!outcome.ok) throw new Error(`calendar_${outcome.status}`);
        },
        revokeMembership: (orgId, orgMemberId, userId) => membership.revokeOrgMembership(orgId, orgMemberId, userId, 'account_deleted'),
        deleteSupportNotifications: (userId) => support.deleteSupportNotificationsForCreator(userId),
        log: (step, error) => console.error(`[accountDeletion] étape ${step} :`, error instanceof Error ? error.message : error),
    };
}

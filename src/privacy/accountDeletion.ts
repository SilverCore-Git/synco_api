import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { deletePersonalProvidersOf } from '@/services/ai/personalProviders.js';
import { deleteUserPolicyRows } from '@/services/aiRuntime/featurePolicyCleanup.js';
import { deleteMemoryOfUser } from '@/services/ai/memory/memoryLifecycle.js';
import { deleteWhiteboardsOfUser } from '@/services/whiteboards/whiteboardLifecycle.js';
import { subjectHash } from './subjectHash.js';

/**
 * Service unique d'effacement d'un compte (R2, C2 §9, art. 17 RGPD). Appelé par
 * `DELETE /api/users/me`, `DELETE /api/admin/users/:id` et le script de rejeu des tombstones
 * (`privacy:replay-tombstones`, après une restauration de sauvegarde).
 *
 * Règle produit : tout ce qui est personnel disparaît, SAUF ce qui vit dans une organisation
 * (messages de salon, fichiers, tâches, événements, webhooks, messages privés échangés avec d'autres
 * membres) : ces contenus appartiennent aussi aux autres membres. La ligne `users` n'est donc PAS
 * supprimée (presque toutes les relations vers User sont en `onDelete: Cascade`, un
 * `user.delete()` effaçait ces contenus) : elle devient une fiche anonyme (« Utilisateur
 * supprimé ») qui sert d'auteur, et le personnel est supprimé explicitement.
 *
 * Ordre :
 * 1. gardes : super-admin et propriétaire d'organisation refusés (`AccountDeletionRefused`) ;
 * 2. identité Keycloak (obligatoire ou au mieux, selon l'appelant) ;
 * 3. tombstone `DeletedSubject` (empreinte seule) : écrite AVANT le nettoyage, pour qu'un échec
 *    en cours de route soit rattrapé par le rejeu ;
 * 4. verrouillage (`deletedAt`, cache de bannissement, sockets coupés : le jeton d'accès déjà émis
 *    est refusé), tickets CDN, délégations Synco AI (`account_deleted`, le runtime est prévenu),
 *    agendas Google (canal arrêté, jeton révoqué chez Google), appartenances
 *    (`revokeOrgMembership`), invitations à son adresse, notifications SAV, liens de
 *    téléchargement créés (révoqués), notes perso (messages à soi-même et pièces jointes) : chaque
 *    étape est isolée, une erreur n'arrête pas la suite. Si `delegations`, `calendars` ou
 *    `memberships` échoue, la transaction n'est PAS lancée : le pointeur vers ces accès externes
 *    (ligne `User`, connexions) et la tombstone restent, `AccountDeletionIncomplete` est levée et
 *    la tâche périodique `privacy.tombstoneReplay` rejoue l'effacement ;
 * 5. une transaction : restes sans clé étrangère (listes de membres, clés de salon, surcharges de
 *    droits, clés de conversation IA, états OAuth, rôles d'équipe, politiques IA),
 *    pseudonymisation de `TaskEvent`, données personnelles liées au compte, puis anonymisation de
 *    la fiche et `erasedAt` (effacement terminé : le rejeu ne la reprend plus).
 *
 * Le sort de chaque colonne est déclaré dans `accountDeletionScope.ts`. Le keyguard est effacé par
 * l'app (`DELETE /v1/setup`) avant l'appel, et en filet par la liste signée des tombstones.
 */

export const DELETED_USER_NAME = 'Utilisateur supprimé';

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
    /** Plus aucune requête ni aucun socket : `deletedAt` posé (lu par banMiddleware et ws), cache vidé, sockets coupés. */
    lockOut(userId: string, now: Date): Promise<void>;
    revokeLinkTickets(linkId: string): Promise<unknown>;
    /** Fichier stocké (ligne et objet CDN). */
    deleteFile(fileId: string): Promise<void>;
    log(step: string, error: unknown): void;
}

export type DeletionBlocker = { code: 'SUPER_ADMIN' } | { code: 'OWNS_ORGS'; orgs: { id: string; name: string }[] };

export interface DeletionPreview {
    blockers: DeletionBlocker[];
    /** Organisations quittées à la suppression (contenus conservés). */
    memberships: { id: string; name: string }[];
}

/** Ce que la suppression bloquerait ou entraînerait (page /deletemyaccount de synco_app). */
export async function getDeletionPreview(db: Db, userId: string): Promise<DeletionPreview> {
    const [owned, members] = await Promise.all([
        db.organization.findMany({ where: { ownerId: userId }, select: { id: true, name: true } }),
        db.orgMember.findMany({ where: { userId }, select: { organization: { select: { id: true, name: true } } } }),
    ]);
    const blockers: DeletionBlocker[] = [];
    if (userId === SUPER_ADMIN_ID) blockers.push({ code: 'SUPER_ADMIN' });
    if (owned.length > 0) blockers.push({ code: 'OWNS_ORGS', orgs: owned });
    return { blockers, memberships: members.map((m) => m.organization) };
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

/** Restes sans clé étrangère, pseudonymisation, données personnelles, puis la fiche anonymisée : tout ou rien. */
async function deleteLocalRows(db: Db, userId: string, now: Date): Promise<void> {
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
        await tx.threadKeyRequest.deleteMany({ where: { requesterId: userId } });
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
        // Tableaux blancs personnels et leurs clés, dans toutes ses orgs.
        await deleteWhiteboardsOfUser(tx, userId);
        // Transcription des appels (L19a) : sa présence, son accord et ses phrases temporaires ; un bail de finalisation
        // qu'il tenait est libéré (un autre participant le reprendra).
        await tx.callTranscriptParticipant.deleteMany({ where: { userId } });
        await tx.callTranscriptSegment.deleteMany({ where: { speakerUserId: userId } });
        await tx.callTranscript.updateMany({ where: { finalizerUserId: userId }, data: { finalizerUserId: null, finalizerLeaseUntil: null } });

        // Liens d'invitation créés par la personne (org et salon) : ils portent son identifiant, ils partent avec elle.
        await tx.orgInvite.deleteMany({ where: { creatorId: userId } });
        await tx.threadInvite.deleteMany({ where: { creatorId: userId } });

        // Messages postés par un webhook que la personne avait créé : le contenu reste (il est à l'org), pas son identifiant.
        await tx.message.updateMany({ where: { webhookCreatorId: userId }, data: { webhookCreatorId: null } });

        // Historique des tâches de l'org : gardé (2 ans), sans l'identifiant de la personne (C2 §9 point 8).
        await tx.taskEvent.updateMany({ where: { actorId: userId }, data: { actorId: null } });
        await tx.taskEvent.updateMany({ where: { targetUserId: userId }, data: { targetUserId: null } });

        // Données personnelles liées au compte : la ligne `users` reste (fiche anonyme), les cascades
        // ne jouent donc plus ; chacune est supprimée ici. Les contenus d'organisation restent.
        await tx.pinResetRequest.deleteMany({ where: { userId } });
        await tx.userDevice.deleteMany({ where: { userId } });
        await tx.pinRecovery.deleteMany({ where: { userId } });
        await tx.identityTransition.deleteMany({ where: { userId } });
        await tx.messageKeyCertificate.deleteMany({ where: { userId } });
        await tx.accountRecovery.deleteMany({ where: { userId } });
        await tx.deviceLinkRequest.deleteMany({ where: { userId } });
        await tx.userPinSecret.deleteMany({ where: { userId } });
        await tx.privacyExport.deleteMany({ where: { userId } });
        await tx.orgMember.deleteMany({ where: { userId } });
        await tx.orgKey.deleteMany({ where: { userId } });
        await tx.workspaceKey.deleteMany({ where: { userId } });
        await tx.dMConversationKey.deleteMany({ where: { ownerId: userId } });
        await tx.encryptedSearchIndex.deleteMany({ where: { userId } });
        await tx.cdnTransfer.deleteMany({ where: { ownerId: userId } });
        await tx.notificationToken.deleteMany({ where: { userId } });
        await tx.notification.deleteMany({ where: { userId } });
        await tx.notification.updateMany({ where: { senderId: userId }, data: { senderId: null } });
        await tx.pinnedMessagesSeen.deleteMany({ where: { userId } });
        await tx.taskOrder.deleteMany({ where: { userId } });
        await tx.todoList.updateMany({ where: { assigneeId: userId }, data: { assigneeId: null } });
        await tx.activityReport.deleteMany({ where: { userId } });
        await tx.shareLinkRecipient.deleteMany({ where: { userId } });
        // Synco AI : conversations (accords de modèle et plans d'action en cascade), clés, délégations déjà révoquées.
        await tx.aiSessionKey.deleteMany({ where: { userId } });
        await tx.aiChatSession.deleteMany({ where: { userId } });
        await tx.aiRuntimeDelegation.deleteMany({ where: { userId } });
        // Agenda personnel (les événements d'organisation restent).
        await tx.eventReminder.deleteMany({ where: { userId } });
        await tx.calendarAccessGrant.deleteMany({ where: { OR: [{ ownerId: userId }, { granteeId: userId }] } });
        await tx.calendarEvent.updateMany({ where: { createdByDelegateId: userId }, data: { createdByDelegateId: null } });
        await tx.externalCalendarConnection.deleteMany({ where: { userId } });
        await tx.agendaFeedToken.deleteMany({ where: { userId } });
        // SAV : ses tickets (messages, clés et événements en cascade) ; ceux qu'on lui avait assignés restent, sans assigné.
        await tx.supportStaffKeyShare.deleteMany({ where: { userId } });
        await tx.supportTicketKey.deleteMany({ where: { userId } });
        await tx.supportMessageReaction.deleteMany({ where: { userId } });
        await tx.supportTicket.deleteMany({ where: { creatorId: userId } });
        await tx.supportTicket.updateMany({ where: { assigneeId: userId }, data: { assigneeId: null } });

        // updateMany : un compte connu du seul Keycloak (suppression par un admin) n'a pas de ligne.
        await tx.user.updateMany({ where: { id: userId, deletedAt: null }, data: { deletedAt: now } });
        if (!(await tx.user.findUnique({ where: { id: userId }, select: { id: true } }))) return;
        await tx.user.update({
            where: { id: userId },
            data: {
                email: '',
                name: DELETED_USER_NAME,
                pseudo: null,
                avatarUrl: null,
                job: null,
                profile: null,
                description: null,
                data: { status: 'offline' },
                publicKey: null,
                encryptedPrivateKey: null,
                keyIv: null,
                pinSalt: null,
                publicSignKey: null,
                encryptedSignPrivateKey: null,
                signKeyIv: null,
                identityArchive: null,
                e2eeV5At: null,
                e2eeMigrationRemindedAt: null,
                e2eeMigrationForcedAt: null,
                // Plus assigné à aucune tâche (les tâches restent).
                assignedTasks: { set: [] },
                erasedAt: now,
            },
        });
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

    const now = deps.now();
    await recordTombstone(db, userId, now);

    const failedSteps: string[] = [];
    const step = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
        try {
            await fn();
        } catch (error) {
            failedSteps.push(name);
            deps.log(name, error);
        }
    };

    await step('lockOut', () => deps.lockOut(userId, now));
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
    // Liens de téléchargement qu'elle a créés : révoqués (les fichiers restent dans l'organisation).
    await step('shareLinks', async () => {
        const links = await db.shareLink.findMany({ where: { createdById: userId, revokedAt: null }, select: { id: true } });
        if (links.length === 0) return;
        await db.shareLink.updateMany({ where: { id: { in: links.map((l) => l.id) } }, data: { revokedAt: now } });
        for (const link of links) await deps.revokeLinkTickets(link.id);
    });
    // Notes perso (messages à soi-même) et leurs pièces jointes : rien d'autre ne les porte.
    await step('selfNotes', async () => {
        const notes = (await db.dMMessage.findMany({ where: { senderId: userId, recipientId: userId }, select: { id: true } })).map((d) => d.id);
        if (notes.length === 0) return;
        const files = await db.storedFile.findMany({ where: { dmMessageId: { in: notes } }, select: { id: true } });
        for (const file of files) await deps.deleteFile(file.id);
        await db.dMMessage.deleteMany({ where: { id: { in: notes } } });
    });

    // Étapes externes non reprises : on garde le pointeur (User, connexions) et la tombstone ; la
    // tâche périodique `privacy.tombstoneReplay` rejoue alors l'effacement complet.
    const blocking = failedSteps.filter((name) => BLOCKING_STEPS.includes(name));
    if (blocking.length > 0) throw new AccountDeletionIncomplete(blocking);

    await deleteLocalRows(db, userId, now);
    return { failedSteps, invitesDeleted };
}

/** Dépendances réelles (Keycloak, CDN, runtime, Google, sockets). */
export async function defaultAccountDeletionDeps(): Promise<AccountDeletionDeps> {
    const [{ prisma }, keycloak, cdn, delegation, conv, result, calendar, membership, support, ws, ban, files] = await Promise.all([
        import('@/lib/prisma.js'),
        import('@/lib/keycloak.js'),
        import('@/cdn/cdnClient.js'),
        import('@/services/aiRuntime/delegationService.js'),
        import('@/services/aiRuntime/conversationDeps.js'),
        import('@/services/aiRuntime/conversationResult.js'),
        import('@/services/externalCalendarService.js'),
        import('@/services/membershipRevocation.js'),
        import('@/services/supportService.js'),
        import('@/websocket/ws.js'),
        import('@/services/banService.js'),
        import('@/cdn/FileManager.js'),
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
        async revokeMembership(orgId, orgMemberId, userId) {
            await membership.revokeOrgMembership(orgId, orgMemberId, userId, 'account_deleted');
            ws.io.to(`org:${orgId}`).emit('member:kicked', { orgId, memberId: orgMemberId });
        },
        deleteSupportNotifications: (userId) => support.deleteSupportNotificationsForCreator(userId),
        async lockOut(userId, now) {
            await prisma.user.updateMany({ where: { id: userId, deletedAt: null }, data: { deletedAt: now } });
            ban.invalidateBanState(userId);
            ws.io.in(`user:${userId}`).disconnectSockets(true);
        },
        revokeLinkTickets: (linkId) => cdn.revokeLinkTickets(linkId),
        deleteFile: (fileId) => files.fileManager.deleteFile(fileId),
        log: (step, error) => console.error(`[accountDeletion] étape ${step} :`, error instanceof Error ? error.message : error),
    };
}

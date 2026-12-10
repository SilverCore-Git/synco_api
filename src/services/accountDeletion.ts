import { prisma } from '@/lib/prisma.js';
import { getAdminClient } from '@/lib/keycloak.js';
import { io } from '@/websocket/ws.js';
import { revokeUserTickets, revokeLinkTickets } from '@/cdn/cdnClient.js';
import { fileManager } from '@/cdn/FileManager.js';
import { revokeOrgMembership } from '@/services/membershipRevocation.js';
import { disconnectConnection } from '@/services/externalCalendarService.js';
import { deleteSupportNotificationsForCreator } from '@/services/supportService.js';
import { invalidateBanState } from '@/services/banService.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';

/**
 * Suppression de compte (page /deletemyaccount de synco_app).
 *
 * Règle produit : tout ce qui appartient à l'utilisateur disparaît, SAUF ce
 * qui vit dans une organisation (messages de salon, fichiers, tâches,
 * événements, webhooks, messages privés échangés avec d'autres membres) —
 * ces contenus appartiennent aussi aux autres membres.
 *
 * Conséquence technique : la ligne `users` n'est PAS supprimée. Presque
 * toutes les relations vers User sont en `onDelete: Cascade` (Message,
 * StoredFile, Task, DMMessage...) : un `prisma.user.delete()` effaçait donc
 * les contenus des organisations. La ligne devient une fiche anonyme
 * (« Utilisateur supprimé », `deletedAt` posé) qui sert d'auteur à ces
 * contenus, et tout le personnel est supprimé explicitement ci-dessous.
 */

export const DELETED_USER_NAME = 'Utilisateur supprimé';

export type DeletionBlocker = { code: 'SUPER_ADMIN' } | { code: 'OWNS_ORGS'; orgs: { id: string; name: string }[] };

export type DeletionPreview = {
  blockers: DeletionBlocker[];
  // Organisations quittées à la suppression (contenus conservés).
  memberships: { id: string; name: string }[];
};

export async function getDeletionPreview(userId: string): Promise<DeletionPreview> {
  const [owned, members] = await Promise.all([
    prisma.organization.findMany({ where: { ownerId: userId }, select: { id: true, name: true } }),
    prisma.orgMember.findMany({ where: { userId }, select: { organization: { select: { id: true, name: true } } } }),
  ]);

  const blockers: DeletionBlocker[] = [];
  if (userId === SUPER_ADMIN_ID) blockers.push({ code: 'SUPER_ADMIN' });
  // Organization.ownerId n'a pas de clé étrangère : supprimer le propriétaire
  // laisserait l'organisation orpheline pour ses autres membres.
  if (owned.length > 0) blockers.push({ code: 'OWNS_ORGS', orgs: owned });

  return { blockers, memberships: members.map(m => m.organization) };
}

export async function deleteAccount(userId: string): Promise<void> {
  // 1. Identité Keycloak d'abord : c'est elle qui rend le compte réellement
  //    inutilisable (sessions SSO comprises). Si elle échoue, on n'entame rien.
  const kcAdminClient = await getAdminClient();
  await kcAdminClient.users.del({ id: userId });

  // 2. Plus aucune requête ni aucun socket pour ce compte (le jeton d'accès
  //    déjà émis reste valide quelques minutes : banMiddleware lit deletedAt).
  await prisma.user.update({ where: { id: userId }, data: { deletedAt: new Date() } });
  invalidateBanState(userId);
  io.in(`user:${userId}`).disconnectSockets(true);
  void revokeUserTickets(userId);

  // 3. Départ de chaque organisation — même révocation qu'une expulsion
  //    (membersId, clés E2EE, agenda, flux iCal, rooms).
  const memberships = await prisma.orgMember.findMany({ where: { userId }, select: { id: true, organizationId: true } });
  for (const m of memberships) {
    await revokeOrgMembership(m.organizationId, m.id, userId);
    io.to(`org:${m.organizationId}`).emit('member:kicked', { orgId: m.organizationId, memberId: m.id });
  }

  // 4. Agendas externes : révoque le jeton Google et arrête la synchro.
  const connections = await prisma.externalCalendarConnection.findMany({ where: { userId }, select: { id: true, organizationId: true } });
  for (const c of connections) {
    await disconnectConnection(userId, c.organizationId, c.id).catch((err) =>
      console.error('[accountDeletion] Déconnexion agenda externe:', err));
  }

  // 5. Liens de partage publics créés par l'utilisateur : révoqués (les
  //    fichiers eux-mêmes restent dans l'organisation).
  const links = await prisma.shareLink.findMany({ where: { createdById: userId, revokedAt: null }, select: { id: true } });
  if (links.length > 0) {
    await prisma.shareLink.updateMany({ where: { id: { in: links.map(l => l.id) } }, data: { revokedAt: new Date() } });
    for (const l of links) void revokeLinkTickets(l.id);
  }

  // 6. Messages envoyés à soi-même (notes perso) et leurs pièces jointes.
  const selfDms = (await prisma.dMMessage.findMany({ where: { senderId: userId, recipientId: userId }, select: { id: true } })).map(d => d.id);
  if (selfDms.length > 0) {
    const files = await prisma.storedFile.findMany({ where: { dmMessageId: { in: selfDms } }, select: { id: true } });
    for (const f of files) {
      await fileManager.deleteFile(f.id).catch((err) => console.error('[accountDeletion] Pièce jointe perso:', err));
    }
    await prisma.dMMessage.deleteMany({ where: { id: { in: selfDms } } });
  }

  // 7. SAV : retirer d'abord les notifications des modérateurs qui visent ses
  //    tickets, puis les tickets (messages, clés et événements en cascade).
  await deleteSupportNotificationsForCreator(userId).catch((err) =>
    console.error('[accountDeletion] Notifications SAV:', err));

  // 8. Données personnelles restantes + anonymisation de la fiche.
  await prisma.$transaction([
    prisma.supportTicket.deleteMany({ where: { creatorId: userId } }),
    prisma.supportTicket.updateMany({ where: { assigneeId: userId }, data: { assigneeId: null } }),
    prisma.supportTicketKey.deleteMany({ where: { userId } }),
    prisma.supportMessageReaction.deleteMany({ where: { userId } }),
    prisma.supportStaffKeyShare.deleteMany({ where: { userId } }),
    prisma.moderatorGrant.deleteMany({ where: { userId } }),
    prisma.adminGrant.deleteMany({ where: { userId } }),

    // Sécurité / E2EE / appareils
    prisma.userDevice.deleteMany({ where: { userId } }),
    prisma.deviceLinkRequest.deleteMany({ where: { userId } }),
    prisma.userPinSecret.deleteMany({ where: { userId } }),
    prisma.pinResetRequest.deleteMany({ where: { userId } }),
    prisma.pinRecovery.deleteMany({ where: { userId } }),
    prisma.accountRecovery.deleteMany({ where: { userId } }),
    prisma.identityTransition.deleteMany({ where: { userId } }),
    prisma.orgKey.deleteMany({ where: { userId } }),
    prisma.workspaceKey.deleteMany({ where: { userId } }),
    prisma.threadKey.deleteMany({ where: { userId } }),
    prisma.dMConversationKey.deleteMany({ where: { ownerId: userId } }),
    prisma.encryptedSearchIndex.deleteMany({ where: { userId } }),

    // Notifications, IA, préférences, rapports
    prisma.notificationToken.deleteMany({ where: { userId } }),
    prisma.notification.deleteMany({ where: { userId } }),
    prisma.aiSessionKey.deleteMany({ where: { userId } }),
    prisma.aiChatSession.deleteMany({ where: { userId } }),
    prisma.taskOrder.deleteMany({ where: { userId } }),
    prisma.activityReport.deleteMany({ where: { userId } }),
    prisma.cdnTransfer.deleteMany({ where: { ownerId: userId } }),

    // Agenda personnel (les événements d'organisation restent)
    prisma.eventReminder.deleteMany({ where: { userId } }),
    prisma.calendarAccessGrant.deleteMany({ where: { OR: [{ ownerId: userId }, { granteeId: userId }] } }),
    prisma.agendaFeedToken.deleteMany({ where: { userId } }),
    prisma.externalCalendarOAuthState.deleteMany({ where: { userId } }),

    // Droits nominatifs devenus sans objet
    prisma.shareLinkRecipient.deleteMany({ where: { userId } }),
    prisma.filePermission.deleteMany({ where: { userId } }),
    prisma.folderPermission.deleteMany({ where: { userId } }),
    prisma.spacePermission.deleteMany({ where: { userId } }),

    prisma.user.update({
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
        notificationPreferences: undefined,
        publicKey: null,
        encryptedPrivateKey: null,
        keyIv: null,
        pinSalt: null,
        publicSignKey: null,
        encryptedSignPrivateKey: null,
        signKeyIv: null,
        identityArchive: null,
        // Plus assigné à aucune tâche (les tâches restent).
        assignedTasks: { set: [] },
      },
    }),
  ]);
}

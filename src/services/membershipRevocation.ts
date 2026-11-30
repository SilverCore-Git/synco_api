import { prisma } from '@/lib/prisma.js';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { io } from '@/websocket/ws.js';
import { revokeUserTickets } from '@/cdn/cdnClient.js';
import getPermission, { invalidateUserPermissions } from '@/utils/getPermission.js';
import { canActOnMember, svcFail, svcOk } from '@/services/roleService.js';
import { defaultConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { removeEntriesForSpace, revokeDelegations } from '@/services/aiRuntime/delegationService.js';
import {
  requireRotationsOp, spaceRequirements, threadRequirements, type RotationReason,
} from '@/services/keyRotation/keyRotationService.js';

/**
 * Révocation d'appartenance — un seul chemin pour l'expulsion d'une
 * organisation et le retrait d'un espace (audits QA2 / QW3).
 *
 * Le départ volontaire (`POST /spaces/:id/leave`) nettoyait déjà tout ;
 * l'expulsion et le retrait par le propriétaire ne supprimaient que la ligne
 * d'appartenance. L'ex-membre restait dans `membersId`, gardait ses
 * `ThreadKey` / `WorkspaceKey`, ses grants d'agenda, son flux iCal, et ses
 * sockets restaient abonnés aux rooms : il continuait de lire le contenu E2EE
 * futur. Ces helpers portent la liste complète, une fois.
 */

const without = (ids: string[], userIds: Set<string>) => ids.filter(id => !userIds.has(id));

/**
 * Retire `userIds` d'un espace : membersId de l'espace, de ses catégories et
 * de ses salons (privés compris — même règle que /leave), clés de salon et
 * d'espace, puis éviction des rooms `space:` et `thread:`.
 */
export async function revokeSpaceMembership(spaceId: string, userIds: string[], reason: RotationReason = 'space_removed'): Promise<void> {
  if (userIds.length === 0) return;
  const removed = new Set(userIds);

  const [space, categories, threads] = await Promise.all([
    prisma.workSpace.findUnique({ where: { id: spaceId }, select: { membersId: true } }),
    prisma.category.findMany({
      where: { workspaceId: spaceId, membersId: { hasSome: userIds } },
      select: { id: true, membersId: true },
    }),
    prisma.thread.findMany({
      where: { workspaceId: spaceId },
      select: { id: true, membersId: true, writersId: true },
    }),
  ]);
  if (!space) return;

  const touchedThreads = threads.filter(t =>
    t.membersId.some(id => removed.has(id)) || t.writersId.some(id => removed.has(id))
  );

  // Rotation des clés (docs/plan/14 §4.1) : l'espace et chaque salon où un retiré avait une copie, calculés AVANT
  // la suppression des copies et créés DANS la même transaction (aucune écriture sous l'ancienne clé entre-temps).
  const rotations = requireRotationsOp(prisma, [
    ...(await spaceRequirements([spaceId], userIds, reason)),
    ...(await threadRequirements(threads.map(t => t.id), userIds, reason)),
  ]);

  await prisma.$transaction([
    ...(rotations ? [rotations] : []),
    prisma.workSpace.update({
      where: { id: spaceId },
      data: { membersId: without(space.membersId, removed) },
    }),
    ...categories.map(c => prisma.category.update({
      where: { id: c.id },
      data: { membersId: without(c.membersId, removed) },
    })),
    ...touchedThreads.map(t => prisma.thread.update({
      where: { id: t.id },
      data: { membersId: without(t.membersId, removed), writersId: without(t.writersId, removed) },
    })),
    prisma.threadKey.deleteMany({ where: { userId: { in: userIds }, thread: { workspaceId: spaceId } } }),
    prisma.workspaceKey.deleteMany({ where: { userId: { in: userIds }, workspaceId: spaceId } }),
  ]);

  // Synco AI Runtime (docs/plan/03 §8) : les clés de l'espace et de ses salons sortent des
  // délégations de ces utilisateurs ; le runtime est notifié (delegation.entries_removed).
  try {
    await removeEntriesForSpace(await makeCtx(defaultConversationDeps), userIds, spaceId, threads.map(t => t.id));
  } catch (error) {
    console.error('[membershipRevocation] entrées de délégation non retirées:', errorTag(error));
  }

  const rooms = [`space:${spaceId}`, ...threads.map(t => `thread:${t.id}`)];
  for (const userId of userIds) {
    invalidateUserPermissions(userId);
    io.in(`user:${userId}`).socketsLeave(rooms);
  }
}

/**
 * Révocation complète d'un membre d'une organisation : supprime l'OrgMember
 * et tout ce qui en découlait (espaces, salons, clés, agenda, flux iCal,
 * tickets CDN), puis évince ses sockets de toutes les rooms de l'org.
 */
export async function revokeOrgMembership(orgId: string, orgMemberId: string, userId: string, reason: RotationReason = 'member_removed'): Promise<void> {
  const inOrg = { OR: [{ organizationId: orgId }, { workspace: { orgId } }] };
  const removed = new Set([userId]);

  const [spaces, categories, threads] = await Promise.all([
    prisma.workSpace.findMany({ where: { orgId }, select: { id: true, membersId: true } }),
    prisma.category.findMany({
      where: { membersId: { has: userId }, ...inOrg },
      select: { id: true, membersId: true },
    }),
    prisma.thread.findMany({ where: inOrg, select: { id: true, membersId: true, writersId: true } }),
  ]);

  const memberSpaces = spaces.filter(s => s.membersId.includes(userId));
  const touchedThreads = threads.filter(t => t.membersId.includes(userId) || t.writersId.includes(userId));

  // Rotation des clés (14 §4.1, PC116) : toutes les clés détenues (espaces, salons privés et publics de l'accueil),
  // créées dans la même transaction ; le renouvellement est paresseux (§4.5).
  const rotations = requireRotationsOp(prisma, [
    ...(await spaceRequirements(spaces.map(s => s.id), [userId], reason)),
    ...(await threadRequirements(threads.map(t => t.id), [userId], reason)),
  ]);

  await prisma.$transaction([
    ...(rotations ? [rotations] : []),
    prisma.orgMember.delete({ where: { id: orgMemberId } }),
    // L'OrgKey survivante ré-inscrivait le socket à la room de l'org (L4).
    prisma.orgKey.deleteMany({ where: { userId, orgId } }),
    ...memberSpaces.map(s => prisma.workSpace.update({
      where: { id: s.id },
      data: { membersId: without(s.membersId, removed) },
    })),
    ...categories.map(c => prisma.category.update({
      where: { id: c.id },
      data: { membersId: without(c.membersId, removed) },
    })),
    ...touchedThreads.map(t => prisma.thread.update({
      where: { id: t.id },
      data: { membersId: without(t.membersId, removed), writersId: without(t.writersId, removed) },
    })),
    prisma.threadKey.deleteMany({ where: { userId, thread: inOrg } }),
    prisma.workspaceKey.deleteMany({ where: { userId, workspace: { orgId } } }),
    prisma.calendarAccessGrant.updateMany({
      where: {
        organizationId: orgId,
        status: { in: ['PENDING', 'ACCEPTED'] },
        OR: [{ granteeId: userId }, { ownerId: userId }],
      },
      data: { status: 'REVOKED', respondedAt: new Date() },
    }),
    prisma.agendaFeedToken.deleteMany({ where: { userId, organizationId: orgId } }),
    // Politiques d'org des fonctionnalités IA (L03h, 07 §10, sans @relation) : ses lignes de liste et son opt-in.
    prisma.aiFeaturePolicyMember.deleteMany({ where: { orgId, userId } }),
    prisma.aiFeatureOptIn.deleteMany({ where: { orgId, userId } }),
  ]);

  invalidateUserPermissions(userId);

  // Le canal temps réel doit cesser immédiatement : sans ça, le socket
  // continue de recevoir notif:new-message / new-message (audit QW3).
  io.in(`user:${userId}`).socketsLeave([
    `org:${orgId}`,
    ...spaces.map(s => `space:${s.id}`),
    ...threads.map(t => `thread:${t.id}`),
  ]);

  // Ses tickets CDN cessent de valoir tout de suite ; ceux de ses autres
  // organisations sont simplement redemandés par son client.
  void revokeUserTickets(userId);

  // Synco AI Runtime (docs/plan/03 §8) : délégations révoquées (member_left), autorisations
  // révoquées, conversations runtime repassées en local, runtime notifié.
  try {
    await revokeDelegations(await makeCtx(defaultConversationDeps), { orgId, userId }, 'member_left');
  } catch (error) {
    console.error('[membershipRevocation] délégations Synco AI non révoquées:', errorTag(error));
  }
}

/**
 * Exclusion d'un membre (`POST /orgs/users/:orgId/kick/:kickedId`, outil `remove_member`) : permission
 * ORG_MEMBERS, cible dans l'org, jamais soi-même ni le propriétaire, hiérarchie stricte, puis révocation
 * complète. `kickedId` est un `OrgMember.id`.
 */
export async function kickMember(userId: string, orgId: string, kickedId: string) {
  const perm = await getPermission(userId, { orgId });
  if (!perm || (!perm.isOwner && !perm.permissions['ORG_MEMBERS'])) {
    return svcFail(403, "Interdit. Vous n'avez pas la permission d'expulser un membre.");
  }

  const targetMember = await prisma.orgMember.findUnique({ where: { id: kickedId } });

  // La cible doit appartenir à l'organisation contre laquelle la permission a été vérifiée.
  if (!targetMember || targetMember.organizationId !== orgId) {
    return svcFail(404, "L'utilisateur ciblé n'est pas ou plus membre de cette organisation.");
  }
  // kickedId est un OrgMember.id, pas un sub (audit QA20).
  if (targetMember.userId === userId) return svcFail(400, 'Vous ne pouvez pas vous expulser vous-même.');

  // Propriétaire réel (Organization.ownerId), pas le champ legacy role (audit QA20).
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
  if (org?.ownerId === targetMember.userId) return svcFail(403, "Impossible d'expulser le propriétaire de l'organisation.");

  // Hiérarchie : un délégué n'expulse que des membres strictement en dessous de lui (audit QA6).
  if (!perm.isOwner && !(await canActOnMember(userId, orgId, targetMember.userId))) {
    return svcFail(403, 'Vous ne pouvez pas expulser un membre de rang égal ou supérieur au vôtre.');
  }

  // Révocation complète, identique à un départ (audits QA2 / QW3).
  await revokeOrgMembership(orgId, kickedId, targetMember.userId, 'member_removed');
  io.to(`org:${orgId}`).emit('member:kicked', { orgId, memberId: kickedId });
  return svcOk({ message: "L'utilisateur a été expulsé avec succès." });
}

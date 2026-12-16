import { prisma } from '@/lib/prisma.js';
import { errorTag } from '@/services/aiRuntime/conversationResult.js';
import { io } from '@/websocket/ws.js';
import { revokeUserTickets } from '@/cdn/cdnClient.js';
import getPermission, { invalidateUserPermissions } from '@/utils/getPermission.js';
import { canActOnMember, svcFail, svcOk } from '@/services/roleService.js';
import { defaultConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { deletePersonalProvidersOf } from '@/services/ai/personalProviders.js';
import { removeEntriesForSpace, revokeDelegations } from '@/services/aiRuntime/delegationService.js';
import { lockSpaceRow, requireRotationsLocked, type RotationReason } from '@/services/keyRotation/keyRotationService.js';
import { evictFromCalls } from '@/utils/LiveKit.js';
import { revokeTranscriptAccess, revokeTranscriptAccessInOrg } from '@/services/callTranscripts/callTranscriptService.js';
import { revokeBoardAccess } from '@/websocket/board/boardEvents.js';
import { deleteMemoryOf } from '@/services/ai/memory/memoryLifecycle.js';
import { deleteWhiteboardsOf } from '@/services/whiteboards/whiteboardLifecycle.js';

/** Délai des transactions de révocation : verrous de ligne de chaque ressource touchée (org de 1 000 membres ou plus). */
const REVOCATION_TX_TIMEOUT_MS = 30_000;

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

  // PC118 : transaction interactive qui verrouille d'abord l'espace et chaque salon où un retiré détient une copie, relit
  // versions et détenteurs sous la transaction et crée les rotations exigées (docs/plan/14 §4.1), puis retire l'accès et
  // les copies. Les listes de membres sont relues sous verrou (un retrait concurrent n'écrase pas l'autre).
  await prisma.$transaction(async (tx) => {
    await lockSpaceRow(tx, spaceId);
    await requireRotationsLocked(tx, { spaceIds: [spaceId], threadIds: threads.map(t => t.id), userIds, reason });
    const freshSpace = await tx.workSpace.findUnique({ where: { id: spaceId }, select: { membersId: true } });
    await tx.workSpace.update({ where: { id: spaceId }, data: { membersId: without(freshSpace?.membersId ?? space.membersId, removed) } });
    for (const c of categories) {
      await tx.category.update({ where: { id: c.id }, data: { membersId: without(c.membersId, removed) } });
    }
    const freshThreads = await tx.thread.findMany({ where: { id: { in: touchedThreads.map(t => t.id) } }, select: { id: true, membersId: true, writersId: true } });
    for (const t of freshThreads) {
      await tx.thread.update({ where: { id: t.id }, data: { membersId: without(t.membersId, removed), writersId: without(t.writersId, removed) } });
    }
    await tx.threadKey.deleteMany({ where: { userId: { in: userIds }, thread: { workspaceId: spaceId } } });
    await tx.workspaceKey.deleteMany({ where: { userId: { in: userIds }, workspaceId: spaceId } });
    // Transcriptions d'appel (L19a, §4.9) : ils perdent le droit sur les dossiers des salons de l'espace.
    await revokeTranscriptAccess(tx, threads.map(t => t.id), userIds);
  }, { timeout: REVOCATION_TX_TIMEOUT_MS });

  // PC120 : les retirés sortent des appels en cours des salons de l'espace.
  void evictFromCalls(threads.map(t => t.id), userIds);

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
  // Tableaux blancs ouverts : sortie et nouvelle clé de session (board/boardHub.ts).
  void revokeBoardAccess(userIds);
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

  // PC118, PC116 : transaction interactive qui verrouille d'abord chaque espace et chaque salon (privés et publics de
  // l'accueil) où il détient une copie, relit versions et détenteurs sous la transaction et crée les rotations exigées ;
  // le renouvellement est paresseux (14 §4.5). Les copies ne sont supprimées qu'APRÈS, dans la même transaction : un échec
  // annule tout (ni clés effacées sans rotation, ni rotation sans retrait).
  await prisma.$transaction(async (tx) => {
    await requireRotationsLocked(tx, { spaceIds: spaces.map(s => s.id), threadIds: threads.map(t => t.id), userIds: [userId], reason });
    await tx.orgMember.delete({ where: { id: orgMemberId } });
    // L'OrgKey survivante ré-inscrivait le socket à la room de l'org (L4).
    await tx.orgKey.deleteMany({ where: { userId, orgId } });
    const freshSpaces = await tx.workSpace.findMany({ where: { id: { in: memberSpaces.map(s => s.id) } }, select: { id: true, membersId: true } });
    for (const s of freshSpaces) {
      await tx.workSpace.update({ where: { id: s.id }, data: { membersId: without(s.membersId, removed) } });
    }
    for (const c of categories) {
      await tx.category.update({ where: { id: c.id }, data: { membersId: without(c.membersId, removed) } });
    }
    const freshThreads = await tx.thread.findMany({ where: { id: { in: touchedThreads.map(t => t.id) } }, select: { id: true, membersId: true, writersId: true } });
    for (const t of freshThreads) {
      await tx.thread.update({ where: { id: t.id }, data: { membersId: without(t.membersId, removed), writersId: without(t.writersId, removed) } });
    }
    await tx.threadKey.deleteMany({ where: { userId, thread: inOrg } });
    await tx.workspaceKey.deleteMany({ where: { userId, workspace: { orgId } } });
    // Transcriptions d'appel (L19a, §4.9) : il perd le droit sur les dossiers de cette org (borné par SES participations).
    await revokeTranscriptAccessInOrg(tx, orgId, userId);
    await tx.calendarAccessGrant.updateMany({
      where: {
        organizationId: orgId,
        status: { in: ['PENDING', 'ACCEPTED'] },
        OR: [{ granteeId: userId }, { ownerId: userId }],
      },
      data: { status: 'REVOKED', respondedAt: new Date() },
    });
    await tx.agendaFeedToken.deleteMany({ where: { userId, organizationId: orgId } });
    // Fournisseurs IA personnels et accords « toujours autoriser » du membre dans cette org (L17-model+byok, PC145) :
    // AVANT les autres effacements IA ; clés effacées avec la ligne.
    await deletePersonalProvidersOf(tx, orgId, userId);
    // Politiques d'org des fonctionnalités IA (L03h, 07 §10, sans @relation) : ses lignes de liste et son opt-in.
    await tx.aiFeaturePolicyMember.deleteMany({ where: { orgId, userId } });
    await tx.aiFeatureOptIn.deleteMany({ where: { orgId, userId } });
    // Mémoire de l'agent (15 §4.6, PC135) : ses souvenirs et sa clé dans CETTE org partent avec lui.
    await deleteMemoryOf(tx, orgId, userId);
    // Tableaux blancs personnels (sans @relation) : ses tableaux et sa clé dans CETTE org partent avec lui.
    await deleteWhiteboardsOf(tx, orgId, userId);
  }, { timeout: REVOCATION_TX_TIMEOUT_MS });

  // PC120 : il sort des appels en cours de l'org.
  void evictFromCalls(threads.map(t => t.id), [userId]);

  invalidateUserPermissions(userId);

  // Le canal temps réel doit cesser immédiatement : sans ça, le socket
  // continue de recevoir notif:new-message / new-message (audit QW3).
  io.in(`user:${userId}`).socketsLeave([
    `org:${orgId}`,
    ...spaces.map(s => `space:${s.id}`),
    ...threads.map(t => `thread:${t.id}`),
  ]);
  void revokeBoardAccess([userId]);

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

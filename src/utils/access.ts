import { prisma } from '@/lib/prisma.js';
import getPermission, { type PermissionResult } from '@/utils/getPermission.js';

/**
 * Helpers d'accès explicites aux espaces et aux salons.
 *
 * `getPermission()` répond « est membre de l'organisation », mais ses appelants
 * lisent trop souvent « est autorisé sur cette ressource » : il ne consulte ni
 * `WorkSpace.membersId`, ni `Thread.isPrivate` / `Thread.membersId`, qui sont
 * deux frontières applicatives réelles. Le motif `if (!perm) return 403;` laisse
 * donc passer tout membre de l'organisation sur n'importe quelle ressource de
 * celle-ci.
 *
 * Ces deux helpers portent la règle complète, une fois, au lieu de la
 * redécrire route par route — cf. audits P4, P5, P6 et P7 (20/09), qui sont
 * quatre occurrences de cette même ambiguïté.
 */

export type AccessResult =
  | { ok: true; perm: PermissionResult }
  | { ok: false; status: number; error: string };

/**
 * Accès à un espace : membre de l'organisation ET membre de l'espace.
 *
 * `WorkSpace.membersId` est appliqué par `GET /api/spaces/:spaceId` mais était
 * oublié par ses routes sœurs (audit P7). Le propriétaire de l'organisation
 * conserve un accès transverse.
 */
export async function requireSpaceAccess(userId: string, spaceId: string): Promise<AccessResult> {
  const perm = await getPermission(userId, { spaceId });
  if (!perm) return { ok: false, status: 403, error: 'Unauthorized' };
  if (perm.isOwner) return { ok: true, perm };

  const space = await prisma.workSpace.findFirst({
    where: { id: spaceId, membersId: { has: userId } },
    select: { id: true },
  });
  if (!space) {
    return { ok: false, status: 403, error: "Unauthorized: vous n'êtes pas membre de cet espace" };
  }

  return { ok: true, perm };
}

/**
 * Accès à un salon : membre de l'organisation ET, si le salon est privé,
 * membre explicite du salon.
 *
 * C'est la règle qu'appliquait déjà le handler WebSocket `join-thread`, et que
 * les voies REST contournaient (audits P4, P5, P6).
 */
export async function requireThreadAccess(userId: string, threadId: string): Promise<AccessResult> {
  const perm = await getPermission(userId, { threadId });
  if (!perm) return { ok: false, status: 403, error: 'Unauthorized' };

  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    select: { isPrivate: true, membersId: true },
  });
  if (!thread) return { ok: false, status: 404, error: 'Thread not found' };

  if (thread.isPrivate && !thread.membersId.includes(userId) && !perm.isOwner) {
    return { ok: false, status: 403, error: 'Accès refusé à ce salon privé' };
  }

  return { ok: true, perm };
}

/**
 * Variante booléenne de `requireSpaceAccess`, quand la permission a déjà été
 * résolue par l'appelant et qu'on ne veut pas la re-résoudre.
 */
export async function isSpaceMember(
  userId: string,
  spaceId: string,
  perm: { isOwner: boolean }
): Promise<boolean> {
  if (perm.isOwner) return true;
  const space = await prisma.workSpace.findFirst({
    where: { id: spaceId, membersId: { has: userId } },
    select: { id: true },
  });
  return !!space;
}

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
 * Accès à un salon : membre de l'organisation, et
 * - salon privé : membre explicite du salon ;
 * - salon d'un espace : membre de l'espace OU membre explicite du salon.
 * Le propriétaire de l'organisation conserve un accès transverse.
 *
 * L'appartenance à l'espace manquait : `getPermission(userId, { threadId })`
 * ne transmettait ni l'espace ni ses surcharges de rôles au calcul, si bien
 * que tout membre de l'organisation recevait l'historique (auteurs, dates,
 * réactions, noms de fichiers) des salons d'espaces auxquels il n'avait
 * aucun lien.
 * Les permissions sont désormais résolues sur l'espace du salon (surcharges
 * de rôles comprises), comme le fait requireSpaceAccess.
 */
export async function requireThreadAccess(userId: string, threadId: string): Promise<AccessResult> {
  // Une seule lecture du salon (privé, membres, espace et son org) : elle
  // fournit aussi l'orgId, que getPermission devait sinon résoudre par une
  // requête de plus.
  const thread = await prisma.thread.findUnique({
    where: { id: threadId },
    select: {
      isPrivate: true,
      membersId: true,
      organizationId: true,
      workspaceId: true,
      workspace: { select: { orgId: true, membersId: true } },
    },
  });
  // 403 plutôt que 404 : ne pas confirmer l'existence d'un salon à un tiers.
  const orgId = thread?.organizationId ?? thread?.workspace?.orgId;
  if (!thread || !orgId) return { ok: false, status: 403, error: 'Unauthorized' };

  const perm = await getPermission(
    userId,
    thread.workspaceId ? { orgId, spaceId: thread.workspaceId } : { orgId }
  );
  if (!perm) return { ok: false, status: 403, error: 'Unauthorized' };
  if (perm.isOwner) return { ok: true, perm };

  // Membre explicite du salon : c'est à lui que la clé E2EE du salon est
  // distribuée — il y a accès même sans être membre de l'espace.
  const isThreadMember = thread.membersId.includes(userId);

  if (thread.isPrivate && !isThreadMember) {
    return { ok: false, status: 403, error: 'Accès refusé à ce salon privé' };
  }

  if (thread.workspaceId && !isThreadMember && !thread.workspace?.membersId.includes(userId)) {
    return { ok: false, status: 403, error: "Unauthorized: vous n'êtes pas membre de cet espace" };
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

/**
 * Portée d'une tâche : appartenance à l'org ET, pour une tâche d'espace, à
 * l'espace. getPermission seul ne prouve que l'org : tout membre lisait et
 * créait des tâches dans les espaces restreints (audit QA8, classe P7).
 */
export async function canAccessTaskScope(
  userId: string,
  orgId: string,
  spaceId?: string | null
): Promise<PermissionResult | null> {
  const perm = await getPermission(userId, { orgId, spaceId: spaceId || undefined });
  if (!perm) return null;
  if (spaceId && !(await isSpaceMember(userId, spaceId, perm))) return null;
  return perm;
}

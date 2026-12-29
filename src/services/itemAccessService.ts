import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import getPermission, { invalidateUserPermissions } from '@/utils/getPermission.js';
import { resolvePermissionsFull } from '@/utils/resolvePermission.js';
import { isSpaceMember } from '@/utils/access.js';
import { normalizeOverrides, type Permission, type PermissionValue } from '@/config/permissions.config.js';
import { checkOverrideChange, getMemberRank } from '@/services/roleService.js';
import { io } from '@/websocket/ws.js';
import { revokeBoardAccess } from '@/websocket/board/boardEvents.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

/**
 * « Gérer les accès » d'un fichier ou d'un dossier de space : pour chaque
 * membre du space, aucun accès, voir, ou voir et modifier — ou « par
 * défaut », c'est-à-dire ce que donnent ses rôles, le space et les dossiers
 * parents. Traduit en surcharges individuelles VIEW / READ / WRITE / UPLOAD.
 * Logique de routes/itemAccess.ts, partagée avec les outils IA get_item_access / set_item_access.
 */

export type AccessLevel = 'none' | 'read' | 'write';
export type ItemKind = 'file' | 'folder';

const ACCESS_KEYS: Permission[] = ['VIEW', 'READ', 'WRITE', 'UPLOAD'];

const LEVEL_VALUES: Record<AccessLevel, Record<string, PermissionValue>> = {
  none:  { VIEW: 'DENY',  READ: 'DENY',  WRITE: 'DENY',  UPLOAD: 'DENY' },
  read:  { VIEW: 'ALLOW', READ: 'ALLOW', WRITE: 'DENY',  UPLOAD: 'DENY' },
  write: { VIEW: 'ALLOW', READ: 'ALLOW', WRITE: 'ALLOW', UPLOAD: 'ALLOW' },
};

function levelFromPermissions(p: Partial<Record<Permission, boolean>>): AccessLevel {
  if (!p.VIEW || !p.READ) return 'none';
  return p.WRITE && p.UPLOAD ? 'write' : 'read';
}

/** Niveau porté par les surcharges individuelles d'un membre, s'il en a. */
function levelFromOverrides(values: Map<string, PermissionValue>): AccessLevel | null {
  if (!ACCESS_KEYS.some(k => values.has(k))) return null;
  if (values.get('VIEW') === 'DENY' || values.get('READ') === 'DENY') return 'none';
  return values.get('WRITE') === 'ALLOW' ? 'write' : 'read';
}

interface Item {
  kind: ItemKind;
  id: string;
  orgId: string;
  spaceId: string;
  ownerId: string;
}

async function loadItem(kind: ItemKind, id: string, orgId: string): Promise<Item | null> {
  const row = kind === 'file'
    ? await prisma.storedFile.findFirst({ where: { id, orgId }, select: { workspaceId: true, ownerId: true } })
    : await prisma.folder.findFirst({ where: { id, orgId }, select: { workspaceId: true, ownerId: true } });
  if (!row?.workspaceId) return null;
  return { kind, id, orgId, spaceId: row.workspaceId, ownerId: row.ownerId };
}

const target = (item: Item) => item.kind === 'file'
  ? { orgId: item.orgId, spaceId: item.spaceId, fileId: item.id }
  : { orgId: item.orgId, spaceId: item.spaceId, folderId: item.id };

async function loadRows(item: Item) {
  return item.kind === 'file'
    ? prisma.filePermission.findMany({ where: { fileId: item.id } })
    : prisma.folderPermission.findMany({ where: { folderId: item.id } });
}

/**
 * Qui gère les accès : le propriétaire de l'org, ORG_ROLES, le propriétaire
 * de l'élément (jusqu'à son propre rang), ou SPACE_PERMISSIONS dans le space.
 */
async function resolveManager(userId: string, item: Item) {
  const orgPerm = await getPermission(userId, { orgId: item.orgId });
  if (!orgPerm) return null;
  if (orgPerm.isOwner || orgPerm.permissions['ORG_ROLES']) {
    return { perm: orgPerm, allowEqualRank: false };
  }
  const itemPerm = await getPermission(userId, target(item));
  if (!itemPerm || !(await isSpaceMember(userId, item.spaceId, itemPerm))) return null;
  if (item.ownerId === userId) return { perm: itemPerm, allowEqualRank: true };
  if (itemPerm.permissions['SPACE_PERMISSIONS']) return { perm: itemPerm, allowEqualRank: false };
  return null;
}


const MEMBER_BATCH = 10;

export interface ItemAccessMember {
  userId: string;
  override: AccessLevel | null;
  inherited: AccessLevel;
  effective: AccessLevel;
  locked: 'owner' | 'org-owner' | 'superior' | null;
}

/** Accès des membres du space à un fichier ou dossier (GET /orgs/:orgId/:kind/:itemId/access). */
export async function getItemAccess(userId: string, orgId: string, kind: ItemKind, itemId: string): Promise<ServiceResult<{ canManage: boolean; members: ItemAccessMember[] }>> {
  const item = await loadItem(kind, itemId, orgId);
  if (!item) return fail(404, 'Élément introuvable dans cette organisation');

  const manager = await resolveManager(userId, item);
  if (!manager) {
    // Sans droit de gestion, on peut encore consulter, si l'on voit l'élément.
    const own = await getPermission(userId, target(item));
    if (!own || !own.permissions['VIEW'] || !(await isSpaceMember(userId, item.spaceId, own))) {
      return fail(403, 'Unauthorized');
    }
  }

  const [space, org] = await Promise.all([
    prisma.workSpace.findUnique({ where: { id: item.spaceId }, select: { membersId: true } }),
    prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } }),
  ]);
  const memberIds = (space?.membersId ?? []).filter(id => id !== userId);

  const overrides = normalizeOverrides(await loadRows(item), kind);
  const actorRank = manager ? (await getMemberRank(orgId, userId)) + (manager.allowEqualRank ? 1 : 0) : -1;

  const resolveMember = async (memberId: string): Promise<ItemAccessMember> => {
    const values = new Map(overrides.filter(o => o.userId === memberId).map(o => [o.permission, o.value]));
    const override = levelFromOverrides(values);
    const inheritedFull = await resolvePermissionsFull(memberId, target(item), {
      ignoreUserOverrideOn: kind === 'file' ? { fileId: item.id } : { folderId: item.id },
    });
    const inherited = inheritedFull ? levelFromPermissions(inheritedFull.permissions) : 'none';

    let locked: ItemAccessMember['locked'] = null;
    if (memberId === item.ownerId) locked = 'owner';
    else if (memberId === org?.ownerId) locked = 'org-owner';
    else if (manager && !manager.perm.isOwner && (await getMemberRank(orgId, memberId)) >= actorRank) locked = 'superior';

    const effective: AccessLevel = locked === 'owner' || locked === 'org-owner' ? 'write' : (override ?? inherited);
    return { userId: memberId, override, inherited, effective, locked };
  };

  // Par lots : une org compte des centaines de membres, jamais une rafale de requêtes simultanées.
  const members: ItemAccessMember[] = [];
  for (let i = 0; i < memberIds.length; i += MEMBER_BATCH) {
    members.push(...await Promise.all(memberIds.slice(i, i + MEMBER_BATCH).map(resolveMember)));
  }

  return ok({ canManage: !!manager, members });
}

export const itemAccessPutSchema = z.object({
  access: z.array(z.object({
    userId: z.string().min(1),
    level: z.enum(['none', 'read', 'write', 'inherit']),
  })).max(500),
});

export type ItemAccessChange = z.infer<typeof itemAccessPutSchema>['access'][number];

/** Refus de `checkOverrideChange` : `body` est la réponse JSON historique de la route (avec les permissions en cause). */
export type SetItemAccessRefusal = { ok: false; status: number; error: string; body: { status: number; error: string; permissions?: string[] } };

/** Règle l'accès de membres à un fichier ou dossier (PUT /orgs/:orgId/:kind/:itemId/access). */
export async function setItemAccess(
  userId: string,
  orgId: string,
  kind: ItemKind,
  itemId: string,
  changes: ItemAccessChange[],
): Promise<ServiceResult<{ ok: true }> | SetItemAccessRefusal> {
  const item = await loadItem(kind, itemId, orgId);
  if (!item) return fail(404, 'Élément introuvable dans cette organisation');

  const manager = await resolveManager(userId, item);
  if (!manager) return fail(403, 'Vous ne pouvez pas gérer les accès de cet élément');

  // Seuls les membres du space ont un accès à régler ; jamais le
  // propriétaire de l'élément ni soi-même.
  const space = await prisma.workSpace.findUnique({ where: { id: item.spaceId }, select: { membersId: true } });
  if (changes.some(c => !space?.membersId.includes(c.userId) || c.userId === item.ownerId || c.userId === userId)) {
    return fail(400, 'Membre invalide pour cet élément');
  }

  // Toutes les autres surcharges (rôles, autres membres, autres permissions) restent en place.
  const previous = normalizeOverrides(await loadRows(item), kind);
  const changed = new Set(changes.map(c => c.userId));
  const next = previous.filter(o => !(o.userId && changed.has(o.userId) && ACCESS_KEYS.includes(o.permission)));
  for (const { userId: memberId, level } of changes) {
    if (level === 'inherit') continue;
    for (const [permission, value] of Object.entries(LEVEL_VALUES[level])) {
      next.push({ roleId: null, userId: memberId, permission: permission as Permission, value });
    }
  }

  const refusal = await checkOverrideChange(orgId, userId, manager.perm, previous, next, { allowEqualRank: manager.allowEqualRank });
  if (refusal) return { ok: false, status: refusal.status, error: refusal.error, body: refusal };

  await prisma.$transaction(async (tx) => {
    if (kind === 'file') {
      await tx.filePermission.deleteMany({ where: { fileId: item.id } });
      if (next.length) await tx.filePermission.createMany({ data: next.map(o => ({ fileId: item.id, ...o })) });
    } else {
      await tx.folderPermission.deleteMany({ where: { folderId: item.id } });
      if (next.length) await tx.folderPermission.createMany({ data: next.map(o => ({ folderId: item.id, ...o })) });
    }
  });

  // Effet immédiat : sans ça, le cache de 30 s laissait l'accès ouvert.
  for (const memberId of changed) invalidateUserPermissions(memberId);
  io.to(`space:${item.spaceId}`).emit('files:access-updated', { spaceId: item.spaceId, kind, id: item.id });
  // Documents et tableaux ouverts en direct : droit d'écrire mis à jour, ou exclusion, tout de suite (pas à la
  // revérification périodique d'une minute).
  void revokeBoardAccess([...changed]);

  return ok({ ok: true });
}

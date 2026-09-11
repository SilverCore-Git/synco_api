import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { generateRepoConnectionKeyPair } from '@/utils/sshKey.js';
import { syncSingleConnection } from '@/scripts/sync-repos.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

// ============================================
// Permissions
// ============================================

async function requirePermission(userId: string, orgId: string, manage: boolean): Promise<ServiceResult<true>> {
  const perm = await getPermission(userId, { orgId });
  if (!perm) return fail(403, 'Accès refusé.');
  if (!perm.isOwner) {
    const key = manage ? 'ORG_REPOS_MANAGE' : 'ORG_REPOS';
    if (!perm.permissions[key]) {
      return fail(403, manage ? 'Permission ORG_REPOS_MANAGE requise.' : 'Permission ORG_REPOS requise.');
    }
  }
  return ok(true);
}

// ============================================
// Connexions
// ============================================

// La clé privée ne doit JAMAIS quitter le serveur — cette fonction est le
// seul point de sortie autorisé pour une RepoConnection lue depuis Prisma.
function toSafeConnection<T extends { privateKey?: unknown }>(connection: T): Omit<T, 'privateKey'> {
  const { privateKey: _privateKey, ...safe } = connection;
  return safe;
}

export interface CreateConnectionInput {
  name: string;
  remoteUrl: string;
}

export async function createConnection(
  userId: string,
  orgId: string,
  spaceId: string,
  input: CreateConnectionInput
): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId } });
  if (!space) return fail(404, 'Espace introuvable pour cette organisation.');

  const { publicKey, privateKey, keyFingerprint } = generateRepoConnectionKeyPair(`synco-repos-${orgId}`);

  const connection = await prisma.$transaction(async (tx) => {
    const created = await tx.repoConnection.create({
      data: {
        spaceId,
        organizationId: orgId,
        name: input.name,
        remoteUrl: input.remoteUrl,
        publicKey,
        privateKey,
        keyFingerprint,
      },
    });
    // Relation 1:1 non-nullable — le Repository est créé atomiquement avec
    // sa connexion (cf. plan : "un remote = un repo suivi").
    await tx.repository.create({
      data: {
        name: input.name,
        connectionId: created.id,
        spaceId,
        organizationId: orgId,
      },
    });
    return created;
  });

  return ok(toSafeConnection(connection));
}

export async function listConnections(userId: string, orgId: string, spaceId: string): Promise<ServiceResult<any[]>> {
  const permCheck = await requirePermission(userId, orgId, false);
  if (!permCheck.ok) return permCheck;

  const connections = await prisma.repoConnection.findMany({
    where: { organizationId: orgId, spaceId },
    orderBy: { createdAt: 'desc' },
  });
  return ok(connections.map(toSafeConnection));
}

export async function getConnectionPublicKey(
  userId: string,
  orgId: string,
  connectionId: string
): Promise<ServiceResult<{ publicKey: string; keyFingerprint: string | null }>> {
  const permCheck = await requirePermission(userId, orgId, false);
  if (!permCheck.ok) return permCheck;

  const connection = await prisma.repoConnection.findFirst({
    where: { id: connectionId, organizationId: orgId },
    select: { publicKey: true, keyFingerprint: true },
  });
  if (!connection) return fail(404, 'Connexion introuvable.');
  return ok(connection);
}

export interface UpdateConnectionInput {
  name?: string;
  isActive?: boolean;
}

export async function updateConnection(
  userId: string,
  orgId: string,
  connectionId: string,
  input: UpdateConnectionInput
): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const connection = await prisma.repoConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
  if (!connection) return fail(404, 'Connexion introuvable.');

  const updated = await prisma.repoConnection.update({
    where: { id: connectionId },
    data: { name: input.name, isActive: input.isActive },
  });
  return ok(toSafeConnection(updated));
}

export async function deleteConnection(
  userId: string,
  orgId: string,
  connectionId: string
): Promise<ServiceResult<{ connectionId: string }>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const connection = await prisma.repoConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
  if (!connection) return fail(404, 'Connexion introuvable.');

  // Supprime la ligne (donc la clé chiffrée) côté Synco uniquement — la clé
  // reste listée côté hébergeur Git tant que l'utilisateur ne l'enlève pas
  // manuellement (Synco n'a aucun accès en écriture pour le faire).
  // Cascade -> Repository -> Branch (voir schema.prisma).
  await prisma.repoConnection.delete({ where: { id: connectionId } });
  return ok({ connectionId });
}

export async function triggerManualSync(
  userId: string,
  orgId: string,
  connectionId: string
): Promise<ServiceResult<{ syncStatus: string }>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const connection = await prisma.repoConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
  if (!connection) return fail(404, 'Connexion introuvable.');
  if (!connection.isActive) return fail(400, 'Connexion inactive — réactivez-la avant de synchroniser.');

  // Fire-and-forget : la réponse HTTP ne bloque pas sur la synchronisation
  // git elle-même. Le client est notifié en temps réel via websocket
  // (repos:connection-synced) une fois le sync terminé.
  syncSingleConnection(connectionId).catch(err => {
    console.error(`[reposService] Sync manuelle de la connexion ${connectionId} a échoué :`, err);
  });

  return ok({ syncStatus: 'syncing' });
}

// ============================================
// Repositories
// ============================================

const repoListInclude = {
  project: { select: { id: true, name: true } },
  connection: {
    select: { id: true, syncStatus: true, lastSyncedAt: true, lastSyncError: true, defaultBranchName: true, isActive: true },
  },
  branches: { select: { id: true, name: true, isDefault: true, status: true } },
} as const;

export async function listRepos(userId: string, orgId: string, spaceId: string): Promise<ServiceResult<any[]>> {
  const permCheck = await requirePermission(userId, orgId, false);
  if (!permCheck.ok) return permCheck;

  const repos = await prisma.repository.findMany({
    where: { organizationId: orgId, spaceId },
    include: repoListInclude,
    orderBy: { createdAt: 'desc' },
  });
  return ok(repos);
}

export async function getRepo(userId: string, orgId: string, repositoryId: string): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, false);
  if (!permCheck.ok) return permCheck;

  const repo = await prisma.repository.findFirst({
    where: { id: repositoryId, organizationId: orgId },
    include: {
      project: { select: { id: true, name: true } },
      connection: {
        select: { id: true, syncStatus: true, lastSyncedAt: true, lastSyncError: true, defaultBranchName: true, isActive: true },
      },
      branches: true,
    },
  });
  if (!repo) return fail(404, 'Repository introuvable.');
  return ok(repo);
}

export interface UpdateRepositoryInput {
  tags?: string[];
  status?: string;
  projectId?: string | null;
}

export async function updateRepo(
  userId: string,
  orgId: string,
  repositoryId: string,
  input: UpdateRepositoryInput
): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const repo = await prisma.repository.findFirst({ where: { id: repositoryId, organizationId: orgId } });
  if (!repo) return fail(404, 'Repository introuvable.');

  if (input.projectId) {
    const project = await prisma.repoProject.findFirst({ where: { id: input.projectId, organizationId: orgId } });
    if (!project) return fail(400, 'Projet introuvable pour cette organisation.');
  }

  const updated = await prisma.repository.update({
    where: { id: repositoryId },
    data: {
      tags: input.tags,
      status: input.status,
      // `projectId: undefined` laisse le champ inchangé ; `null` explicite
      // retire le repo de son projet (Prisma distingue les deux).
      projectId: 'projectId' in input ? input.projectId : undefined,
    },
    include: { project: { select: { id: true, name: true } } },
  });
  return ok(updated);
}

// ============================================
// Projets
// ============================================

export async function listProjects(userId: string, orgId: string, spaceId: string): Promise<ServiceResult<any[]>> {
  const permCheck = await requirePermission(userId, orgId, false);
  if (!permCheck.ok) return permCheck;

  const projects = await prisma.repoProject.findMany({
    where: { organizationId: orgId, spaceId },
    include: { repositories: { select: { id: true, name: true, status: true } } },
    orderBy: { createdAt: 'desc' },
  });
  return ok(projects);
}

export async function createProject(
  userId: string,
  orgId: string,
  spaceId: string,
  input: { name: string }
): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId } });
  if (!space) return fail(404, 'Espace introuvable pour cette organisation.');

  const project = await prisma.repoProject.create({
    data: { name: input.name, spaceId, organizationId: orgId },
  });
  return ok(project);
}

export async function updateProject(
  userId: string,
  orgId: string,
  projectId: string,
  input: { name?: string }
): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const project = await prisma.repoProject.findFirst({ where: { id: projectId, organizationId: orgId } });
  if (!project) return fail(404, 'Projet introuvable.');

  const updated = await prisma.repoProject.update({ where: { id: projectId }, data: { name: input.name } });
  return ok(updated);
}

export async function deleteProject(
  userId: string,
  orgId: string,
  projectId: string
): Promise<ServiceResult<{ projectId: string }>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  const project = await prisma.repoProject.findFirst({ where: { id: projectId, organizationId: orgId } });
  if (!project) return fail(404, 'Projet introuvable.');

  // Les repos du projet ne sont pas supprimés — perdre le groupement ne doit
  // pas supprimer le repo (projectId -> SetNull, cf. schema.prisma).
  await prisma.repoProject.delete({ where: { id: projectId } });
  return ok({ projectId });
}

// ============================================
// Branches
// ============================================

export async function listBranches(userId: string, orgId: string, repositoryId: string): Promise<ServiceResult<any[]>> {
  const permCheck = await requirePermission(userId, orgId, false);
  if (!permCheck.ok) return permCheck;

  const repo = await prisma.repository.findFirst({ where: { id: repositoryId, organizationId: orgId }, select: { id: true } });
  if (!repo) return fail(404, 'Repository introuvable.');

  const branches = await prisma.branch.findMany({
    where: { repositoryId },
    orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
  });
  return ok(branches);
}

export interface UpdateBranchInput {
  tags?: string[];
  status?: string;
}

export async function updateBranch(
  userId: string,
  orgId: string,
  branchId: string,
  input: UpdateBranchInput
): Promise<ServiceResult<any>> {
  const permCheck = await requirePermission(userId, orgId, true);
  if (!permCheck.ok) return permCheck;

  // Tout le reste (sha, auteur, ahead/behind, fork-point...) est dérivé du
  // sync — lecture seule côté API, seuls status/tags sont éditables ici.
  const branch = await prisma.branch.findFirst({ where: { id: branchId, repository: { organizationId: orgId } } });
  if (!branch) return fail(404, 'Branche introuvable.');

  const updated = await prisma.branch.update({
    where: { id: branchId },
    data: { tags: input.tags, status: input.status },
  });
  return ok(updated);
}

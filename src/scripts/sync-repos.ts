/**
 * Moteur de synchronisation du module Repos.
 *
 * `syncAllRepoConnections` est destiné à être appelé depuis le process
 * serveur vivant (via l'endpoint interne `POST /api/repos/internal/sync-all`,
 * lui-même déclenché par un cron externe) plutôt que comme un script isolé —
 * seul le process vivant a accès au singleton websocket `io` pour notifier
 * les clients en temps réel (voir `src/websocket/ws.ts`).
 *
 * Isolation des pannes : chaque connexion est synchronisée dans son propre
 * try/catch — une connexion cassée ne doit jamais empêcher les autres de se
 * synchroniser.
 */
import { prisma } from '../lib/prisma.js';
import { io } from '../websocket/ws.js';
import { isSyncFailure, syncRepoConnection } from '../services/git/gitRemoteClient.js';

// Le frontend (Repos.vue) déstructure `{ connection }` depuis le payload de
// `repos:connection-synced` et lit `connection.spaceId`/`connection.name`/
// `connection.repository` dessus — jamais un payload partiel. `privateKey`
// ne doit JAMAIS être émise (cf. reposService.toSafeConnection, même
// garantie ici).
function toSafeConnectionPayload(
  connection: { privateKey?: unknown; [key: string]: unknown },
  repository: { branches?: unknown; [key: string]: unknown } | null
) {
  const { privateKey: _privateKey, ...safeConnection } = connection;
  let safeRepository: Record<string, unknown> | null = null;
  if (repository) {
    const { branches: _branches, ...rest } = repository;
    safeRepository = rest;
  }
  return { ...safeConnection, repository: safeRepository };
}

export async function syncAllRepoConnections(): Promise<void> {
  const connections = await prisma.repoConnection.findMany({
    where: { isActive: true },
    select: { id: true },
  });

  for (const connection of connections) {
    try {
      await syncSingleConnection(connection.id);
    } catch (error) {
      // Une connexion cassée ne doit jamais interrompre le batch.
      console.error(`[sync-repos] Connexion ${connection.id} — échec inattendu :`, error);
    }
  }
}

export async function syncSingleConnection(connectionId: string): Promise<void> {
  const connection = await prisma.repoConnection.findUnique({
    where: { id: connectionId },
    include: { repository: { include: { branches: true } } },
  });
  if (!connection || !connection.isActive) return;

  if (!connection.repository) {
    // Ne devrait jamais arriver : Repository est créé atomiquement avec
    // RepoConnection (relation 1:1 non-nullable, cf. schéma). Garde-fou.
    console.error(`[sync-repos] Connexion ${connectionId} sans Repository associé — état incohérent, sync ignorée.`);
    await prisma.repoConnection.update({
      where: { id: connectionId },
      data: {
        syncStatus: 'error',
        lastSyncError: 'Aucun Repository associé à cette connexion (état incohérent).',
        lastSyncedAt: new Date(),
      },
    });
    return;
  }

  const repository = connection.repository;

  const syncingConnection = await prisma.repoConnection.update({ where: { id: connectionId }, data: { syncStatus: 'syncing' } });
  io.to(`org:${connection.organizationId}`).emit('repos:connection-synced', {
    connection: toSafeConnectionPayload(syncingConnection, repository),
  });

  const result = await syncRepoConnection({
    remoteUrl: connection.remoteUrl,
    privateKey: connection.privateKey,
  });

  if (isSyncFailure(result)) {
    const syncStatus = result.unsupported ? 'unsupported' : 'error';
    const failedConnection = await prisma.repoConnection.update({
      where: { id: connectionId },
      data: { syncStatus, lastSyncError: result.error, lastSyncedAt: new Date() },
    });
    io.to(`org:${connection.organizationId}`).emit('repos:connection-synced', {
      connection: toSafeConnectionPayload(failedConnection, repository),
    });
    return;
  }

  const okConnection = await prisma.repoConnection.update({
    where: { id: connectionId },
    data: {
      syncStatus: 'ok',
      lastSyncedAt: new Date(),
      lastSyncError: null,
      defaultBranchName: result.defaultBranchName,
    },
  });

  const remoteBranchNames = new Set(result.branches.map(b => b.name));

  for (const branch of result.branches) {
    const updated = await prisma.branch.upsert({
      where: { repositoryId_name: { repositoryId: repository.id, name: branch.name } },
      create: {
        repositoryId: repository.id,
        name: branch.name,
        isDefault: branch.isDefault,
        lastCommitSha: branch.lastCommitSha,
        lastCommitAuthor: branch.lastCommitAuthor,
        lastCommitDate: branch.lastCommitDate,
        lastCommitMessage: branch.lastCommitMessage,
        aheadCount: branch.aheadCount,
        behindCount: branch.behindCount,
        forkPointSha: branch.forkPointSha,
        forkPointDate: branch.forkPointDate,
      },
      update: {
        isDefault: branch.isDefault,
        lastCommitSha: branch.lastCommitSha,
        lastCommitAuthor: branch.lastCommitAuthor,
        lastCommitDate: branch.lastCommitDate,
        lastCommitMessage: branch.lastCommitMessage,
        aheadCount: branch.aheadCount,
        behindCount: branch.behindCount,
        forkPointSha: branch.forkPointSha,
        forkPointDate: branch.forkPointDate,
      },
    });
    io.to(`org:${connection.organizationId}`).emit('repos:branch-updated', { branch: updated });
  }

  const deletedBranches = repository.branches.filter(b => !remoteBranchNames.has(b.name));
  for (const branch of deletedBranches) {
    await prisma.branch.delete({ where: { id: branch.id } });
    io.to(`org:${connection.organizationId}`).emit('repos:branch-deleted', {
      branchId: branch.id,
      repositoryId: repository.id,
    });
  }

  io.to(`org:${connection.organizationId}`).emit('repos:connection-synced', {
    connection: toSafeConnectionPayload(okConnection, repository),
  });
}

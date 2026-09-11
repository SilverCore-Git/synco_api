import type { Response } from 'express';
import * as reposService from '@/services/reposService.js';
import type { ServiceResult } from '@/services/ai/serviceResult.js';

// ============================================
// Glue request/response — traduit ServiceResult en réponse HTTP.
// La logique métier (permissions, requêtes Prisma) vit dans reposService.ts.
// ============================================

// Réponse avec l'entité/la liste nommée sous une clé explicite (convention
// de webhooks.ts : `{ success, webhook }` / `{ success, webhooks }` — jamais
// une enveloppe générique `data`, pour matcher le contrat attendu par le
// frontend, cf. src/types/repos.ts).
function respond(res: Response, result: ServiceResult<unknown>, key: string, successStatus = 200): void {
  if (!result.ok) {
    res.status(result.status).json({ success: false, error: result.error });
    return;
  }
  res.status(successStatus).json({ success: true, [key]: result.data });
}

// Pour les résultats déjà "plats" (le service renvoie directement
// `{connectionId}`, `{publicKey, keyFingerprint}`, `{syncStatus}`...) —
// évite un double niveau d'imbrication inutile.
function respondFlat(res: Response, result: ServiceResult<unknown>, successStatus = 200): void {
  if (!result.ok) {
    res.status(result.status).json({ success: false, error: result.error });
    return;
  }
  res.status(successStatus).json({ success: true, ...(result.data as Record<string, unknown>) });
}

function handleError(res: Response, label: string, error: unknown): void {
  console.error(`[ReposController] ${label} error:`, error);
  res.status(500).json({ success: false, error: 'Internal Server Error' });
}

// ─── Connexions ─────────────────────────────────────────────────────────

export async function createConnection(req: any, res: Response): Promise<void> {
  try {
    const { orgId, spaceId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.createConnection(userId, orgId, spaceId, req.validatedConnectionData);
    respond(res, result, 'connection', 201);
  } catch (error) {
    handleError(res, 'createConnection', error);
  }
}

export async function listConnections(req: any, res: Response): Promise<void> {
  try {
    const { orgId, spaceId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.listConnections(userId, orgId, spaceId);
    respond(res, result, 'connections');
  } catch (error) {
    handleError(res, 'listConnections', error);
  }
}

export async function getConnectionPublicKey(req: any, res: Response): Promise<void> {
  try {
    const { orgId, connectionId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.getConnectionPublicKey(userId, orgId, connectionId);
    respondFlat(res, result);
  } catch (error) {
    handleError(res, 'getConnectionPublicKey', error);
  }
}

export async function updateConnection(req: any, res: Response): Promise<void> {
  try {
    const { orgId, connectionId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.updateConnection(userId, orgId, connectionId, req.validatedConnectionData);
    respond(res, result, 'connection');
  } catch (error) {
    handleError(res, 'updateConnection', error);
  }
}

export async function deleteConnection(req: any, res: Response): Promise<void> {
  try {
    const { orgId, connectionId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.deleteConnection(userId, orgId, connectionId);
    respondFlat(res, result);
  } catch (error) {
    handleError(res, 'deleteConnection', error);
  }
}

export async function triggerManualSync(req: any, res: Response): Promise<void> {
  try {
    const { orgId, connectionId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.triggerManualSync(userId, orgId, connectionId);
    respondFlat(res, result, 202);
  } catch (error) {
    handleError(res, 'triggerManualSync', error);
  }
}

// ─── Repositories ───────────────────────────────────────────────────────

export async function listRepos(req: any, res: Response): Promise<void> {
  try {
    const { orgId, spaceId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.listRepos(userId, orgId, spaceId);
    respond(res, result, 'repositories');
  } catch (error) {
    handleError(res, 'listRepos', error);
  }
}

export async function getRepo(req: any, res: Response): Promise<void> {
  try {
    const { orgId, repositoryId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.getRepo(userId, orgId, repositoryId);
    respond(res, result, 'repository');
  } catch (error) {
    handleError(res, 'getRepo', error);
  }
}

export async function updateRepo(req: any, res: Response): Promise<void> {
  try {
    const { orgId, repositoryId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.updateRepo(userId, orgId, repositoryId, req.validatedRepositoryData);
    respond(res, result, 'repository');
  } catch (error) {
    handleError(res, 'updateRepo', error);
  }
}

// ─── Projets ────────────────────────────────────────────────────────────

export async function listProjects(req: any, res: Response): Promise<void> {
  try {
    const { orgId, spaceId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.listProjects(userId, orgId, spaceId);
    respond(res, result, 'projects');
  } catch (error) {
    handleError(res, 'listProjects', error);
  }
}

export async function createProject(req: any, res: Response): Promise<void> {
  try {
    const { orgId, spaceId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.createProject(userId, orgId, spaceId, req.validatedRepoProjectData);
    respond(res, result, 'project', 201);
  } catch (error) {
    handleError(res, 'createProject', error);
  }
}

export async function updateProject(req: any, res: Response): Promise<void> {
  try {
    const { orgId, projectId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.updateProject(userId, orgId, projectId, req.validatedRepoProjectData);
    respond(res, result, 'project');
  } catch (error) {
    handleError(res, 'updateProject', error);
  }
}

export async function deleteProject(req: any, res: Response): Promise<void> {
  try {
    const { orgId, projectId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.deleteProject(userId, orgId, projectId);
    respondFlat(res, result);
  } catch (error) {
    handleError(res, 'deleteProject', error);
  }
}

// ─── Branches ───────────────────────────────────────────────────────────

export async function listBranches(req: any, res: Response): Promise<void> {
  try {
    const { orgId, repositoryId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.listBranches(userId, orgId, repositoryId);
    respond(res, result, 'branches');
  } catch (error) {
    handleError(res, 'listBranches', error);
  }
}

export async function updateBranch(req: any, res: Response): Promise<void> {
  try {
    const { orgId, branchId } = req.params;
    const userId = req.user!.sub;
    const result = await reposService.updateBranch(userId, orgId, branchId, req.validatedBranchData);
    respond(res, result, 'branch');
  } catch (error) {
    handleError(res, 'updateBranch', error);
  }
}

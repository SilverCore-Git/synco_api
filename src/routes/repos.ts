import { Router } from 'express';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkReposEnabled } from '../middleware/reposModule.js';
import {
  validateCreateConnection,
  validateUpdateConnection,
  validateUpdateRepository,
  validateUpdateBranch,
  validateCreateRepoProject,
  validateUpdateRepoProject,
} from '../middleware/reposValidation.js';
import * as repos from '../controllers/repos.js';

const router = Router();

// Ce routeur est monté sur /api/orgs (après le authMiddleware global de
// index.ts) — router.use(authMiddleware) est redondant mais gardé par
// cohérence défensive avec tasks.ts.
router.use(authMiddleware);
router.use('/:orgId', checkReposEnabled);

// ============================================
// Connexions — /:orgId/spaces/:spaceId/repos/connections
// ============================================

router.get('/:orgId/spaces/:spaceId/repos/connections', repos.listConnections);
router.post('/:orgId/spaces/:spaceId/repos/connections', validateCreateConnection, repos.createConnection);

router.get('/:orgId/repos/connections/:connectionId/public-key', repos.getConnectionPublicKey);
router.post('/:orgId/repos/connections/:connectionId/sync', repos.triggerManualSync);
router.patch('/:orgId/repos/connections/:connectionId', validateUpdateConnection, repos.updateConnection);
router.delete('/:orgId/repos/connections/:connectionId', repos.deleteConnection);

// ============================================
// Repositories — /:orgId/spaces/:spaceId/repos
// ============================================

router.get('/:orgId/spaces/:spaceId/repos', repos.listRepos);
router.get('/:orgId/repos/:repositoryId', repos.getRepo);
router.patch('/:orgId/repos/:repositoryId', validateUpdateRepository, repos.updateRepo);

// ============================================
// Projets — /:orgId/spaces/:spaceId/repos/projects
// ============================================

router.get('/:orgId/spaces/:spaceId/repos/projects', repos.listProjects);
router.post('/:orgId/spaces/:spaceId/repos/projects', validateCreateRepoProject, repos.createProject);
router.patch('/:orgId/repos/projects/:projectId', validateUpdateRepoProject, repos.updateProject);
router.delete('/:orgId/repos/projects/:projectId', repos.deleteProject);

// ============================================
// Branches — /:orgId/repos/:repositoryId/branches
// ============================================

router.get('/:orgId/repos/:repositoryId/branches', repos.listBranches);
router.patch('/:orgId/repos/branches/:branchId', validateUpdateBranch, repos.updateBranch);

export default router;

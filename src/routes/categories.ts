import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import type { Category } from '@/types/types.js';
import parsePrismaCategory from '@/utils/parsePrismaCategory.js';
import getPermission from '@/utils/getPermission.js';
import { recordPlanOutputFromRequest } from '@/services/aiRuntime/actionPlanHeader.js';
import { isSpaceMember } from '@/utils/access.js';
import { listOrgCategories, listSpaceCategories, updateCategory, deleteCategory } from '@/services/categoriesService.js';

const router = Router();

// GET /api/categories/org/:orgId - Get categories in organization home
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const result = await listOrgCategories(req.user!.sub, String(req.params.orgId));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const response: Category[] = result.data;

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/categories/space/:spaceId - Get categories in workspace
router.get('/space/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const result = await listSpaceCategories(req.user!.sub, String(req.params.spaceId));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const response: Category[] = result.data;

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/categories/org/:orgId - Create category in organization home
router.post('/org/:orgId', validateRequest(validators.createCategorySchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const orgId = String(req.params.orgId);
      const { name, index } = req.body;
      const userId = req.user!.sub;

      // Check if org exists
      const org = await prisma.organization.findUnique({
        where: { id: orgId },
        include: { members: { select: { userId: true } } }
      });
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const perm = await getPermission(userId, { orgId });
      if (!perm || !perm.permissions['CATEGORY_MANAGE']) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const membersId = org.members.map(m => m.userId);
      if (!membersId.includes(userId)) membersId.push(userId);

      const category = await prisma.category.create({
        data: {
          name,
          index,
          ownerId: userId,
          membersId,
          organizationId: orgId,
        },
      });

      const response: Category = parsePrismaCategory(category);

      // Plan d'action (12 §8.5) : sans effet sur les droits, enregistre la sortie si l'en-tête X-Synco-Plan est présent.
      await recordPlanOutputFromRequest(req, { id: category.id }, orgId);
      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// POST /api/categories/space/:spaceId - Create category in workspace
router.post('/space/:spaceId', validateRequest(validators.createCategorySchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const spaceId = String(req.params.spaceId);
      const { name, index } = req.body;
      const userId = req.user!.sub;

      // Check if space exists
      const space = await prisma.workSpace.findUnique({ where: { id: spaceId } });
      if (!space) {
        res.status(404).json({ error: 'WorkSpace not found' });
        return;
      }

      const perm = await getPermission(userId, { spaceId });
      // Membre de l'espace, pas seulement de l'org (audit QA12).
      if (!perm || !perm.permissions['CATEGORY_MANAGE'] || !(await isSpaceMember(userId, spaceId, perm))) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const category = await prisma.category.create({
        data: {
          name,
          index,
          workspaceId: spaceId,
          ownerId: userId,
          membersId: [userId],
        },
      });

      const response: Category = parsePrismaCategory(category);

      await recordPlanOutputFromRequest(req, { id: category.id, spaceId });
      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// PATCH /api/categories/:catId - Update category
router.patch('/:catId', validateRequest(validators.updateCategorySchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const { name, index } = req.body;
      const result = await updateCategory(req.user!.sub, String(req.params.catId), { name, index });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      const response: Category = result.data;

      res.json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// DELETE /api/categories/:catId - Delete category
router.delete('/:catId', async (req: Request, res: Response): Promise<void> => {

  try {

    const result = await deleteCategory(req.user!.sub, String(req.params.catId));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


export default router;

import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import { Category } from '../types';

const router = Router();
const prisma = new PrismaClient();

// GET /api/categories/org/:orgId - Get categories in organization home
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { orgId } = req.params;

    const categories = await prisma.category.findMany({
      where: { organizationId: orgId },
      orderBy: { index: 'asc' },
    });

    const response: Category[] = categories.map(cat => ({
      id: cat.id,
      index: cat.index,
      name: cat.name,
    }));

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/categories/space/:spaceId - Get categories in workspace
router.get('/space/:spaceId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { spaceId } = req.params;

    const categories = await prisma.category.findMany({
      where: { workspaceId: spaceId },
      orderBy: { index: 'asc' },
    });

    const response: Category[] = categories.map(cat => ({
      id: cat.id,
      index: cat.index,
      name: cat.name,
    }));

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/categories/org/:orgId - Create category in organization home
router.post(
  '/org/:orgId',
  validateRequest(validators.createCategorySchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId } = req.params;
      const { name, index } = req.body;

      // Check if org exists
      const org = await prisma.organization.findUnique({ where: { id: orgId } });
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const category = await prisma.category.create({
        data: {
          name,
          index,
          organizationId: orgId,
        },
      });

      const response: Category = {
        id: category.id,
        index: category.index,
        name: category.name,
      };

      res.status(201).json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// POST /api/categories/space/:spaceId - Create category in workspace
router.post(
  '/space/:spaceId',
  validateRequest(validators.createCategorySchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { spaceId } = req.params;
      const { name, index } = req.body;

      // Check if space exists
      const space = await prisma.workSpace.findUnique({ where: { id: spaceId } });
      if (!space) {
        res.status(404).json({ error: 'WorkSpace not found' });
        return;
      }

      const category = await prisma.category.create({
        data: {
          name,
          index,
          workspaceId: spaceId,
        },
      });

      const response: Category = {
        id: category.id,
        index: category.index,
        name: category.name,
      };

      res.status(201).json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// PATCH /api/categories/:catId - Update category
router.patch(
  '/:catId',
  validateRequest(validators.updateCategorySchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { catId } = req.params;
      const { name, index } = req.body;

      const category = await prisma.category.update({
        where: { id: catId },
        data: {
          ...(name && { name }),
          ...(index !== undefined && { index }),
        },
      });

      const response: Category = {
        id: category.id,
        index: category.index,
        name: category.name,
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// DELETE /api/categories/:catId - Delete category
router.delete('/:catId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { catId } = req.params;

    await prisma.category.delete({
      where: { id: catId },
    });

    res.status(204).send();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

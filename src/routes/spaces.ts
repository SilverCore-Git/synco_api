import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import { WorkSpace } from '../types';

const router = Router();
const prisma = new PrismaClient();

// GET /api/spaces/:spaceId - Get workspace with categories and threads
router.get('/:spaceId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { spaceId } = req.params;

    const workspace = await prisma.workSpace.findUnique({
      where: { id: spaceId },
      include: {
        categories: {
          orderBy: { index: 'asc' },
        },
        threads: {
          orderBy: { index: 'asc' },
        },
      },
    });

    if (!workspace) {
      res.status(404).json({ error: 'WorkSpace not found' });
      return;
    }

    const response: WorkSpace = {
      id: workspace.id,
      org_id: workspace.orgId,
      name: workspace.name,
      logo: workspace.logo || '',
      categories: workspace.categories.map(cat => ({
        id: cat.id,
        index: cat.index,
        name: cat.name,
      })),
      threads: workspace.threads.map(thread => ({
        id: thread.id,
        categoryId: thread.categoryId,
        index: thread.index,
        name: thread.name,
        type: thread.type as 'text' | 'vocal',
      })),
    };

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/orgs/:orgId/spaces - Get all workspaces for organization
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { orgId } = req.params;

    const workspaces = await prisma.workSpace.findMany({
      where: { orgId },
      include: {
        categories: {
          orderBy: { index: 'asc' },
        },
        threads: {
          orderBy: { index: 'asc' },
        },
      },
    });

    const response: WorkSpace[] = workspaces.map(workspace => ({
      id: workspace.id,
      org_id: workspace.orgId,
      name: workspace.name,
      logo: workspace.logo || '',
      categories: workspace.categories.map(cat => ({
        id: cat.id,
        index: cat.index,
        name: cat.name,
      })),
      threads: workspace.threads.map(thread => ({
        id: thread.id,
        categoryId: thread.categoryId,
        index: thread.index,
        name: thread.name,
        type: thread.type as 'text' | 'vocal',
      })),
    }));

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/orgs/:orgId/spaces - Create workspace
router.post(
  '/org/:orgId',
  validateRequest(validators.createWorkSpaceSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId } = req.params;
      const { name, logo } = req.body;

      // Check if org exists
      const org = await prisma.organization.findUnique({ where: { id: orgId } });
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const workspace = await prisma.workSpace.create({
        data: {
          orgId,
          name,
          logo: logo || null,
        },
        include: {
          categories: {
            orderBy: { index: 'asc' },
          },
          threads: {
            orderBy: { index: 'asc' },
          },
        },
      });

      const response: WorkSpace = {
        id: workspace.id,
        org_id: workspace.orgId,
        name: workspace.name,
        logo: workspace.logo || '',
        categories: workspace.categories.map(cat => ({
          id: cat.id,
          index: cat.index,
          name: cat.name,
        })),
        threads: workspace.threads.map(thread => ({
          id: thread.id,
          categoryId: thread.categoryId,
          index: thread.index,
          name: thread.name,
          type: thread.type as 'text' | 'vocal',
        })),
      };

      res.status(201).json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// PATCH /api/spaces/:spaceId - Update workspace
router.patch(
  '/:spaceId',
  validateRequest(validators.updateWorkSpaceSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { spaceId } = req.params;
      const { name, logo } = req.body;

      const workspace = await prisma.workSpace.update({
        where: { id: spaceId },
        data: {
          ...(name && { name }),
          ...(logo && { logo }),
        },
        include: {
          categories: {
            orderBy: { index: 'asc' },
          },
          threads: {
            orderBy: { index: 'asc' },
          },
        },
      });

      const response: WorkSpace = {
        id: workspace.id,
        org_id: workspace.orgId,
        name: workspace.name,
        logo: workspace.logo || '',
        categories: workspace.categories.map(cat => ({
          id: cat.id,
          index: cat.index,
          name: cat.name,
        })),
        threads: workspace.threads.map(thread => ({
          id: thread.id,
          categoryId: thread.categoryId,
          index: thread.index,
          name: thread.name,
          type: thread.type as 'text' | 'vocal',
        })),
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// DELETE /api/spaces/:spaceId - Delete workspace
router.delete('/:spaceId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { spaceId } = req.params;

    await prisma.workSpace.delete({
      where: { id: spaceId },
    });

    res.status(204).send();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

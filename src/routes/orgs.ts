import { Router, Request, Response } from 'express';
import { PrismaClient } from '@prisma/client';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import { Org } from '../types';

const router = Router();
const prisma = new PrismaClient();

// GET /api/orgs/:orgId - Get organization with home structure
router.get('/:orgId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { orgId } = req.params;

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      include: {
        homeCategories: {
          orderBy: { index: 'asc' },
        },
        homeThreads: {
          orderBy: { index: 'asc' },
        },
      },
    });

    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const response: Org = {
      id: org.id,
      name: org.name,
      logo: org.logo || '',
      stats: {
        memberCount: org.memberCount,
        onlineCount: org.onlineCount,
      },
      config: {
        maxNotesPerSpace: org.maxNotesPerSpace,
        maxFileStoragePerSpace: org.maxFileStoragePerSpace,
        maxUsersPerSpace: org.maxUsersPerSpace,
        maxTotalUsers: org.maxTotalUsers,
      },
      home: {
        categories: org.homeCategories.map(cat => ({
          id: cat.id,
          index: cat.index,
          name: cat.name,
        })),
        threads: org.homeThreads.map(thread => ({
          id: thread.id,
          categoryId: thread.categoryId,
          index: thread.index,
          name: thread.name,
          type: thread.type as 'text' | 'vocal',
        })),
      },
    };

    res.json(response);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/orgs - Create organization
router.post(
  '/',
  validateRequest(validators.createOrgSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { name, logo } = req.body;

      const org = await prisma.organization.create({
        data: {
          name,
          logo: logo || null,
        },
        include: {
          homeCategories: true,
          homeThreads: true,
        },
      });

      const response: Org = {
        id: org.id,
        name: org.name,
        logo: org.logo || '',
        stats: {
          memberCount: org.memberCount,
          onlineCount: org.onlineCount,
        },
        config: {
          maxNotesPerSpace: org.maxNotesPerSpace,
          maxFileStoragePerSpace: org.maxFileStoragePerSpace,
          maxUsersPerSpace: org.maxUsersPerSpace,
          maxTotalUsers: org.maxTotalUsers,
        },
        home: {
          categories: org.homeCategories.map(cat => ({
            id: cat.id,
            index: cat.index,
            name: cat.name,
          })),
          threads: org.homeThreads.map(thread => ({
            id: thread.id,
            categoryId: thread.categoryId,
            index: thread.index,
            name: thread.name,
            type: thread.type as 'text' | 'vocal',
          })),
        },
      };

      res.status(201).json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// PATCH /api/orgs/:orgId - Update organization
router.patch(
  '/:orgId',
  validateRequest(validators.updateOrgSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId } = req.params;
      const { name, logo } = req.body;

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(name && { name }),
          ...(logo && { logo }),
        },
        include: {
          homeCategories: {
            orderBy: { index: 'asc' },
          },
          homeThreads: {
            orderBy: { index: 'asc' },
          },
        },
      });

      const response: Org = {
        id: org.id,
        name: org.name,
        logo: org.logo || '',
        stats: {
          memberCount: org.memberCount,
          onlineCount: org.onlineCount,
        },
        config: {
          maxNotesPerSpace: org.maxNotesPerSpace,
          maxFileStoragePerSpace: org.maxFileStoragePerSpace,
          maxUsersPerSpace: org.maxUsersPerSpace,
          maxTotalUsers: org.maxTotalUsers,
        },
        home: {
          categories: org.homeCategories.map(cat => ({
            id: cat.id,
            index: cat.index,
            name: cat.name,
          })),
          threads: org.homeThreads.map(thread => ({
            id: thread.id,
            categoryId: thread.categoryId,
            index: thread.index,
            name: thread.name,
            type: thread.type as 'text' | 'vocal',
          })),
        },
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// PATCH /api/orgs/:orgId/stats - Update organization stats
router.patch(
  '/:orgId/stats',
  validateRequest(validators.updateOrgStatsSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId } = req.params;
      const { memberCount, onlineCount } = req.body;

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(memberCount !== undefined && { memberCount }),
          ...(onlineCount !== undefined && { onlineCount }),
        },
        include: {
          homeCategories: {
            orderBy: { index: 'asc' },
          },
          homeThreads: {
            orderBy: { index: 'asc' },
          },
        },
      });

      const response: Org = {
        id: org.id,
        name: org.name,
        logo: org.logo || '',
        stats: {
          memberCount: org.memberCount,
          onlineCount: org.onlineCount,
        },
        config: {
          maxNotesPerSpace: org.maxNotesPerSpace,
          maxFileStoragePerSpace: org.maxFileStoragePerSpace,
          maxUsersPerSpace: org.maxUsersPerSpace,
          maxTotalUsers: org.maxTotalUsers,
        },
        home: {
          categories: org.homeCategories.map(cat => ({
            id: cat.id,
            index: cat.index,
            name: cat.name,
          })),
          threads: org.homeThreads.map(thread => ({
            id: thread.id,
            categoryId: thread.categoryId,
            index: thread.index,
            name: thread.name,
            type: thread.type as 'text' | 'vocal',
          })),
        },
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// PATCH /api/orgs/:orgId/config - Update organization config
router.patch(
  '/:orgId/config',
  validateRequest(validators.updateOrgConfigSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const { orgId } = req.params;
      const {
        maxNotesPerSpace,
        maxFileStoragePerSpace,
        maxUsersPerSpace,
        maxTotalUsers,
      } = req.body;

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(maxNotesPerSpace !== undefined && { maxNotesPerSpace }),
          ...(maxFileStoragePerSpace !== undefined && {
            maxFileStoragePerSpace,
          }),
          ...(maxUsersPerSpace !== undefined && { maxUsersPerSpace }),
          ...(maxTotalUsers !== undefined && { maxTotalUsers }),
        },
        include: {
          homeCategories: {
            orderBy: { index: 'asc' },
          },
          homeThreads: {
            orderBy: { index: 'asc' },
          },
        },
      });

      const response: Org = {
        id: org.id,
        name: org.name,
        logo: org.logo || '',
        stats: {
          memberCount: org.memberCount,
          onlineCount: org.onlineCount,
        },
        config: {
          maxNotesPerSpace: org.maxNotesPerSpace,
          maxFileStoragePerSpace: org.maxFileStoragePerSpace,
          maxUsersPerSpace: org.maxUsersPerSpace,
          maxTotalUsers: org.maxTotalUsers,
        },
        home: {
          categories: org.homeCategories.map(cat => ({
            id: cat.id,
            index: cat.index,
            name: cat.name,
          })),
          threads: org.homeThreads.map(thread => ({
            id: thread.id,
            categoryId: thread.categoryId,
            index: thread.index,
            name: thread.name,
            type: thread.type as 'text' | 'vocal',
          })),
        },
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// DELETE /api/orgs/:orgId - Delete organization
router.delete('/:orgId', async (req: Request, res: Response): Promise<void> => {
  try {
    const { orgId } = req.params;

    await prisma.organization.delete({
      where: { id: orgId },
    });

    res.status(204).send();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

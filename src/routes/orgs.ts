import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import type { Category, Org, Thread, ThreadType, WorkSpace } from '@/types/types';

const router = Router();

function parseOrgRes(org: any): Org
{
  return {
    id: org.id,
    name: org.name,
    logo: org.logo || '',
    ownerId: org.ownerId,
    stats: {
      memberCount: org.members.length,
      onlineCount: org.onlineCount,
    },
    config: {
      maxNotesPerSpace: org.maxNotesPerSpace,
      maxFileStoragePerSpace: Number(org.maxFileStoragePerSpace),
      maxUsersPerSpace: org.maxUsersPerSpace,
      maxTotalUsers: org.maxTotalUsers,
    },
    home: {
      categories: org.homeCategories.map((cat: Category) => ({
        id: cat.id,
        index: cat.index,
        name: cat.name,
        threads: org.homeThreads
          .filter((t: Thread) => t.categoryId === cat.id)
          .map((t: Thread) => ({
            id: t.id,
            categoryId: t.categoryId,
            index: t.index,
            name: t.name,
            type: t.type as ThreadType,
          }))
      })),
      threads: org.homeThreads.map((t: Thread) => ({
        id: t.id,
        categoryId: t.categoryId,
        index: t.index,
        name: t.name,
        type: t.type as ThreadType,
      })),
    },
    members: org.members.map((m: any) => ({
      id: m.id,
      orgId: m.organizationId,
      userId: m.userId,
      role: m.role,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      user: {
        id: m.user.id,
        clerkId: m.user.clerkId,
        email: m.user.email,
        name: m.user.name || undefined,
        publicKey: m.user.publicKey || undefined,
        createdAt: m.user.createdAt,
        updatedAt: m.user.updatedAt
      }
    })),
    spaces: org.workspaces.map((space: WorkSpace) => ({
      id: space.id,
      orgId: space.orgId,
      name: space.name,
      logo: space.logo || '',
      categories: space.categories.map(c => ({
        id: c.id,
        index: c.index,
        name: c.name
      })),
      threads: space.threads.map(t => ({
        id: t.id,
        categoryId: t.categoryId,
        index: t.index,
        name: t.name,
        type: t.type as ThreadType
      }))
    })),
    createdAt: org.createdAt,
  };
}

// GET /api/orgs/:orgId - Get organization
router.get('/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { orgId } = req.params;

    const org = await prisma.organization.findUnique({
      where: { id: orgId },
      include: {
        homeCategories: {
          orderBy: { index: 'asc' }
        },
        homeThreads: {
          orderBy: { index: 'asc' }
        },
        members: {
          include: {
            user: true
          }
        },
        workspaces: {
          include: {
            categories: { orderBy: { index: 'asc' } },
            threads: { orderBy: { index: 'asc' } }
          }
        }
      }
    });

    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    res.json(parseOrgRes(org));

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// POST /api/orgs - Create organization
router.post('/', validateRequest(validators.createOrgSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const { name, logo } = req.body;

      const org = await prisma.organization.create({
        data: {
          name,
          logo: logo || '',
        },
        include: {
          homeCategories: true,
          homeThreads: true,
        },
      });

      res.status(201).json(parseOrgRes(org));

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// PATCH /api/orgs/:orgId - Update organization
router.patch('/:orgId', validateRequest(validators.updateOrgSchema), async (req: Request, res: Response): Promise<void> => {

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

      res.json(parseOrgRes(org));

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// PATCH /api/orgs/:orgId/stats - Update organization stats
router.patch('/:orgId/stats', validateRequest(validators.updateOrgStatsSchema), async (req: Request, res: Response): Promise<void> => {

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

      res.json(parseOrgRes(org));

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// PATCH /api/orgs/:orgId/config - Update organization config
router.patch('/:orgId/config', validateRequest(validators.updateOrgConfigSchema), async (req: Request, res: Response): Promise<void> => {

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

      res.json(parseOrgRes(org));

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// DELETE /api/orgs/:orgId - Delete organization
router.delete('/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const { orgId } = req.params;
    const userId = req.userId;

    const orgOwner = prisma.organization.findUnique({
      where: { id: orgId },
      select: { ownerId: true },
    });

    if (!orgOwner && (await orgOwner).ownerId !== userId) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    await prisma.organization.delete({
      where: { id: orgId },
    });

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

export default router;

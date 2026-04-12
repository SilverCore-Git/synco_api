import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import parsePrismaOrg from '@/utils/parsePrismaOrg';
import { getAuth, clerkClient } from '@clerk/express';
import getPermission from '@/utils/getPermission';


const router = Router();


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
            categories: { 
              orderBy: { index: 'asc' },
              include: { 
                threads: { orderBy: { index: 'asc' } } 
              }
            },
            threads: { orderBy: { index: 'asc' } }
          }
        }
      }
    });

    if (!org) {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const clerkUsers = await clerkClient.users.getUserList({
      userId: org.members.map((member: any) => member.user.clerkId)
    });

    org.members = org.members.map((member: any) => {

      const user = clerkUsers.data.find((u: any) => u.id === member.user.clerkId);

      return {
        ...member,
        user: {
          ...member.user,
          avatarUrl: user?.imageUrl,
          name: user?.username || user?.fullName || 'Membre inconnu'
        }
      };

    });

    res.json(parsePrismaOrg(org));

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// POST /api/orgs - Create organization
router.post('/', validateRequest(validators.createOrgSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const userId = getAuth(req).userId;
      const { name, logo } = req.body;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      };

      const user = await prisma.user.findUnique({ where: { clerkId: userId } });
      if (!user) {
        res.status(404).json({ error: 'User not found in database' });
        return;
      }

      const org = await prisma.organization.create({
        data: {
          name,
          logo: logo || '',
          ownerId: user.id,
          members: {
            create: {
              userId: user.id,
              role: 'admin'
            }
          },
          homeCategories: {
            create: {
              name: 'Général',
              index: 1,
              threads: {
                create: {
                  name: 'annonces',
                  index: 1,
                  type: 'text',
                  organizationId: undefined
                }
              }
            }
          }
        },
        include: {
          homeCategories: true,
          homeThreads: true,
          members: {
            include: { user: true }
          }
        },
      });

      res.status(201).json(parsePrismaOrg(org));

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

      const orgId = String(req.params.orgId);
      const { name, logo } = req.body;
      const clerkId = await getAuth(req).userId;
      const userId = (await prisma.user.findUnique({
        where: { clerkId }, 
        select: { 
          orgMembers: {
            where: { organizationId: orgId },
            select: { userId: true }
          }
        } 
      })).orgMembers[0].userId;

      const perm = await getPermission(userId, { orgId });

      if (!perm)
      {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

      if (perm.role !== 'OWNER' && perm.role !== 'ADMIN')
      {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(name && { name }),
          ...(logo && { logo }),
        },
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
              categories: { 
                orderBy: { index: 'asc' },
                include: { 
                  threads: { orderBy: { index: 'asc' } } 
                }
              },
              threads: { orderBy: { index: 'asc' } }
            }
          }
        }
      });

      res.json(parsePrismaOrg(org));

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

      res.json(parsePrismaOrg(org));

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

      res.json(parsePrismaOrg(org));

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

    const orgId = String(req.params.orgId);
    const clerkId = await getAuth(req).userId;
    const user = await prisma.user.findUnique({
      where: { clerkId }, 
      select: { id: true } 
    });

    const perm = await getPermission(user.id, { orgId });

    if (!perm || perm.role !== 'OWNER')
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    await prisma.organization.delete({
      where: { id: orgId, ownerId: userId },
    });

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

export default router;

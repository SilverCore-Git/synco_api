import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import parsePrismaOrg from '@/utils/parsePrismaOrg.js';
import getPermission from '@/utils/getPermission.js';
import { getAdminClient } from '@/lib/keycloak.js';
import { createSystemRoles, assignSystemRole } from '@/services/roleService.js';


const router = Router();


// GET /api/orgs/:orgId - Get organization
router.get('/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const orgId = String(req.params.orgId);

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const kcAdminClient = await getAdminClient();

    const org = await prisma.organization.findUnique({

      where: { id: orgId },

      include: {

        homeCategories: { 
          orderBy: { index: 'asc' }, 
        },

        homeThreads: { 
          where: { OR: [ { isPrivate: false }, { membersId: { has: userId } } ] },
          orderBy: { index: 'asc' }, 
        },

        members: { 
          include: { 
            user: true,
            memberRoles: {
              include: { role: true }
            }
          } 
        },

        workspaces: {

          where: { membersId: { has: userId } },
          include: {

            categories: { 
              orderBy: { index: 'asc' },
              include: { 
                threads: { 
                  where: { OR: [ { isPrivate: false }, { membersId: { has: userId } } ] },
                  orderBy: { index: 'asc' }
                }
              },
            },

            threads: { 
              where: { OR: [ { isPrivate: false }, { membersId: { has: userId } } ] },
              orderBy: { index: 'asc' }
            }

          }

        }

      }

    });

    if (!org) 
    {
      res.status(404).json({ error: 'Organization not found' });
      return;
    }

    const keycloakUsers = await kcAdminClient.users.find();

    const totalStorageAgg = await prisma.storedFile.aggregate({
      where: { orgId: orgId },
      _sum: { size: true }
    });
    const totalStorageUsed = totalStorageAgg._sum.size || 0;

    const workspaceStorageAgg = await prisma.storedFile.groupBy({
      by: ['workspaceId'],
      where: { orgId: orgId, workspaceId: { not: null } },
      _sum: { size: true }
    });

    const mappedMembers = org.members.map((member: any) => {
      
      const kcUser = keycloakUsers.find((u: any) => u.id === member.user.id);

      return {
        ...member,
        user: {
          ...member.user,
          publicKey: member.user.publicKey || undefined,
          name: kcUser ? `${kcUser.firstName || ''} ${kcUser.lastName || ''}`.trim() || kcUser.username : 'Membre inconnu'
        }
      };

    });

    const finalOrg = { 
        ...org, 
        members: mappedMembers,
        totalStorageUsed,
        workspaceStorageAgg
    };

    res.json(parsePrismaOrg(finalOrg));

  } 
  catch (error) 
  {
    console.error("Erreur lors de la récupération de l'organisation:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// POST /api/orgs - Create organization
router.post('/', validateRequest(validators.createOrgSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const userId = req.user!.sub;
      const { name, logo } = req.body;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      };

      const user = await prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        res.status(404).json({ error: 'User not found in database' });
        return;
      }

      // Vérifier le quota de création d'organisations
      const ownedOrgsCount = await prisma.organization.count({ where: { ownerId: user.id } });
      if (ownedOrgsCount >= user.maxOrgs) {
        res.status(403).json({ error: "Vous avez atteint votre quota de création d'organisations." });
        return;
      }

      const org = await prisma.organization.create({
        data: {
          name,
          logo: logo || '',
          ownerId: user.id,
          maxUsers: user.orgMaxUsers,
          maxStorage: user.orgMaxStorage,
          features: ['todo', 'files', 'ai'],
          members: {
            create: {
              userId: user.id,
              role: 'OWNER'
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
                  ownerId: user.id,
                  membersId: [user.id],
                }
              },
              ownerId: user.id,
              membersId: [user.id],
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

      // Créer les rôles système et assigner le rôle OWNER au créateur
      await createSystemRoles(org.id);
      const ownerMember = org.members[0];
      if (ownerMember) {
        await assignSystemRole(org.id, ownerMember.id, 'OWNER');
      }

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
      const { name, logo, activeModules } = req.body;
      const userId = req.user!.sub;

      const perm = await getPermission(userId, { orgId });

      if (!perm)
      {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

      if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_GENERAL']))
      {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

      let aiApiKeyToSave: string | undefined = undefined;
      
      if (activeModules && activeModules.aiConfig) {
        // ORG_AI figurait au registre et dans l'UI des rôles (« Configurer
        // l'assistant Synco IA ») mais n'était évaluée nulle part : la config
        // IA — clé API comprise — était modifiable avec ORG_GENERAL seul.
        // Même classe que P8 (VIEW / SHARE / UPLOAD jamais évaluées).
        if (perm.role !== 'OWNER' && !perm.permissions['ORG_AI']) {
          res.status(403).json({ error: 'Forbidden: permission ORG_AI requise pour configurer Synco IA' });
          return;
        }
        if (activeModules.aiConfig.apiKey !== undefined) {
          if (activeModules.aiConfig.apiKey !== '') {
            aiApiKeyToSave = activeModules.aiConfig.apiKey;
            activeModules.aiConfig.hasApiKey = true;
          }
          delete activeModules.aiConfig.apiKey;
        }
      }

      const currentOrg = await prisma.organization.findUnique({ where: { id: orgId } });
      const features = (currentOrg?.features as string[]) || [];

      if (activeModules) {
        if (!features.includes('todo')) activeModules.todo = false;
        if (!features.includes('files')) activeModules.files = false;
        if (!features.includes('ai')) activeModules.ai = false;
      }

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(name && { name }),
          ...(logo && { logo }),
          ...(activeModules && { activeModules }),
          ...(aiApiKeyToSave !== undefined && { aiApiKey: aiApiKeyToSave }),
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

      const orgId = String(req.params.orgId);
      const userId = req.user!.sub;
      const { memberCount, onlineCount } = req.body;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const perm = await getPermission(userId, { orgId });
      if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_GENERAL'])) {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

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

      const orgId = String(req.params.orgId);
      const userId = req.user!.sub;
      const {
        maxNotesPerSpace,
        maxFileStoragePerSpace,
        maxUsersPerSpace,
        maxTotalUsers,
      } = req.body;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const perm = await getPermission(userId, { orgId });
      if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_STORAGE'])) {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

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

// GET /api/orgs/:orgId/files - Get all files for organization
router.get('/:orgId/files', async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });

    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_STORAGE'])) {
      res.status(403).json({ error: 'Unauthorized: only admins can view all files' });
      return;
    }

    const files = await prisma.storedFile.findMany({
      where: { orgId },
      orderBy: { createdAt: 'desc' }
    });

    res.json(files.map(f => ({
      ...f,
      size: Number(f.size)
    })));

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/orgs/:orgId - Delete organization
router.delete('/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });

    if (!perm || perm.role !== 'OWNER')
    {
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

import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import parsePrismaOrg from '@/utils/parsePrismaOrg.js';
import getPermission from '@/utils/getPermission.js';
import { getAdminClient } from '@/lib/keycloak.js';
import { createSystemRoles, assignSystemRole } from '@/services/roleService.js';
import { orgViewInclude, updateOrganization } from '@/services/orgService.js';
import { deleteOrganizationWithPolicies } from '@/services/aiRuntime/featurePolicyCleanup.js';
import { countPendingNamedInvites } from '@/services/orgMemberLimit.js';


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
      include: orgViewInclude(userId),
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

    // Réservé à qui gère les membres (propriétaire ou ORG_MEMBERS) ; null pour les autres.
    const pendingInviteCount = perm.isOwner || perm.permissions['ORG_MEMBERS']
        ? await countPendingNamedInvites(prisma, orgId)
        : null;

    const finalOrg = { 
        ...org, 
        members: mappedMembers,
        pendingInviteCount,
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

      const { name, logo, activeModules } = req.body;
      const result = await updateOrganization(req.user!.sub, String(req.params.orgId), { name, logo, activeModules });

      if (!result.ok) {
        res.status(result.status).json(result.body);
        return;
      }

      res.json(result.data);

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
      if (!perm || (!perm.isOwner && !perm.permissions['ORG_GENERAL'])) {
        res.status(403).json({ error: 'Unauthorized' });
        return;
      }

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(memberCount !== undefined && { memberCount }),
          ...(onlineCount !== undefined && { onlineCount }),
        },
        include: orgViewInclude(userId),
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
      if (!perm || (!perm.isOwner && !perm.permissions['ORG_STORAGE'])) {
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
        include: orgViewInclude(userId),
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

    if (!perm || (!perm.isOwner && !perm.permissions['ORG_STORAGE'])) {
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

    // Seul le propriétaire réel (Organization.ownerId) supprime l'org : un
    // porteur du rôle OWNER n'est pas un co-propriétaire (audit QA20).
    if (!perm || !perm.isOwner)
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    await deleteOrganizationWithPolicies(orgId);

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

export default router;

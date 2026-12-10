import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import parsePrismaOrg from '@/utils/parsePrismaOrg.js';
import getPermission from '@/utils/getPermission.js';
import { getAdminClient } from '@/lib/keycloak.js';
import { createSystemRoles, assignSystemRole } from '@/services/roleService.js';
import { updateOrganization } from '@/services/orgService.js';
import { emitOrgModulesUpdated } from '@/services/orgModuleEvents.js';
import { onOrgAiStateChanged } from '@/services/aiRuntime/runtimePolicyEnforcement.js';
import { deleteOrganizationWithPolicies } from '@/services/aiRuntime/featurePolicyCleanup.js';
import { countPendingNamedInvites } from '@/services/orgMemberLimit.js';

/** Modules d'organisation (cf. middleware/*Module.ts et synco_app). */
const ORG_MODULES = ['todo', 'files', 'ai', 'agenda'] as const;


const router = Router();

// Vue filtrée d'une organisation pour un membre donné : les salons privés et
// les espaces ne sont inclus que si l'appelant en est membre. GET /:orgId
// l'appliquait déjà ; les routes de mise à jour (PATCH /:orgId, /stats,
// /config) renvoyaient homeThreads/workspaces non filtrés — audit QA18.
const orgViewInclude = (userId: string) => ({
  homeCategories: {
    orderBy: { index: 'asc' as const },
  },
  homeThreads: {
    where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
    orderBy: { index: 'asc' as const },
  },
  members: {
    include: {
      user: true,
      memberRoles: { include: { role: true } },
    },
  },
  workspaces: {
    where: { membersId: { has: userId } },
    include: {
      categories: {
        orderBy: { index: 'asc' as const },
        include: {
          threads: {
            where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
            orderBy: { index: 'asc' as const },
          },
        },
      },
      threads: {
        where: { OR: [{ isPrivate: false }, { membersId: { has: userId } }] },
        orderBy: { index: 'asc' as const },
      },
    },
  },
});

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
          // Offre gratuite : 1 Gio (user.orgMaxStorage) et tous les modules
          // disponibles ET activés dès la création.
          features: [...ORG_MODULES],
          activeModules: Object.fromEntries(ORG_MODULES.map((m) => [m, true])),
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
      const userId = req.user!.sub;
      const { name, logo, activeModules } = req.body;

      const result = await updateOrganization(userId, orgId, { name, logo, activeModules });
      if (!result.ok) {
        res.status(result.status).json(result.body);
        return;
      }

      let aiKeysUpdate: { aiProviderKeys: string | null; clearLegacyKey: boolean } | undefined = undefined;

      if (activeModules && activeModules.aiConfig) {
        // ORG_AI figurait au registre et dans l'UI des rôles (« Configurer
        // l'assistant Synco IA ») mais n'était évaluée nulle part : la config
        // IA — clé API comprise — était modifiable avec ORG_GENERAL seul.
        // Même classe que P8 (VIEW / SHARE / UPLOAD jamais évaluées).
        if (!perm.isOwner && !perm.permissions['ORG_AI']) {
          res.status(403).json({ error: 'Forbidden: permission ORG_AI requise pour configurer Synco IA' });
          return;
        }

        // Plusieurs providers peuvent être activés en même temps, chacun avec sa propre clé :
        // les clés vont dans une colonne chiffrée dédiée, jamais dans activeModules (lisible
        // par tous les membres). Le format historique (un seul provider + apiKey) reste accepté.
        const stored = await prisma.organization.findUnique({
          where: { id: orgId },
          select: { activeModules: true, aiApiKey: true, aiProviderKeys: true },
        });
        let update: ReturnType<typeof applyAiConfigUpdate>;
        try {
          update = applyAiConfigUpdate(activeModules.aiConfig, {
            activeModulesAiConfig: (stored?.activeModules as any)?.aiConfig,
            aiApiKey: stored?.aiApiKey,
            aiProviderKeys: stored?.aiProviderKeys,
          });
        } catch (e) {
          if (e instanceof AiConfigError) { res.status(400).json({ error: e.message }); return; }
          throw e;
        }
        activeModules.aiConfig = update.storedConfig;
        aiKeysUpdate = { aiProviderKeys: update.providerKeysJson, clearLegacyKey: !!stored?.aiApiKey };
      }

      const currentOrg = await prisma.organization.findUnique({ where: { id: orgId } });
      const features = (currentOrg?.features as string[]) || [];

      if (activeModules) {
        if (!features.includes('todo')) activeModules.todo = false;
        if (!features.includes('files')) activeModules.files = false;
        if (!features.includes('ai')) activeModules.ai = false;
        if (!features.includes('agenda')) activeModules.agenda = false;
      }

      const org = await prisma.organization.update({
        where: { id: orgId },
        data: {
          ...(name && { name }),
          ...(logo && { logo }),
          ...(activeModules && { activeModules }),
          ...(aiKeysUpdate && {
            aiProviderKeys: aiKeysUpdate.aiProviderKeys,
            ...(aiKeysUpdate.clearLegacyKey && { aiApiKey: null }),
          }),
        },
        // Même vue filtrée que GET /:orgId : sans elle, homeThreads et
        // workspaces revenaient en entier (salons privés, espaces dont
        // l'appelant n'est pas membre) à tout porteur de ORG_GENERAL/OWNER
        // qui n'y a par ailleurs aucun accès (audit QA18).
        include: orgViewInclude(userId),
      });

      const parsed = parsePrismaOrg(org);

      if (activeModules) emitOrgModulesUpdated(orgId, parsed.features, parsed.activeModules);
      // Mode runtime de Synco AI : délégations révoquées si le module IA, le mode runtime ou la liste
      // des membres autorisés ne les permet plus (L03b, M2).
      if (activeModules) await onOrgAiStateChanged(orgId);

      res.json(parsed);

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

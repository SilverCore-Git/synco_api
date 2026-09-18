import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { getAdminClient } from '@/lib/keycloak.js';

const router = Router();

const SUPER_ADMIN_ID = process.env.SUPER_ADMIN_ID || 'eeb15bd4-9ab7-4e9a-be65-5d55a4a58c05';

const userSelect = { id: true, name: true, email: true, avatarUrl: true } as const;

const getAdminsList = async (): Promise<string[]> => {
    const grants = await prisma.adminGrant.findMany({ select: { userId: true } });
    return grants.map(g => g.userId);
};

router.get('/admins', async (_req: Request, res: Response): Promise<void> => {
    res.json(await getAdminsList());
});

router.post('/admins/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        if (req.user?.sub !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Accès refusé. Seul le super-admin peut ajouter des administrateurs.' });
            return;
        }
        const userId = String(req.params.id);
        await prisma.adminGrant.upsert({
            where: { userId },
            update: {},
            create: { userId, grantedBy: req.user.sub },
        });
        res.json({ success: true, admins: await getAdminsList() });
    } catch (error) {
        console.error('[ADMIN] Erreur lors de l\'ajout d\'un administrateur:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

router.delete('/admins/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        if (req.user?.sub !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Accès refusé. Seul le super-admin peut retirer des administrateurs.' });
            return;
        }
        const userId = String(req.params.id);
        if (userId === SUPER_ADMIN_ID) {
            res.status(400).json({ error: 'Impossible de retirer le super-admin.' });
            return;
        }
        await prisma.adminGrant.deleteMany({ where: { userId } });
        res.json({ success: true, admins: await getAdminsList() });
    } catch (error) {
        console.error('[ADMIN] Erreur lors du retrait d\'un administrateur:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

router.get('/isAdmin', async (_req: Request, res: Response): Promise<void> => {
  res.json({ isAdmin: true });
});

// GET /api/admin/users - Liste tous les utilisateurs avec leurs quotas
router.get('/users', async (_req: Request, res: Response): Promise<void> => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        name: true,
        email: true,
        maxOrgs: true,
        orgMaxUsers: true,
        orgMaxStorage: true
      },
      orderBy: {
        name: 'asc'
      }
    });

    const orgCounts = await prisma.organization.groupBy({
      by: ['ownerId'],
      _count: {
        id: true
      }
    });

    const orgCountsMap = new Map();
    for (const org of orgCounts) {
      orgCountsMap.set(org.ownerId, org._count.id);
    }

    const memberships = await prisma.orgMember.findMany({
      select: {
        userId: true,
        organization: { select: { id: true, name: true, logo: true } }
      }
    });

    const membershipsMap = new Map<string, { id: string; name: string; logo: string | null }[]>();
    for (const m of memberships) {
      const list = membershipsMap.get(m.userId) || [];
      list.push(m.organization);
      membershipsMap.set(m.userId, list);
    }

    const adminsList = await getAdminsList();

    const formattedUsers = users.map(user => ({
      ...user,
      ownedOrgsCount: orgCountsMap.get(user.id) || 0,
      organizations: membershipsMap.get(user.id) || [],
      orgMaxStorage: user.orgMaxStorage.toString(), // Convertir BigInt en String pour JSON
      isAdmin: adminsList.includes(user.id)
    }));

    res.json(formattedUsers);
  } catch (error) {
    console.error('[ADMIN] Erreur lors de la récupération des utilisateurs:', error);
    res.status(500).json({ error: 'Erreur interne du serveur' });
  }
});

// PATCH /api/admin/users/:userId - Mettre à jour les quotas d'un utilisateur
router.patch('/users/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { maxOrgs, orgMaxUsers, orgMaxStorage } = req.body;

    if (maxOrgs !== undefined && isNaN(Number(maxOrgs))) {
      res.status(400).json({ error: 'maxOrgs doit être un nombre valide' });
      return;
    }
    if (orgMaxUsers !== undefined && isNaN(Number(orgMaxUsers))) {
      res.status(400).json({ error: 'orgMaxUsers doit être un nombre valide' });
      return;
    }
    if (orgMaxStorage !== undefined && isNaN(Number(orgMaxStorage))) {
      res.status(400).json({ error: 'orgMaxStorage doit être un nombre valide' });
      return;
    }

    const user = await prisma.user.update({
      where: { id },
      data: {
        ...(maxOrgs !== undefined && { maxOrgs: Number(maxOrgs) }),
        ...(orgMaxUsers !== undefined && { orgMaxUsers: Number(orgMaxUsers) }),
        ...(orgMaxStorage !== undefined && { orgMaxStorage: BigInt(Math.floor(Number(orgMaxStorage))) })
      }
    });

    res.json({
      ...user,
      orgMaxStorage: user.orgMaxStorage.toString()
    });
  } catch (error) {
    console.error(`[ADMIN] Erreur lors de la mise à jour de l'utilisateur ${req.params.id}:`, error);
    res.status(500).json({ error: 'Erreur lors de la mise à jour' });
  }
});

// DELETE /api/admin/users/:id - Delete a user completely (DB + Keycloak)
router.delete('/users/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = String(req.params.id);
        if (userId === SUPER_ADMIN_ID) {
            res.status(400).json({ error: 'Impossible de supprimer le super-admin.' });
            return;
        }

        // Une organisation dont `ownerId` pointe vers ce compte n'a pas de
        // contrainte de clé étrangère (cf. prisma/schema.prisma) : la
        // supprimer sans prévenir laisserait l'organisation orpheline pour
        // ses autres membres (même garde-fou que DELETE /api/users/me).
        const ownedOrgsCount = await prisma.organization.count({ where: { ownerId: userId } });
        if (ownedOrgsCount > 0) {
            res.status(409).json({
                error: 'Cet utilisateur est propriétaire d\'au moins une organisation. Transférez-en la propriété avant de le supprimer.'
            });
            return;
        }

        // Delete from Keycloak first: it's what actually guarantees the
        // account becomes unusable, even if the local cleanup below fails.
        try {
            const kcAdminClient = await getAdminClient();
            await kcAdminClient.users.del({ id: userId });
        } catch (kcError: any) {
            console.error('[ADMIN] Erreur suppression Keycloak (peut-être déjà supprimé):', kcError.message);
        }

        // Delete from DB
        await prisma.user.delete({ where: { id: userId } });

        // Remove any admin grant they held
        await prisma.adminGrant.deleteMany({ where: { userId } });

        res.json({ success: true });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors de la suppression de l'utilisateur ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors de la suppression' });
    }
});

// GET /api/admin/organizations - Liste toutes les organisations avec leurs quotas
router.get('/organizations', async (_req: Request, res: Response): Promise<void> => {
  try {
    const orgs = await prisma.organization.findMany({
      select: {
        id: true,
        name: true,
        logo: true,
        ownerId: true,
        maxUsers: true,
        maxStorage: true,
        features: true,
        memberCount: true,
      },
      orderBy: {
        name: 'asc'
      }
    });

    const storageAgg = await prisma.storedFile.groupBy({
      by: ['orgId'],
      _sum: { size: true }
    });

    const storageMap = new Map();
    for (const st of storageAgg) {
      storageMap.set(st.orgId, st._sum.size || 0);
    }

    const ownerIds = [...new Set(orgs.map(org => org.ownerId))];
    const owners = await prisma.user.findMany({
      where: { id: { in: ownerIds } },
      select: userSelect
    });
    const ownersMap = new Map(owners.map(o => [o.id, o]));

    const formattedOrgs = orgs.map(org => ({
      id: org.id,
      name: org.name,
      logo: org.logo,
      owner: ownersMap.get(org.ownerId) || { id: org.ownerId, name: 'Utilisateur inconnu', email: '', avatarUrl: null },
      maxUsers: org.maxUsers,
      currentUsers: org.memberCount,
      maxStorage: org.maxStorage.toString(),
      usedStorage: (storageMap.get(org.id) || 0).toString(),
      features: org.features || []
    }));

    res.json(formattedOrgs);
  } catch (error) {
    console.error('[ADMIN] Erreur lors de la récupération des organisations:', error);
    res.status(500).json({ error: 'Erreur interne du serveur' });
  }
});

// GET /api/admin/system-storage - Renvoie les statistiques de stockage alloué à Synco
router.get('/system-storage', async (_req: Request, res: Response): Promise<void> => {
    try {
        // Le quota total alloué à l'instance Synco (par défaut 4 To = 4096 Go)
        const maxStorageGB = Number(process.env.SYNCO_MAX_STORAGE_GB) || 4096;
        const totalDiskSpace = maxStorageGB * 1024 * 1024 * 1024;
        
        // Calculer l'espace réellement utilisé par tous les fichiers
        const storageAgg = await prisma.storedFile.aggregate({
            _sum: { size: true }
        });
        const usedStorage = Number(storageAgg._sum.size || 0);
        const freeDiskSpace = Math.max(0, totalDiskSpace - usedStorage);

        res.json({
            totalDiskSpace: totalDiskSpace.toString(),
            freeDiskSpace: freeDiskSpace.toString(),
            usedStorage: usedStorage.toString()
        });
    } catch (error) {
        console.error('[ADMIN] Erreur lors de la récupération du stockage système:', error);
        res.status(500).json({ error: 'Erreur interne du serveur' });
    }
});

// PATCH /api/admin/organizations/:id - Mettre à jour les quotas d'une organisation
router.patch('/organizations/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { maxUsers, maxStorage, features } = req.body;

    if (maxUsers !== undefined && isNaN(Number(maxUsers))) {
      res.status(400).json({ error: 'maxUsers doit être un nombre valide' });
      return;
    }
    if (maxStorage !== undefined && isNaN(Number(maxStorage))) {
      res.status(400).json({ error: 'maxStorage doit être un nombre valide' });
      return;
    }
    if (features !== undefined && !Array.isArray(features)) {
      res.status(400).json({ error: 'features doit être un tableau' });
      return;
    }

    const currentOrg = await prisma.organization.findUnique({ where: { id } });
    if (!currentOrg) {
      res.status(404).json({ error: 'Organisation introuvable' });
      return;
    }

    let activeModules: any = {};
    if (typeof currentOrg.activeModules === 'string') {
        try {
            activeModules = JSON.parse(currentOrg.activeModules);
        } catch(e) {}
    } else if (currentOrg.activeModules) {
        activeModules = currentOrg.activeModules;
    }

    if (features !== undefined) {
        if (!features.includes('todo')) activeModules.todo = false;
        if (!features.includes('files')) activeModules.files = false;
        if (!features.includes('ai')) activeModules.ai = false;
        if (!features.includes('agenda')) activeModules.agenda = false;
    }

    const org = await prisma.organization.update({
      where: { id },
      data: {
        ...(maxUsers !== undefined && { maxUsers: Number(maxUsers) }),
        ...(maxStorage !== undefined && { maxStorage: BigInt(Math.floor(Number(maxStorage))) }),
        ...(features !== undefined && { features, activeModules })
      }
    });

    res.json({
      ...org,
      maxStorage: org.maxStorage.toString()
    });
  } catch (error) {
    console.error(`[ADMIN] Erreur lors de la mise à jour de l'organisation ${req.params.id}:`, error);
    res.status(500).json({ error: 'Erreur lors de la mise à jour' });
  }
});

// DELETE /api/admin/organizations/:id - Delete an organization completely
router.delete('/organizations/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const id = String(req.params.id);
        // Prisma cascade delete will remove associated spaces, members, files, etc.
        await prisma.organization.delete({ where: { id } });
        res.json({ success: true });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors de la suppression de l'organisation ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors de la suppression' });
    }
});

export default router;

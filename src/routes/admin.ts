import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';

const router = Router();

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

    const formattedUsers = users.map(user => ({
      ...user,
      ownedOrgsCount: orgCountsMap.get(user.id) || 0,
      orgMaxStorage: user.orgMaxStorage.toString() // Convertir BigInt en String pour JSON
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

// GET /api/admin/organizations - Liste toutes les organisations avec leurs quotas
router.get('/organizations', async (_req: Request, res: Response): Promise<void> => {
  try {
    const orgs = await prisma.organization.findMany({
      select: {
        id: true,
        name: true,
        logo: true,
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

    const formattedOrgs = orgs.map(org => ({
      id: org.id,
      name: org.name,
      logo: org.logo,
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

export default router;

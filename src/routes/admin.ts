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

export default router;

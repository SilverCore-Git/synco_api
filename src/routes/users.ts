import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma';
import * as validators from '../validators/index';
import { validateRequest } from '../middleware/validation';
import { User } from '@/types/types';
import { clerkClient, getAuth } from '@clerk/express';

const router = Router();

// GET /api/users/me/organizations - Get all organizations for the current user
router.get('/me/organizations', async (req: Request, res: Response): Promise<void> => {
  try {
    const clerkId = getAuth(req).userId;

    if (!clerkId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // On cherche l'utilisateur et on inclut ses memberships + les détails de chaque org
    const userWithOrgs = await prisma.user.findUnique({
      where: { clerkId },
      include: {
        orgMembers: {
          include: {
            organization: true // On récupère les détails de l'organisation liée
          }
        }
      }
    });

    if (!userWithOrgs) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // On transforme le résultat pour ne renvoyer qu'une liste d'organisations propre
    const organizations = userWithOrgs.orgMembers.map((membership: any) => ({
      id: membership.organization.id,
      name: membership.organization.name,
      logo: membership.organization.logo,
      role: membership.role, // On inclut son rôle (admin/member) dans cette org
      memberCount: membership.organization.memberCount,
    }));

    res.json(organizations);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/users/me - Get or Create current user profile
router.get('/me', async (req: Request, res: Response): Promise<void> => {

  try {

    const clerkId = getAuth(req).userId;

    if (!clerkId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const clerkUser = await clerkClient.users.getUser(clerkId);
    const fullName = clerkUser.firstName + ' ' + clerkUser.lastName;
    const username = clerkUser.username;
    const name = username || fullName;
    const email = clerkUser.emailAddresses[0].emailAddress;
    const existingUser = await prisma.user.findUnique({ where: { clerkId } });
    const newStatus = existingUser?.data?.status || 'offline';

    // UPSERT : Trouve ou Crée
    const user = await prisma.user.upsert({
      where: { clerkId },
      update: {
        email: email,
        name: name,
        data: { 
            ...(existingUser?.data as any),
            status: newStatus 
        }
      },
      create: {
        clerkId,
        email: email,
        name: name,
        data: {
          status: 'offline'
        }
      },
    });

    const response: User = {
      id: user.id,
      clerkId: user.clerkId,
      email: user.email,
      name: user.name || name || undefined,
      avatarUrl: user.avatarUrl || clerkUser._raw.profile_image_url || undefined,
      data: { ...user.data, username },
      publicKey: user.publicKey || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    };

    res.json(response);

  } 
  catch (error) {
    console.error("Erreur dans /me:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
  
});

// GET /api/users/:userId - Get user profile with steams user id
router.get('/:userId', async (req: Request, res: Response): Promise<void> => {
 
  try {

    const { userId } = req.params;

    const clerkId = await prisma.user.findUnique({
      where: { id: userId },
      select: { clerkId: true },
    }).then((user: User) => user?.clerkId);

    const user = await clerkClient.users.getUser(clerkId);

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const response = {
      id: user.id,
      email: user.emailAddresses[0].emailAddress,
      name: user?.username || user?.fullName,
      avatarUrl: user._raw.profile_image_url,
    };

    res.json(response);

  } 
  catch (error) 
  {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/users/me/publicKey - Update current user's public key
router.patch(
  '/me/publicKey',
  validateRequest(validators.updateUserPublicKeySchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const clerkId = getAuth(req).userId;
      const { publicKey } = req.body;

      if (!clerkId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      // Find or create user
      let user = await prisma.user.findUnique({ where: { clerkId } });

      if (!user) {
        // Create new user if doesn't exist
        // Note: In production, this might be done via a webhook from Clerk
        res.status(404).json({ error: 'User not found' });
        return;
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: { publicKey },
      });

      const response: User = {
        id: user.id,
        clerkId: user.clerkId,
        email: user.email,
        name: user.name || undefined,
        publicKey: user.publicKey || undefined,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

export default router;

import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import { User } from '@/types/types.js';
import getUserProfile from '@/utils/getUserProfile.js';
import { getAdminClient, updateUserSettings } from '@/lib/keycloak.js';
import { z } from 'zod';
import { io } from '../websocket/ws.js';

const router = Router();

// GET /api/users/me/organizations - Get all organizations for the current user
router.get('/me/organizations', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;

    if (!userId)
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // On cherche l'utilisateur et on inclut ses memberships + les détails de chaque org
    const userWithOrgs = await prisma.user.findUnique({
      where: { id: userId },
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

    const userId = req.user!.sub;

    if (!userId) 
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const userProfile = await getUserProfile(userId, { withE2EE: true });
    res.json(userProfile);

  } 
  catch (error) 
  {
    console.error("Erreur dans /me:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
  
});

// GET /api/users/me/cancreateorg - Verify if the current user can create an organization
router.get('/me/cancreateorg', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;

    if (!userId) 
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const ownedOrgsCount = await prisma.organization.count({ where: { ownerId: userId } });

    res.json({ 
      canCreateOrg: ownedOrgsCount < user.maxOrgs,
      maxOrgs: user.maxOrgs,
      ownedOrgs: ownedOrgsCount
    }); 

  } 
  catch (error) 
  {
    console.error("Erreur dans /me:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
  
});

// POST /api/users/me/initE2EE - Set E2EE keys for the first time
router.post('/me/initE2EE', validateRequest(validators.initE2EESchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { iv, pinSalt, publicKey, encryptedPrivateKey } = req.body;

    if (!userId) 
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!iv || !pinSalt || !publicKey || !encryptedPrivateKey)
    {
      res.status(400).json({ error: 'Missing security parameters' });
      return;
    }

    await prisma.user.update({
      where: { id: userId },
      data: {
        keyIv: iv,
        pinSalt: pinSalt,
        publicKey: publicKey,
        encryptedPrivateKey: encryptedPrivateKey
      }
    });

    res.status(200).json({ message: 'Security setup completed' });
    
  } 
  catch (error) {
    console.error("Erreur dans /me/initE2EE:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/users/me/resetE2EE - reset E2EE keys (when PIN is forgotten)
router.post('/me/resetE2EE', validateRequest(validators.resetE2EESchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { iv, pinSalt, publicKey, encryptedPrivateKey } = req.body;

    if (!userId) 
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    if (!iv || !pinSalt || !publicKey || !encryptedPrivateKey)
    {
      res.status(400).json({ error: 'Missing security parameters' });
      return;
    }

    // Delete all thread keys for this user to make old messages undecipherable
    await prisma.threadKey.deleteMany({
      where: { userId: userId }
    });

    // Keep user in threads but without thread keys - they will need to be re-generated
    await prisma.user.update({
      where: { id: userId },
      data: {
        keyIv: iv,
        pinSalt: pinSalt,
        publicKey: publicKey,
        encryptedPrivateKey: encryptedPrivateKey
      }
    });

    res.status(200).json({ 
      message: 'Security reset completed. Your old messages are now undecipherable. Thread access will be regenerated on next access.',
      keysReset: true 
    });
    
  } 
  catch (error) {
    console.error("Erreur dans /me/resetE2EE:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// POST /api/users/me/update-attr - update keycloak attributs
router.post('/me/update-attr', async (req: Request, res: Response): Promise<void> => {

  const userId = req.user!.sub;
  const { attributs } = req.body;

  try {

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const attributeSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]));
    const parsedAttributes = attributeSchema.safeParse(attributs);

    if (!parsedAttributes.success) {
      res.status(400).json({ error: 'Invalid attributes format' });
      return;
    }

    await updateUserSettings(userId, parsedAttributes.data);
    res.status(201).json({ success: true });
  }
  catch (err)
  {
    console.log('An error occured on update attributs : ', err);
    res.status(500).json({ error: 'Internal error while updating attributes' });
  }

})

// POST /api/users/me/settings - update an app preference (theme, devMode, ...).
// Stored in our own DB (User.data.settings) rather than as a Keycloak user
// attribute: the realm's User Profile schema silently drops any attribute it
// doesn't declare, even when written through the admin API, so update-attr
// above isn't reliable for arbitrary app settings.
router.post('/me/settings', async (req: Request, res: Response): Promise<void> => {

  const userId = req.user!.sub;
  const { settings } = req.body;

  try {

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const settingsSchema = z.record(z.string(), z.union([z.string(), z.boolean(), z.number()]));
    const parsedSettings = settingsSchema.safeParse(settings);

    if (!parsedSettings.success) {
      res.status(400).json({ error: 'Invalid settings format' });
      return;
    }

    const existing = await prisma.user.findUnique({ where: { id: userId }, select: { data: true } });
    const existingData = (existing?.data as Record<string, any>) || {};

    await prisma.user.update({
      where: { id: userId },
      data: {
        data: {
          ...existingData,
          settings: { ...(existingData.settings || {}), ...parsedSettings.data }
        }
      }
    });

    res.status(200).json({ success: true });
  }
  catch (err)
  {
    console.log('An error occured on update settings : ', err);
    res.status(500).json({ error: 'Internal error while updating settings' });
  }

})


// GET /api/users/me/dms/recent - Get recent DMs for sorting
router.get('/me/dms/recent', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const recentInteractions: any[] = await prisma.$queryRaw`
      SELECT "userId", MAX("createdAt") as "lastInteraction"
      FROM (
          SELECT 
              CASE WHEN "senderId" = ${userId} THEN "recipientId" ELSE "senderId" END as "userId",
              "createdAt"
          FROM "dmmessages"
          WHERE "senderId" = ${userId} OR "recipientId" = ${userId}
      ) as dm
      GROUP BY "userId"
      ORDER BY "lastInteraction" DESC
    `;

    res.json(recentInteractions);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/users/:userId - Get user profile with steams user id
router.get('/:userId', async (req: Request, res: Response): Promise<void> => {
 
  try {

    const userId = String(req.params.userId);

    const response = await getUserProfile(userId);

    if (!response) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    res.json(response);

  } 
  catch (error) 
  {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/users/me/publicKey - Update current user's public key
router.patch('/me/publicKey', validateRequest(validators.updateUserPublicKeySchema), async (req: Request, res: Response): Promise<void> => {
    
  try {

      const userId = req.user!.sub;
      const { publicKey } = req.body;

      if (!userId) 
      {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      let user = await prisma.user.findUnique({ where: { id: userId } });

      if (!user) 
      {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: { publicKey },
      });

      const response: User = {
        id: user.id,
        email: user.email,
        name: user.name || 'Inconnu',
        publicKey: user.publicKey || undefined,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };

      res.json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }
  
);



// PATCH /api/users/me - Update current user
router.patch('/me', validateRequest(validators.updateUserSchema), async (req: Request, res: Response): Promise<void> => {
    
  try {

      const userId = req.user!.sub;
      const { name, email, avatarUrl, job, description, notificationPreferences } = req.body;

      if (!userId) 
      {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      let user = await prisma.user.findUnique({ where: { id: userId } });

      if (!user) 
      {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      // Merge existing notification preferences if provided
      let newNotificationPreferences = user.notificationPreferences;
      if (notificationPreferences) {
        newNotificationPreferences = {
          ...(typeof user.notificationPreferences === 'object' && user.notificationPreferences ? user.notificationPreferences : {}),
          ...notificationPreferences
        };
      }

      const { data } = req.body;
      let newData = user.data;
      if (data) {
        newData = {
          ...(typeof user.data === 'object' && user.data ? user.data : {}),
          ...data
        };
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: { 
          ...(name && { name }), 
          ...(email && { email }), 
          ...(avatarUrl && { avatarUrl }), 
          ...(job !== undefined && { job }), 
          ...(description !== undefined && { description }),
          ...(notificationPreferences && { notificationPreferences: newNotificationPreferences }),
          ...(data && { data: newData })
        },
      });

      const response: User = {
        id: user.id,
        email: user.email,
        name: user.name || 'Inconnu',
        job: user.job || undefined,
        description: user.description || undefined,
        publicKey: user.publicKey || undefined,
        notificationPreferences: user.notificationPreferences || undefined,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };

      // Emit WS event to all orgs the user is part of
      const userOrgs = await prisma.orgMember.findMany({
        where: { userId: user.id },
        select: { organizationId: true }
      });

      userOrgs.forEach(org => {
        io.to(`org:${org.organizationId}`).emit('user-data-updated', {
          userId: user.id,
          data: {
            name: user.name,
            avatarUrl: user.avatarUrl,
            job: user.job,
            description: user.description
          }
        });
      });

      res.json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }
  
);



export default router;

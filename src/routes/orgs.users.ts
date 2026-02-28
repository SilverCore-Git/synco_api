import { prisma } from '@/lib/prisma';
import { User } from '@/types/types';
import getPermission from '@/utils/getPermission';
import { Router, Request, Response } from 'express';
import { getAuth } from '@clerk/express';



const router = Router();


// get users by an org id
router.get('/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const clerkId = getAuth(req).userId;
    const { orgId } = req.params;

    const users = await prisma.user.findMany({
      where: {
        orgMembers: {
          some: {
            organizationId: orgId,
          },
        },
      },
    });

    if (users.find((user: User) => user.clerkId === clerkId))
    {
      res.json(users);
    }
    else
    {
      res.status(403).json({ error: 'Unauthorized' });
    }

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


router.post('/:orgId/invite/:userId', async (req: Request, res: Response): Promise<void> => {

  try {

    const clerkId = getAuth(req).userId;
    const { orgId, userId } = req.params as { orgId: string, userId: string };

    const inviterUserId = (await prisma.user.findUnique({
      where: { clerkId }, 
      select: { 
        orgMembers: {
          where: { organizationId: orgId },
          select: { userId: true }
        }
      } 
    })).orgMembers[0].userId;

    const perm = await getPermission(inviterUserId, { orgId });

    if (!perm || (perm.role !== 'OWNER' && perm.role !== 'ADMIN'))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const existingMember = await prisma.OrgMember.findFirst({
      where: {
        organizationId: orgId,
        userId
      }
    });

    if (existingMember) 
    {
      res.status(409).json({ 
        error: "Cet utilisateur est déjà membre de l'organisation." 
      });
      return;
    }

    await prisma.OrgMember.create({
      data: {
        organizationId: orgId,
        userId: userId,
        role: 'MEMBER'
      }
    });

    res.status(204).json({ success: true });

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


export default router;


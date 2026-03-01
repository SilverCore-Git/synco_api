import { prisma } from '@/lib/prisma';
import { User } from '@/types/types';
import getPermission from '@/utils/getPermission';
import { Router, Request, Response } from 'express';
import { getAuth } from '@clerk/express';
import { validateRequest } from '@/middleware/validation';
import { CreateInviteSchema } from '@/validators/index';
import crypto from 'crypto';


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

// /api/orgs/users/:orgId/invite/:userId invite a user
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


// /api/orgs/users/inviteLink/create create an invite link
router.post('/inviteLink/create', validateRequest(CreateInviteSchema), async (req: Request, res: Response): Promise<void> => {

  const { organizationId, maxUses, expiresInHours } = req.body;
  const dateExpiration = new Date(Date.now() + expiresInHours * 3600000);
  
  try {

    const clerkId = getAuth(req).userId;

    const user = await prisma.user.findUnique({
      where: { clerkId }, 
      select: { 
        orgMembers: {
          where: { organizationId },
          select: { userId: true }
        }
      } 
    });

    const perm = await getPermission(user.orgMembers[0].userId, { orgId: organizationId });

    if (!perm || (perm.role !== 'OWNER' && perm.role !== 'ADMIN'))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const code = crypto.randomUUID().replace(/-/g, '');

    const invite = await prisma.OrgInvite.create({
      data: {
        code,
        organizationId,
        maxUses,
        expiresAt: dateExpiration,
        creatorId: user.orgMembers[0].userId
      }
    });

    res.status(201).json(invite);

  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


// /api/orgs/users/inviteLink/check check an invite link
router.post('/inviteLink/check', async (req: Request, res: Response): Promise<void> => {

  const { code } = req.body;

  try {

    const invite = await prisma.OrgInvite.findUnique({
      where: { code },
      include: {
        organization: true
      }
    });

    if (!invite) {
      res.json({ valid: false, error: 'NOT_FOUND' });
      return;
    }

    if (invite.expiresAt < new Date()) {
      res.json({ valid: false, error: 'EXPIRED' });
      return;
    }

    if (invite.maxUses && invite.uses >= invite.maxUses) {
      res.json({ valid: false, error: 'MAX_USES_REACHED' });
      return;
    }

    res.json({
      valid: true,
      organizationName: invite.organization.name,
      organizationLogo: invite.organization.logo,
    });

  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})

// /api/orgs/users/inviteLink/:code delete an invite link
router.delete('/inviteLink/:code', async (req: Request, res: Response): Promise<void> => {

  const { code } = req.params;

  try {

    const clerkId = getAuth(req).userId;

    const invite = await prisma.OrgInvite.findUnique({
      where: { code },
      include: {
        creator: true
      }
    });

    const user = await prisma.user.findUnique({
      where: { clerkId }, 
      select: { 
        orgMembers: {
          where: { organizationId: invite.organizationId },
          select: { userId: true }
        }
      } 
    });

    const perm = await getPermission(user.orgMembers[0].userId, { orgId: invite.organizationId });

    if (!invite) {
      res.status(404).json({ error: 'Invite not found' });
      return;
    }

    if (!perm || (perm.role !== 'OWNER' && perm.role !== 'ADMIN')) 
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    await prisma.orgInvite.delete({
      where: { code },
    });

    res.status(204).json({ success: true });
    
  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


// /api/orgs/users/inviteLink/accept accept an invite link
router.post('/inviteLink/accept', async (req: Request, res: Response): Promise<void> => {

  const { code } = req.body;

  try { 

    const clerkId = getAuth(req).userId;
    if (!clerkId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { clerkId },
      select: { id: true }
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const invite = await prisma.orgInvite.findUnique({
      where: { code },
      include: { organization: true }
    });

    if (!invite) {
      res.status(404).json({ error: 'Invite not found' });
      return;
    }

    if (invite.expiresAt < new Date()) {
      res.status(410).json({ error: 'Invite expired' });
      return;
    }

    if (invite.maxUses && invite.uses >= invite.maxUses) {
      res.status(410).json({ error: 'Invite max uses reached' });
      return;
    }

    const existingMember = await prisma.orgMember.findFirst({
      where: {
        organizationId: invite.organizationId,
        userId: user.id
      }
    });

    if (existingMember) {
      res.status(409).json({ error: 'Already a member' });
      return;
    }

    await prisma.$transaction([
      prisma.orgMember.create({
        data: {
          organizationId: invite.organizationId,
          userId: user.id,
          role: 'MEMBER'
        }
      }),
      prisma.orgInvite.update({
        where: { code },
        data: { uses: { increment: 1 } }
      })
    ]);

    res.status(200).json({ success: true, organizationId: invite.organizationId });

  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// /api/orgs/users/inviteLink/:orgId get org invite link
router.get('/inviteLink/:orgId', async (req: Request, res: Response): Promise<void> => {
  
  const orgId = String(req.params.orgId);

  try {

    const clerkId = getAuth(req).userId;

    const user = await prisma.user.findUnique({
      where: { clerkId }, 
      select: { 
        orgMembers: {
          where: { organizationId: orgId},
          select: { userId: true }
        }
      } 
    });

    const perm = await getPermission(user.orgMembers[0].userId, { orgId });

    if (!perm || (perm.role !== 'OWNER' && perm.role !== 'ADMIN'))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const inviteLinks = await prisma.OrgInvite.findMany({
      where: { organizationId: orgId },
      orderBy: { createdAt: 'desc' }
    });

    res.json(inviteLinks || []);

  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }


})


export default router;


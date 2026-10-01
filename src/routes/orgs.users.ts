import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { Router, Request, Response } from 'express';
import { validateRequest } from '@/middleware/validation.js';
import { CreateInviteSchema } from '@/validators/index.js';
import crypto from 'crypto';
import { io } from '@/websocket/ws.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { resolveRoleEffectivePermissions } from '@/services/roleService.js';
import { PERMISSION_KEYS } from '@/config/permissions.config.js';
import { revokeUserTickets } from '@/cdn/cdnClient.js';


const router = Router();


// get users by an org id
router.get('/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId: string = req.user!.sub;
    const orgId = String(req.params.orgId);

    // Verify membership BEFORE reading anything: the previous a-posteriori
    // check loaded every member's full row, encrypted E2EE secrets included,
    // regardless of whether the caller was even allowed to see it.
    const requesterMember = await prisma.orgMember.findUnique({
      where: { organizationId_userId: { organizationId: orgId, userId } },
      select: { id: true },
    });
    if (!requesterMember) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const users = await prisma.user.findMany({
      where: {
        orgMembers: {
          some: {
            organizationId: orgId,
          },
        },
      },
      // Strict allowlist. Never encryptedPrivateKey, keyIv or pinSalt: those
      // must never leave the server for anyone but their owner.
      select: {
        id: true,
        name: true,
        pseudo: true,
        avatarUrl: true,
        job: true,
        description: true,
        publicKey: true,
        data: true,
        createdAt: true,
      },
    });

    res.json(users);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


// POST /api/orgs/users/:orgId/kick/:kickedId => kick a user on an org
router.post('/:orgId/kick/:kickedId', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const orgId = String(req.params.orgId);
    const kickedId = String(req.params.kickedId);

    if (userId === kickedId) 
    {
      res.status(400).json({ error: "Vous ne pouvez pas vous expulser vous-même." });
      return;
    }

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_MEMBERS']))
    {
      res.status(403).json({ error: "Interdit. Vous n'avez pas la permission d'expulser un membre." });
      return;
    }

    const targetMember = await prisma.orgMember.findUnique({
      where: {
        id: kickedId,
      }
    });

    // The target must belong to the organization the permission was checked
    // against — otherwise the authorization is on one org and the effect on another.
    if (!targetMember || targetMember.organizationId !== orgId)
    {
      res.status(404).json({ error: "L'utilisateur ciblé n'est pas ou plus membre de cette organisation." });
      return;
    }

    if (targetMember.role === 'OWNER') 
    {
      res.status(403).json({ error: "Impossible d'expulser le propriétaire de l'organisation." });
      return;
    }

    await prisma.orgMember.delete({
      where: {
        id: kickedId,
      }
    });

    // The kicked user's org encryption key must not survive the membership
    // it was derived from, or it keeps auto-joining the org's WebSocket
    // room on reconnect (see audit L4).
    await prisma.orgKey.deleteMany({ where: { userId: targetMember.userId, orgId } });
    // Ses tickets du CDN (téléchargements en cours, envois) cessent de
    // valoir tout de suite ; ceux de ses autres organisations sont
    // simplement redemandés par son client.
    void revokeUserTickets(targetMember.userId);

    io.to(`org:${orgId}`).emit('member:kicked', { orgId, memberId: kickedId });

    res.status(200).json({ message: "L'utilisateur a été expulsé avec succès." });

  } catch (error) {
    console.error("[KICK_USER_ERROR]", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// /api/orgs/users/:orgId/invite/:userId invite a user
router.post('/:orgId/invite/:userId', async (req: Request, res: Response): Promise<void> => {

  try {

    const senderUserId = req.user!.sub;
    const orgId = String(req.params.orgId);
    const userId = String(req.params.userId);

    const inviterUserId = (await prisma.user.findUnique({
      where: { id: senderUserId }, 
      select: { 
        orgMembers: {
          where: { organizationId: orgId },
          select: { userId: true }
        }
      } 
    }))!.orgMembers[0].userId;

    const perm = await getPermission(inviterUserId, { orgId });

    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_MEMBERS']))
    {
      res.status(403).json({ error: 'Unauthorized: you do not have permission to invite users' });
      return;
    }

    const orgInfo = await prisma.organization.findUnique({
      where: { id: orgId },
      include: {
        _count: { select: { members: true } }
      }
    });

    if (!orgInfo) {
      res.status(404).json({ error: "Organisation introuvable." });
      return;
    }

    if (orgInfo.maxUsers > 0 && orgInfo._count.members >= orgInfo.maxUsers) {
      res.status(403).json({ error: "La limite de membres de cette organisation a été atteinte." });
      return;
    }

    const existingMember = await prisma.orgMember.findFirst({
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

    await prisma.$transaction([
      prisma.orgMember.create({
        data: {
          organizationId: orgId,
          userId: userId,
          role: 'MEMBER'
        }
      }),
      prisma.thread.updateMany({
        where: { organizationId: orgId, workspaceId: null, isPrivate: false },
        data: { membersId: { push: userId } }
      }),
      prisma.category.updateMany({
        where: { organizationId: orgId, workspaceId: null },
        data: { membersId: { push: userId } }
      })
    ]);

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

    const userId = req.user!.sub;

    const user = await prisma.user.findUnique({
      where: { id: userId }, 
      select: { 
        orgMembers: {
          where: { organizationId },
          select: { userId: true }
        }
      } 
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const perm = await getPermission(user.orgMembers[0].userId, { orgId: organizationId });

    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_MEMBERS']))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const code = crypto.randomUUID().replace(/-/g, '');

    const invite = await prisma.orgInvite.create({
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

    const invite = await prisma.orgInvite.findUnique({
      where: { code },
      include: {
        organization: true
      }
    });

    if (!invite) {
      res.json({ valid: false, error: 'NOT_FOUND' });
      return;
    }

    if (invite.expiresAt! < new Date()) {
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

  const code = String(req.params.code);

  try {

    const userId = req.user!.sub;

    const invite = await prisma.orgInvite.findUnique({
      where: { code }
    });

    if (!invite) {
      res.status(404).json({ error: 'Invite not found' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId }, 
      select: { 
        orgMembers: {
          where: { organizationId: invite.organizationId },
          select: { userId: true }
        }
      } 
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const perm = await getPermission(user.orgMembers[0].userId, { orgId: invite.organizationId });

    if (!invite) {
      res.status(404).json({ error: 'Invite not found' });
      return;
    }

    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_MEMBERS'])) 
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

    const userId = req.user!.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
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

    if (invite.expiresAt! < new Date()) {
      res.status(410).json({ error: 'Invite expired' });
      return;
    }

    if (invite.maxUses && invite.uses >= invite.maxUses) {
      res.status(410).json({ error: 'Invite max uses reached' });
      return;
    }

    const orgInfo = await prisma.organization.findUnique({
      where: { id: invite.organizationId },
      include: {
        _count: { select: { members: true } }
      }
    });

    if (orgInfo && orgInfo.maxUsers > 0 && orgInfo._count.members >= orgInfo.maxUsers) {
      res.status(403).json({ error: 'La limite de membres de cette organisation a été atteinte.' });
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

    const [member, _resInvite, _updateThreads, _updateCategories] = await prisma.$transaction([
      prisma.orgMember.create({
        data: {
          organizationId: invite.organizationId,
          userId: user.id,
          role: 'MEMBER'
        },
        include: {
          // Cet objet part en broadcast WebSocket à toute la room `org:<id>` :
          // liste blanche obligatoire, jamais la ligne User complète, qui
          // porterait encryptedPrivateKey / keyIv / pinSalt en clair
          // (audit P2, récurrence de C5 sur le canal WebSocket).
          // `email` est conservé : la room a exactement la même audience que
          // GET /api/orgs/:orgId, qui le projette déjà pour l'annuaire.
          user: { select: { ...PUBLIC_USER_SELECT, email: true, updatedAt: true, data: true } }
        }
      }),
      prisma.orgInvite.update({
        where: { code },
        data: { uses: { increment: 1 } }
      }),
      prisma.thread.updateMany({
        where: { organizationId: invite.organizationId, workspaceId: null, isPrivate: false },
        data: { membersId: { push: user.id } }
      }),
      prisma.category.updateMany({
        where: { organizationId: invite.organizationId, workspaceId: null },
        data: { membersId: { push: user.id } }
      })
    ]);

    io.to(`org:${invite.organizationId}`).emit('member:new', { member });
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

    const userId = req.user!.sub;

    const user = await prisma.user.findUnique({
      where: { id: userId }, 
      select: { 
        orgMembers: {
          where: { organizationId: orgId},
          select: { userId: true }
        }
      } 
    });

    if (!user) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    const perm = await getPermission(user.orgMembers[0].userId, { orgId });

    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_MEMBERS']))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const inviteLinks = await prisma.orgInvite.findMany({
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


// /api/orgs/users/:orgId/role/:memberId update member role
router.patch('/:orgId/role/:memberId', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const orgId = String(req.params.orgId);
    const memberId = String(req.params.memberId);
    const { roleIds } = req.body;

    if (!Array.isArray(roleIds)) {
      res.status(400).json({ error: 'roleIds doit être un tableau' });
      return;
    }

    const perm = await getPermission(userId, { orgId });
    if (!perm || (perm.role !== 'OWNER' && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Unauthorized: you do not have permission to manage roles' });
      return;
    }

    const targetMember = await prisma.orgMember.findUnique({
      where: { id: memberId },
      // Seuls `role` et `organizationId` sont lus ici : pas de raison de
      // charger la ligne User complète (défense en profondeur, cf. P1/P2).
      select: { id: true, role: true, organizationId: true }
    });

    if (!targetMember || targetMember.organizationId !== orgId) {
      res.status(404).json({ error: 'Membre introuvable' });
      return;
    }

    // Récupérer les rôles demandés
    const newRoles = await prisma.role.findMany({
      where: { id: { in: roleIds }, orgId }
    });

    if (newRoles.length !== roleIds.length) {
      res.status(404).json({ error: 'Un ou plusieurs rôles sont introuvables ou n\'appartiennent pas à cette organisation' });
      return;
    }

    // Même borne que POST /roles/:roleId/members (audit P3) : un porteur de
    // ORG_ROLES ne peut pas s'octroyer — ni octroyer à un tiers — un rôle plus
    // puissant que le sien en remplaçant la liste en bloc par cette route.
    if (!perm.isOwner) {
      for (const role of newRoles) {
        const granted = await resolveRoleEffectivePermissions(role.id, role.name);
        const escalating = PERMISSION_KEYS.filter(
          k => granted[k] === 'ALLOW' && !perm.permissions[k]
        );
        if (escalating.length > 0) {
          res.status(403).json({
            error: `Le rôle "${role.name}" accorde des permissions que vous ne possédez pas`,
            permissions: escalating,
          });
          return;
        }
      }
    }

    // Trouver le rôle OWNER de l'organisation
    const ownerRole = await prisma.role.findFirst({
      where: { orgId, name: 'OWNER' }
    });

    // Si le membre cible est le propriétaire actuel
    const isTargetOwner = targetMember.role === 'OWNER';
    
    if (isTargetOwner) {
      if (perm.role !== 'OWNER') {
        res.status(403).json({ error: 'Seul le propriétaire peut modifier ses propres rôles' });
        return;
      }
      // Le propriétaire DOIT conserver le rôle OWNER
      if (ownerRole && !roleIds.includes(ownerRole.id)) {
        roleIds.push(ownerRole.id);
        newRoles.push(ownerRole);
      }
    } else {
      // Si on essaie d'assigner le rôle OWNER à quelqu'un d'autre
      const assignsOwner = newRoles.some(r => r.name === 'OWNER');
      if (assignsOwner && perm.role !== 'OWNER') {
        res.status(403).json({ error: 'Seul le propriétaire peut assigner le rôle OWNER' });
        return;
      }
    }

    await prisma.$transaction(async (tx) => {
      // Déterminer le rôle principal (legacy fallback)
      const isOwnerNow = newRoles.some(r => r.name === 'OWNER');
      const legacyRole = isOwnerNow ? 'OWNER' : 'MEMBER';

      await tx.orgMember.update({
        where: { id: memberId },
        data: { role: legacyRole }
      });

      // Remplacer les associations de rôle
      await tx.memberRole.deleteMany({
        where: { memberId }
      });
      
      if (roleIds.length > 0) {
        await tx.memberRole.createMany({
          data: roleIds.map(rId => ({
            memberId,
            roleId: rId
          }))
        });
      }
    });

    io.to(`org:${orgId}`).emit('roles:updated');

    res.status(200).json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});


export default router;


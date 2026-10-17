import { prisma } from '@/lib/prisma.js';
import getPermission, { invalidateUserPermissions } from '@/utils/getPermission.js';
import { Router, Request, Response } from 'express';
import { validateRequest } from '@/middleware/validation.js';
import { CreateInviteSchema, CreateEmailInviteSchema } from '@/validators/index.js';
import crypto from 'crypto';
import { io } from '@/websocket/ws.js';
import { PUBLIC_USER_SELECT } from '@/utils/userSelect.js';
import { publicProfileFields } from '@/utils/userProfile.js';
import { resolveRoleEffectivePermissions, canActOnMember, getMemberRank } from '@/services/roleService.js';
import { PERMISSION_KEYS } from '@/config/permissions.config.js';
import { revokeOrgMembership } from '@/services/membershipRevocation.js';
import { sendEmail } from '@/services/emailService.js';
import { buildOrgInviteEmail } from '@/services/emailTemplates.js';
import { appDomain } from '@/services/emailLayout.js';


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
        profile: true,
        description: true,
        publicKey: true,
        publicSignKey: true, // FC4 §2 : requis pour vérifier les enveloppes de clé signées par ce membre
        data: true,
        createdAt: true,
      },
    });

    // Profil brut jamais renvoyé : seulement les blocs visibles dans cette org.
    res.json(users.map(({ profile, job, ...u }) => ({ ...u, ...publicProfileFields({ profile, job }, orgId) })));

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

    const perm = await getPermission(userId, { orgId });
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_MEMBERS']))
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

    // kickedId est un OrgMember.id, pas un sub : la comparaison avec userId
    // ne se déclenchait jamais (audit QA20).
    if (targetMember.userId === userId)
    {
      res.status(400).json({ error: "Vous ne pouvez pas vous expulser vous-même." });
      return;
    }

    // Propriétaire réel (Organization.ownerId), pas le champ legacy role
    // (audit QA20). Les porteurs du rôle OWNER sont protégés par la
    // hiérarchie ci-dessous.
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
    if (org?.ownerId === targetMember.userId)
    {
      res.status(403).json({ error: "Impossible d'expulser le propriétaire de l'organisation." });
      return;
    }

    // Hiérarchie : un délégué n'expulse que des membres strictement en
    // dessous de lui — un « modérateur » expulsait les administrateurs
    // (audit QA6).
    if (!perm.isOwner && !(await canActOnMember(userId, orgId, targetMember.userId))) {
      res.status(403).json({ error: "Vous ne pouvez pas expulser un membre de rang égal ou supérieur au vôtre." });
      return;
    }

    // Révocation complète, identique à un départ : appartenance aux espaces
    // et salons, clés E2EE, agenda, flux iCal, rooms WebSocket, tickets CDN
    // (audits QA2 / QW3).
    await revokeOrgMembership(orgId, kickedId, targetMember.userId);

    io.to(`org:${orgId}`).emit('member:kicked', { orgId, memberId: kickedId });

    res.status(200).json({ message: "L'utilisateur a été expulsé avec succès." });

  } catch (error) {
    console.error("[KICK_USER_ERROR]", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /:orgId/invite/:userId a été retiré (audit QA11) : il ajoutait
// directement n'importe quel utilisateur à l'organisation, sans invitation à
// accepter ni consentement, contournant les trois barrières « relation
// préalable » du projet (M11 — DM, N3 — notifications/assignations,
// HIGH-B — profil public). Aucun appelant côté synco_app ; le seul chemin
// d'adhésion reste inviteLink/accept, qui exige une action de la cible.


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

    if (!perm || (!perm.isOwner && !perm.permissions['ORG_MEMBERS']))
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


// /api/orgs/users/inviteLink/email invite a specific address by e-mail
router.post('/inviteLink/email', validateRequest(CreateEmailInviteSchema), async (req: Request, res: Response): Promise<void> => {

  const { organizationId, email } = req.body;
  // Nominative : un seul usage, 7 jours. Pas configurable par l'appelant
  // (CreateEmailInviteSchema), contrairement au lien générique.
  const expiresAt = new Date(Date.now() + 7 * 24 * 3600000);

  try {

    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId: organizationId });

    if (!perm || (!perm.isOwner && !perm.permissions['ORG_MEMBERS']))
    {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const [requester, org] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { name: true } }),
      prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } }),
    ]);

    if (!org) {
      res.status(404).json({ error: 'Organisation introuvable' });
      return;
    }

    const normalizedEmail = (email as string).toLowerCase();

    // `email` est chiffré (chiffrement non déterministe, prisma-field-
    // encryption) : impossible de filtrer dessus en base, donc on charge le
    // peu de lignes concernées (un org a au plus une centaine de membres,
    // cf. CapacityGauge) et on compare en mémoire une fois déchiffré.
    const [members, pendingInvites] = await Promise.all([
      prisma.orgMember.findMany({
        where: { organizationId },
        select: { user: { select: { email: true } } },
      }),
      prisma.orgInvite.findMany({
        where: { organizationId, email: { not: null } },
        select: { id: true, email: true },
      }),
    ]);

    // Déjà membre : une invitation n'a pas de sens, et accept() la
    // refuserait de toute façon (409 "Already a member").
    const alreadyMember = members.some(m => m.user.email.toLowerCase() === normalizedEmail);
    if (alreadyMember) {
      res.status(409).json({ error: 'Cette personne est déjà membre de l\'organisation.' });
      return;
    }

    // Une invitation déjà en attente pour cette adresse est remplacée plutôt
    // qu'empilée : le même bouton sert à "renvoyer" l'invitation.
    const duplicateIds = pendingInvites
      .filter(inv => inv.email?.toLowerCase() === normalizedEmail)
      .map(inv => inv.id);
    if (duplicateIds.length > 0) {
      await prisma.orgInvite.deleteMany({ where: { id: { in: duplicateIds } } });
    }

    const code = crypto.randomUUID().replace(/-/g, '');

    const invite = await prisma.orgInvite.create({
      data: {
        code,
        organizationId,
        email,
        maxUses: 1,
        expiresAt,
        creatorId: userId,
      },
    });

    const { subject, html, text } = buildOrgInviteEmail({
      organizationName: org.name,
      inviterName: requester?.name,
      inviteUrl: `${appDomain()}/invite/${code}`,
    });

    const sent = await sendEmail({ to: email, subject, html, text });

    if (!sent) {
      // L'invitation existe déjà en base (utile pour "Renvoyer" ensuite) :
      // on prévient juste que l'e-mail n'est pas parti.
      res.status(502).json({ error: "L'invitation a été créée mais l'e-mail n'a pas pu être envoyé.", invite });
      return;
    }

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

    if (!perm || (!perm.isOwner && !perm.permissions['ORG_MEMBERS'])) 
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
      select: { id: true, email: true }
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

    // Invitation nominative (inviteLink/email) : réservée au compte dont
    // l'adresse correspond, sinon le lien envoyé par e-mail serait aussi
    // utilisable par quiconque l'intercepte en transit, comme un lien générique.
    if (invite.email && invite.email.toLowerCase() !== user.email.toLowerCase()) {
      res.status(403).json({ error: 'Cette invitation est réservée à une autre adresse e-mail.' });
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

    // Le contrôle ci-dessus (invite.uses >= invite.maxUses) est suivi d'une
    // incrémentation séparée : deux acceptations concurrentes passent toutes
    // les deux la lecture avant que l'une ou l'autre n'écrive, et dépassent
    // maxUses (audit QA17). Le décompte doit être une unique opération
    // atomique côté base — `updateMany` avec la condition dans le `where`,
    // revérifiée sous verrou de ligne pour chaque requête concurrente — puis
    // l'adhésion n'est créée que si ce décompte a réussi, dans la même
    // transaction pour pouvoir annuler l'un si l'autre échoue.
    const result = await prisma.$transaction(async (tx) => {
      const consumed = await tx.orgInvite.updateMany({
        where: {
          code,
          expiresAt: { gt: new Date() },
          OR: [{ maxUses: null }, { uses: { lt: invite.maxUses ?? 0 } }],
        },
        data: { uses: { increment: 1 } },
      });
      if (consumed.count === 0) return { ok: false as const, reason: 'exhausted' as const };

      const existingMember = await tx.orgMember.findFirst({
        where: { organizationId: invite.organizationId, userId: user.id },
        select: { id: true },
      });
      if (existingMember) return { ok: false as const, reason: 'already_member' as const };

      const member = await tx.orgMember.create({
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
      });

      await tx.thread.updateMany({
        where: { organizationId: invite.organizationId, workspaceId: null, isPrivate: false },
        data: { membersId: { push: user.id } }
      });
      await tx.category.updateMany({
        where: { organizationId: invite.organizationId, workspaceId: null },
        data: { membersId: { push: user.id } }
      });

      return { ok: true as const, member };
    });

    if (!result.ok) {
      if (result.reason === 'exhausted') {
        res.status(410).json({ error: 'Invite max uses reached' });
      } else {
        res.status(409).json({ error: 'Already a member' });
      }
      return;
    }

    io.to(`org:${invite.organizationId}`).emit('member:new', { member: result.member });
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

    if (!perm || (!perm.isOwner && !perm.permissions['ORG_MEMBERS']))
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
    if (!perm || (!perm.isOwner && !perm.permissions['ORG_ROLES'])) {
      res.status(403).json({ error: 'Unauthorized: you do not have permission to manage roles' });
      return;
    }

    const targetMember = await prisma.orgMember.findUnique({
      where: { id: memberId },
      // Seuls `role` et `organizationId` sont lus ici : pas de raison de
      // charger la ligne User complète (défense en profondeur, cf. P1/P2).
      select: { id: true, role: true, organizationId: true, userId: true, memberRoles: { select: { roleId: true, role: { select: { position: true } } } } }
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

    // Hiérarchie (audit QA6) : un délégué n'agit que sur un membre
    // strictement en dessous de lui, et ne retire ni n'ajoute un rôle de rang
    // égal ou supérieur au sien — le remplacement en bloc destituait
    // librement les administrateurs.
    if (!perm.isOwner) {
      const actorRank = await getMemberRank(orgId, userId);
      if (!(await canActOnMember(userId, orgId, targetMember.userId))) {
        res.status(403).json({ error: 'Vous ne pouvez pas modifier les rôles d\'un membre de rang égal ou supérieur au vôtre' });
        return;
      }
      const removedPositions = targetMember.memberRoles
        .filter(mr => !roleIds.includes(mr.roleId))
        .map(mr => mr.role.position);
      const addedPositions = newRoles
        .filter(r => !targetMember.memberRoles.some(mr => mr.roleId === r.id))
        .map(r => r.position);
      if ([...removedPositions, ...addedPositions].some(p => p >= actorRank)) {
        res.status(403).json({ error: 'Vous ne pouvez pas retirer ni ajouter un rôle de rang égal ou supérieur au vôtre' });
        return;
      }
    }

    // Trouver le rôle OWNER de l'organisation
    const ownerRole = await prisma.role.findFirst({
      where: { orgId, name: 'OWNER' }
    });

    // Si le membre cible est le propriétaire actuel
    // Propriétaire réel, pas le champ legacy role (audit QA20).
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
    const isTargetOwner = org?.ownerId === targetMember.userId;
    
    if (isTargetOwner) {
      if (!perm.isOwner) {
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
      if (assignsOwner && !perm.isOwner) {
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

    invalidateUserPermissions(targetMember.userId);
    io.to(`org:${orgId}`).emit('roles:updated');

    res.status(200).json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});


export default router;


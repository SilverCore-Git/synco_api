import { prisma } from '@/lib/prisma.js';
import { Router, Request, Response } from 'express';
import { validateRequest } from '@/middleware/validation.js';
import { CreateInviteSchema, CreateEmailInviteSchema } from '@/validators/index.js';
import { io } from '@/websocket/ws.js';
import { orgMemberLimitBody } from '@/services/orgMemberLimit.js';
import { acceptOrgInvite, createOrgInviteLink, sendOrgInviteEmail, listOrgInvites, revokeOrgInvite } from '@/services/orgInvites.js';
import { publicProfileFields } from '@/utils/userProfile.js';
import { setMemberRoles, type SvcOutcome } from '@/services/roleService.js';
import { kickMember } from '@/services/membershipRevocation.js';
import { publicUserData } from '@/services/presence.js';


const router = Router();

// Corps d'erreur du service renvoyé tel quel (le contrôle vit dans les services, partagés avec les outils de l'agent).
function reply<T>(res: Response, outcome: SvcOutcome<T>, onOk: (data: T) => void): void {
  if (!outcome.ok) {
    res.status(outcome.status).json(outcome.body);
    return;
  }
  onOk(outcome.data);
}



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
    // `data` : liste blanche (statut vivant, message valide), jamais lastStatus ni les clés internes.
    res.json(users.map(({ profile, job, data, ...u }) => ({ ...u, data: publicUserData(data), ...publicProfileFields({ profile, job }, orgId) })));

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


// POST /api/orgs/users/:orgId/kick/:kickedId => kick a user on an org
router.post('/:orgId/kick/:kickedId', async (req: Request, res: Response): Promise<void> => {

  try {
    reply(res, await kickMember(req.user!.sub, String(req.params.orgId), String(req.params.kickedId)), (body) => res.status(200).json(body));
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

  try {
    reply(res, await createOrgInviteLink(req.user!.sub, organizationId, { maxUses, expiresInHours }), (invite) => res.status(201).json(invite));
  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


// /api/orgs/users/inviteLink/email invite a specific address by e-mail
router.post('/inviteLink/email', validateRequest(CreateEmailInviteSchema), async (req: Request, res: Response): Promise<void> => {

  const { organizationId, email } = req.body;

  try {
    reply(res, await sendOrgInviteEmail(req.user!.sub, organizationId, email), (invite) => res.status(201).json(invite));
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

  try {
    reply(res, await revokeOrgInvite(req.user!.sub, { code: String(req.params.code) }), (body) => res.status(204).json(body));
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

    // Décompte d'usage atomique, limite de membres (PC30) et adhésion dans une même transaction
    // Serializable (audit QA17 : deux acceptations concurrentes ne dépassent ni maxUses ni la limite).
    const result = await acceptOrgInvite(prisma, { code, invite, userId: user.id });

    if (!result.ok) {
      if (result.reason === 'exhausted') {
        res.status(410).json({ error: 'Invite max uses reached' });
      } else if (result.reason === 'org_member_limit') {
        res.status(409).json(orgMemberLimitBody());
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

  try {
    reply(res, await listOrgInvites(req.user!.sub, String(req.params.orgId)), (page) => res.json(page.items));
  }
  catch (error) {
    console.log(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

})


// /api/orgs/users/:orgId/role/:memberId update member role
router.patch('/:orgId/role/:memberId', async (req: Request, res: Response): Promise<void> => {
  try {
    reply(res, await setMemberRoles(req.user!.sub, String(req.params.orgId), String(req.params.memberId), req.body.roleIds), (body) => res.status(200).json(body));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});


export default router;


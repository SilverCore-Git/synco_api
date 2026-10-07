import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import crypto from 'crypto';
import { requireThreadAccess } from '@/utils/access.js';
import getUserProfile from '@/utils/getUserProfile.js';
import { AccessToken } from 'livekit-server-sdk';

const router = Router();

const API_KEY = process.env.LIVEKIT_API_KEY;
const API_SECRET = process.env.LIVEKIT_API_SECRET;
const LIVEKIT_HOST = process.env.LIVEKIT_HOST;

const isLocal = LIVEKIT_HOST?.includes('localhost') || LIVEKIT_HOST?.includes('127.0.0.1');
const wsProtocol = isLocal ? 'ws' : 'wss';

/**
 * Créer un lien d'invitation éphémère (FMR) pour un salon vocal
 * POST /api/threads/:threadId/invites
 */
router.post('/:threadId/invites', async (req: Request, res: Response) => {
    try {
        const threadId = String(req.params.threadId);
        const { expiresIn, maxUses } = req.body; // hours
        const userId = req.user?.sub;

        if (!userId) return res.status(401).json({ error: 'Non autorisé' });

        // `getPermission` seul ne vérifie que l'appartenance à l'ORGANISATION :
        // il laissait donc tout membre fabriquer un lien d'accès publiant, valable
        // jusqu'à 30 jours et transmissible hors de l'organisation, vers un salon
        // vocal privé dont il n'est pas membre (audit P4).
        const access = await requireThreadAccess(userId, threadId);
        if (!access.ok) return res.status(access.status).json({ error: access.error });
        const perm = access.perm;

        const thread = await prisma.thread.findUnique({ where: { id: threadId } });
        if (!thread || thread.type !== 'vocal') {
            return res.status(400).json({ error: 'Salon introuvable ou ce n\'est pas un salon vocal.' });
        }

        // Partager un salon est une action distincte d'y accéder : la réserver
        // au propriétaire du salon et aux porteurs de SHARE (audit P4).
        if (thread.ownerId !== userId && !perm.permissions['SHARE'] && !perm.isOwner) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de partager ce salon." });
        }

        // Générer un code unique (16 chars)
        const code = crypto.randomBytes(8).toString('hex');

        // Expiration — bornée à 30 jours : "jamais" n'est pas un choix sûr pour
        // un lien d'accès à un appel vocal (cf. audit L7).
        const expiresAt = new Date();
        const hours = typeof expiresIn === 'number' ? expiresIn : 24;
        const MAX_HOURS = 24 * 30;
        const effectiveHours = hours === 0 ? MAX_HOURS : Math.min(hours, MAX_HOURS);
        expiresAt.setHours(expiresAt.getHours() + effectiveHours);

        const invite = await prisma.threadInvite.create({
            data: {
                code,
                threadId,
                creatorId: userId,
                expiresAt,
                maxUses: typeof maxUses === 'number' && maxUses > 0 ? Math.floor(maxUses) : null
            }
        });

        return res.json({ invite });

    } catch (error) {
        console.error('Erreur création ThreadInvite:', error);
        return res.status(500).json({ error: 'Erreur serveur.' });
    }
});

/**
 * Lister les liens d'invitation actifs d'un salon
 * GET /api/threads/:threadId/invites
 */
router.get('/:threadId/invites', async (req: Request, res: Response) => {
    try {
        const threadId = String(req.params.threadId);
        const userId = req.user?.sub;

        if (!userId) return res.status(401).json({ error: 'Non autorisé' });

        // Ce listing renvoie les codes eux-mêmes : y donner accès à tout membre
        // de l'organisation équivaut à lui ouvrir le salon privé (audit P4).
        const access = await requireThreadAccess(userId, threadId);
        if (!access.ok) return res.status(access.status).json({ error: access.error });

        const invites = await prisma.threadInvite.findMany({
            where: { 
                threadId,
                expiresAt: { gt: new Date() } // Seulement les liens non expirés
            },
            orderBy: { createdAt: 'desc' }
        });

        return res.json({ invites });

    } catch (error) {
        console.error('Erreur listage ThreadInvites:', error);
        return res.status(500).json({ error: 'Erreur serveur.' });
    }
});

/**
 * Lister tous les liens d'invitation actifs créés par l'appelant, tous
 * salons confondus — pour permettre une révocation en masse.
 * GET /api/threads/invites/me
 */
router.get('/invites/me', async (req: Request, res: Response) => {
    try {
        const userId = req.user?.sub;
        if (!userId) return res.status(401).json({ error: 'Non autorisé' });

        const invites = await prisma.threadInvite.findMany({
            where: { creatorId: userId, expiresAt: { gt: new Date() } },
            orderBy: { createdAt: 'desc' }
        });

        return res.json({ invites });

    } catch (error) {
        console.error('Erreur listage ThreadInvites (me):', error);
        return res.status(500).json({ error: 'Erreur serveur.' });
    }
});

/**
 * Supprimer un lien d'invitation
 * DELETE /api/threads/invites/:inviteId
 */
router.delete('/invites/:inviteId', async (req: Request, res: Response) => {
    try {
        const inviteId = String(req.params.inviteId);
        const userId = req.user?.sub;

        if (!userId) return res.status(401).json({ error: 'Non autorisé' });

        const invite = await prisma.threadInvite.findUnique({ where: { id: inviteId } });
        if (!invite) return res.status(404).json({ error: 'Lien introuvable' });

        // Même frontière : révoquer le lien d'un salon privé suppose d'y avoir
        // accès (audit P4).
        const access = await requireThreadAccess(userId, invite.threadId);
        if (!access.ok) return res.status(access.status).json({ error: access.error });

        await prisma.threadInvite.delete({ where: { id: inviteId } });

        return res.json({ success: true });

    } catch (error) {
        console.error('Erreur suppression ThreadInvite:', error);
        return res.status(500).json({ error: 'Erreur serveur.' });
    }
});

/**
 * Obtenir les infos d'une invitation (publique)
 * GET /api/threads/invites/:code
 */
router.get('/invites/:code', async (req: Request, res: Response) => {
    try {
        const code = String(req.params.code);

        const invite = await prisma.threadInvite.findUnique({
            where: { code },
            include: {
                thread: {
                    include: {
                        organization: true,
                        workspace: {
                            include: { organization: true }
                        }
                    }
                }
            }
        });

        if (!invite) return res.status(404).json({ error: 'Invitation introuvable' });

        if (invite.expiresAt < new Date()) {
            return res.status(410).json({ error: 'Invitation expirée' });
        }

        const org = invite.thread.organization || invite.thread.workspace?.organization;

        return res.json({
            id: invite.id,
            expiresAt: invite.expiresAt,
            organization: org ? {
                id: org.id,
                name: org.name,
                logo: org.logo
            } : null
        });

    } catch (error) {
        console.error('Erreur récupération ThreadInvite:', error);
        return res.status(500).json({ error: 'Erreur serveur.' });
    }
});

/**
 * Rejoindre un salon via une invitation (génère un token LiveKit)
 * POST /api/threads/invites/:code/join
 */
router.post('/invites/:code/join', async (req: Request, res: Response) => {
    try {
        const code = String(req.params.code);
        const userId = req.user?.sub; // L'invité doit être connecté via Keycloak

        if (!userId) return res.status(401).json({ error: 'Non autorisé' });

        const invite = await prisma.threadInvite.findUnique({
            where: { code },
            include: {
                thread: {
                    include: {
                        organization: true,
                        workspace: { include: { organization: true } }
                    }
                }
            }
        });

        if (!invite) return res.status(404).json({ error: 'Invitation introuvable' });

        if (invite.expiresAt < new Date()) {
            return res.status(410).json({ error: 'Invitation expirée' });
        }

        if (invite.maxUses && invite.uses >= invite.maxUses) {
            return res.status(410).json({ error: "Ce lien a atteint sa limite d'utilisations." });
        }

        // Salon chiffré de bout en bout : un invité sans copie de la clé ne
        // pourrait ni entendre les membres ni être entendu d'eux (l'E2EE
        // LiveKit est désormais réellement activé, synco_app audit FC3). On
        // refuse clairement, avant de consommer l'invitation.
        const [ownKey, keyCount] = await Promise.all([
            prisma.threadKey.findUnique({ where: { threadId_userId: { threadId: invite.thread.id, userId } }, select: { id: true } }),
            prisma.threadKey.count({ where: { threadId: invite.thread.id } }),
        ]);
        if (!ownKey && keyCount > 0) {
            return res.status(409).json({ error: "Ce salon vocal est chiffré de bout en bout : il n'accepte pas d'invités externes." });
        }

        // Décompte atomique : la vérification ci-dessus et l'incrémentation
        // étaient deux opérations séparées, si bien que des acceptations
        // concurrentes passaient toutes la vérification puis dépassaient
        // maxUses ensemble (même classe que QA17 sur les invitations d'org).
        const consumed = await prisma.threadInvite.updateMany({
            where: {
                code,
                expiresAt: { gt: new Date() },
                OR: [{ maxUses: null }, { uses: { lt: invite.maxUses ?? 0 } }],
            },
            data: { uses: { increment: 1 } },
        });
        if (consumed.count === 0) {
            return res.status(410).json({ error: "Ce lien a atteint sa limite d'utilisations." });
        }

        const userProfile = await getUserProfile(userId);
        if (!userProfile) return res.status(404).json({ error: 'Profil utilisateur introuvable.' });

        const org = invite.thread.organization || invite.thread.workspace?.organization;
        
        // Générer le token LiveKit avec le vrai nom de l'utilisateur
        const at = new AccessToken(API_KEY, API_SECRET, { 
            identity: userProfile.id,
            name: userProfile.name,
            ttl: '12h' 
        });

        at.addGrant({ 
            roomJoin: true, 
            room: invite.thread.id, 
            canPublish: true, 
            canSubscribe: true,
            canUpdateOwnMetadata: true
        });

        const token = await at.toJwt();

        // Same reuse of the thread's ThreadKey as /api/livekit/token — a
        // guest joining via invite link is essentially never a member the
        // thread's E2EE key was distributed to, so this is normally null
        // and the call falls back to unencrypted-at-app-layer, honestly,
        // rather than the previous behavior of deriving a "shared" key
        // from public orgId/threadId that any outsider could compute too.
        const threadKey = await prisma.threadKey.findUnique({
            where: { threadId_userId: { threadId: invite.thread.id, userId } }
        });

        return res.json({
            url: `${wsProtocol}://${LIVEKIT_HOST}`,
            token,
            threadId: invite.thread.id,
            orgId: org?.id,
            e2eeKey: threadKey?.encryptedKey ?? null,
            e2eeRequired: keyCount > 0,
        });

    } catch (error) {
        console.error('Erreur join ThreadInvite:', error);
        return res.status(500).json({ error: 'Erreur serveur.' });
    }
});

export default router;

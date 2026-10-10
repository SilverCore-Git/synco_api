import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { getAdminClient } from '@/lib/keycloak.js';
import { invalidateBanState } from '@/services/banService.js';
import { invalidateOrgBanState } from '@/services/orgBanService.js';
import { disconnectBannedUser, notifyOrgBanned, notifyOrgUnbanned } from '@/websocket/ws.js';
import { sendEmail } from '@/services/emailService.js';
import { renderShell, escapeHtml, renderMarkdownEmail, ctaButton, appDomain, TONES, BRAND_DARK } from '@/services/emailLayout.js';
import { SUPER_ADMIN_ID, IS_SUPER_ADMIN_CONFIGURED } from '@/config/admin.config.js';
import { revokeUserTickets } from '@/cdn/cdnClient.js';
import { getSupportStaffIds, isSupportStaff } from '@/services/supportService.js';
import { z } from 'zod';

const router = Router();

const userSelect = { id: true, name: true, email: true, avatarUrl: true } as const;

const getAdminsList = async (): Promise<string[]> => {
    const grants = await prisma.adminGrant.findMany({ select: { userId: true } });
    return grants.map(g => g.userId);
};

const getModeratorsList = async (): Promise<string[]> => {
    const grants = await prisma.moderatorGrant.findMany({ select: { userId: true } });
    return grants.map(g => g.userId);
};

const isAdminUser = async (userId: string): Promise<boolean> => {
    if (userId === SUPER_ADMIN_ID) return true;
    return (await prisma.adminGrant.findUnique({ where: { userId }, select: { userId: true } })) !== null;
};

// Copie chiffrée (pour la personne nommée) de chaque version de la clé
// d'équipe détenue par le super-admin — fournie par SON client, jamais
// calculée côté serveur (SUPPORT_FEATURE.md §2.1 "Nomination"). Bornes
// identiques à KeyIn (routes/support.ts) : encryptedPrivateKey chiffré par
// encryptBufferForPeer peut être nettement plus long qu'une simple enveloppe
// RSA-OAEP brute (clé privée pkcs8 entière), donc une borne plus généreuse.
const staffKeySharesSchema = z.array(z.object({
    version: z.number().int().positive(),
    encryptedPrivateKey: z.string().min(1).max(16384),
})).max(64).optional();

/**
 * Crée (jamais n'écrase) les shares de clé d'équipe fournis par le
 * super-admin pour la personne nouvellement nommée. Même garde que
 * distribute-thread-keys : createMany + skipDuplicates, ciblé sur des
 * versions qui existent réellement.
 */
const createStaffKeySharesForNewMember = async (
    createdBy: string,
    userId: string,
    shares: { version: number; encryptedPrivateKey: string }[] | undefined,
): Promise<void> => {
    if (!shares?.length) return;
    const versions = [...new Set(shares.map((s) => s.version))];
    const existing = await prisma.supportStaffKey.findMany({
        where: { version: { in: versions } },
        select: { version: true },
    });
    const validVersions = new Set(existing.map((k) => k.version));
    const data = shares
        .filter((s) => validVersions.has(s.version))
        .map((s) => ({ version: s.version, userId, encryptedPrivateKey: s.encryptedPrivateKey, createdBy }));
    if (data.length === 0) return;
    await prisma.supportStaffKeyShare.createMany({ data, skipDuplicates: true });
};

/**
 * Retrait du rôle (admin ou modérateur) : si la personne n'est plus membre de
 * l'équipe support après le retrait, ses copies de clé d'équipe n'ont plus
 * lieu d'être (SUPPORT_FEATURE.md §2.1 "Retrait") — le client du super-admin
 * doit alors générer une nouvelle version et la repartager aux membres
 * restants, mais ça reste une action cliente, pas quelque chose que le
 * serveur peut faire à sa place (il ne voit jamais la clé en clair).
 */
const cleanupStaffKeySharesIfNotStaff = async (userId: string): Promise<void> => {
    if (await isSupportStaff(userId)) return;
    await prisma.supportStaffKeyShare.deleteMany({ where: { userId } });
};

router.get('/admins', async (_req: Request, res: Response): Promise<void> => {
    res.json(await getAdminsList());
});

// GET /api/admin/me - Qui suis-je dans le panel admin ?
// Le front en a besoin pour n'afficher les actions réservées à
// l'administrateur principal (donner/retirer le rôle admin) qu'à lui.
router.get('/me', async (req: Request, res: Response): Promise<void> => {
    const userId = req.user?.sub ?? '';
    res.json({
        userId,
        isAdmin: true, // garanti par adminMiddleware en amont
        isSuperAdmin: userId === SUPER_ADMIN_ID,
        // Permet au panel de distinguer « vous n'êtes pas l'administrateur
        // principal » d'une API mal configurée, où personne ne l'est.
        superAdminConfigured: IS_SUPER_ADMIN_CONFIGURED,
    });
});

router.post('/admins/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        if (req.user?.sub !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Accès refusé. Seul le super-admin peut ajouter des administrateurs.' });
            return;
        }
        const userId = String(req.params.id);

        const parsedShares = staffKeySharesSchema.safeParse(req.body?.staffKeyShares);
        if (!parsedShares.success) {
            res.status(400).json({ error: 'staffKeyShares invalide' });
            return;
        }

        // Un identifiant qui ne correspond à aucun compte créerait un droit
        // admin fantôme, invisible dans la liste des utilisateurs du panel.
        const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, bannedAt: true } });
        if (!target) {
            res.status(404).json({ error: 'Utilisateur introuvable' });
            return;
        }
        if (target.bannedAt) {
            res.status(409).json({ error: 'Ce compte est banni. Levez le bannissement avant de le passer administrateur.' });
            return;
        }

        await prisma.adminGrant.upsert({
            where: { userId },
            update: {},
            create: { userId, grantedBy: req.user.sub },
        });
        await createStaffKeySharesForNewMember(req.user.sub, userId, parsedShares.data);
        res.json({ success: true, admins: await getAdminsList() });
    } catch (error) {
        console.error('[ADMIN] Erreur lors de l\'ajout d\'un administrateur:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

router.delete('/admins/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        if (req.user?.sub !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Accès refusé. Seul le super-admin peut retirer des administrateurs.' });
            return;
        }
        const userId = String(req.params.id);
        if (userId === SUPER_ADMIN_ID) {
            res.status(400).json({ error: 'Impossible de retirer le super-admin.' });
            return;
        }
        await prisma.adminGrant.deleteMany({ where: { userId } });
        await cleanupStaffKeySharesIfNotStaff(userId);
        res.json({ success: true, admins: await getAdminsList() });
    } catch (error) {
        console.error('[ADMIN] Erreur lors du retrait d\'un administrateur:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

// GET /api/admin/moderators - Liste des modérateurs (équipe support,
// SUPPORT_FEATURE.md §5 "Admin")
router.get('/moderators', async (_req: Request, res: Response): Promise<void> => {
    res.json(await getModeratorsList());
});

// POST /api/admin/moderators/:id - Nommer un modérateur. Seul le super-admin
// peut le faire (contrairement aux admins, un modérateur ne peut jamais en
// nommer un autre, cf. §1 "Seul le super-admin nomme/retire les modérateurs").
router.post('/moderators/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        if (req.user?.sub !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Accès refusé. Seul le super-admin peut nommer des modérateurs.' });
            return;
        }
        const userId = String(req.params.id);

        const parsedShares = staffKeySharesSchema.safeParse(req.body?.staffKeyShares);
        if (!parsedShares.success) {
            res.status(400).json({ error: 'staffKeyShares invalide' });
            return;
        }

        const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, bannedAt: true } });
        if (!target) {
            res.status(404).json({ error: 'Utilisateur introuvable' });
            return;
        }
        if (target.bannedAt) {
            res.status(409).json({ error: 'Ce compte est banni. Levez le bannissement avant de le passer modérateur.' });
            return;
        }
        if (userId === SUPER_ADMIN_ID || await isAdminUser(userId)) {
            res.status(409).json({ error: 'Cette personne fait déjà partie de l\'équipe support (super-admin ou admin).' });
            return;
        }

        await prisma.moderatorGrant.upsert({
            where: { userId },
            update: {},
            create: { userId, grantedBy: req.user.sub },
        });
        await createStaffKeySharesForNewMember(req.user.sub, userId, parsedShares.data);
        res.json({ success: true, moderators: await getModeratorsList() });
    } catch (error) {
        console.error('[ADMIN] Erreur lors de la nomination d\'un modérateur:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

// DELETE /api/admin/moderators/:id - Retirer le rôle modérateur.
router.delete('/moderators/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        if (req.user?.sub !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Accès refusé. Seul le super-admin peut retirer des modérateurs.' });
            return;
        }
        const userId = String(req.params.id);
        await prisma.moderatorGrant.deleteMany({ where: { userId } });
        await cleanupStaffKeySharesIfNotStaff(userId);
        res.json({ success: true, moderators: await getModeratorsList() });
    } catch (error) {
        console.error('[ADMIN] Erreur lors du retrait d\'un modérateur:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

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
        orgMaxStorage: true,
        bannedAt: true,
        bannedReason: true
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

    const memberships = await prisma.orgMember.findMany({
      select: {
        userId: true,
        organization: { select: { id: true, name: true, logo: true } }
      }
    });

    const membershipsMap = new Map<string, { id: string; name: string; logo: string | null }[]>();
    for (const m of memberships) {
      const list = membershipsMap.get(m.userId) || [];
      list.push(m.organization);
      membershipsMap.set(m.userId, list);
    }

    const adminsList = await getAdminsList();
    const moderatorsList = await getModeratorsList();

    const formattedUsers = users.map(user => ({
      ...user,
      ownedOrgsCount: orgCountsMap.get(user.id) || 0,
      organizations: membershipsMap.get(user.id) || [],
      orgMaxStorage: user.orgMaxStorage.toString(), // Convertir BigInt en String pour JSON
      isAdmin: adminsList.includes(user.id) || user.id === SUPER_ADMIN_ID,
      isSuperAdmin: user.id === SUPER_ADMIN_ID,
      // Équipe support (SUPPORT_FEATURE.md §5) : affiché même pour un admin,
      // qui est déjà dans l'équipe de fait — le panel décide quoi en montrer.
      isModerator: moderatorsList.includes(user.id),
      isBanned: user.bannedAt !== null,
      bannedAt: user.bannedAt,
      bannedReason: user.bannedReason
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

    // Même politique que le bannissement/la suppression : un admin ne modifie
    // pas les quotas d'un autre admin, seul l'administrateur principal le
    // peut. Il reste libre de modifier les siens (audit QA7).
    if (req.user?.sub !== SUPER_ADMIN_ID && id !== req.user?.sub && await isAdminUser(id)) {
      res.status(403).json({ error: "Seul l'administrateur principal peut modifier un autre administrateur." });
      return;
    }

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
      },
      // Projection explicite : jamais encryptedPrivateKey / keyIv / pinSalt
      // dans une réponse, même au panel admin (audit QA4).
      select: {
        id: true, name: true, email: true, maxOrgs: true,
        orgMaxUsers: true, orgMaxStorage: true, bannedAt: true, bannedReason: true,
      },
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

// DELETE /api/admin/users/:id - Delete a user completely (DB + Keycloak)
router.delete('/users/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = String(req.params.id);
        if (userId === SUPER_ADMIN_ID) {
            res.status(400).json({ error: 'Impossible de supprimer le super-admin.' });
            return;
        }

        // Supprimer un compte est strictement plus grave que le bannir (c'est
        // irréversible) : même garde que checkBanTarget, sans quoi un admin
        // pouvait supprimer un autre admin — exactement ce que le
        // bannissement interdit explicitement (audit QA7).
        const refusal = await checkBanTarget(req.user?.sub, userId);
        if (refusal) {
            res.status(403).json({ error: refusal.replace('bannir', 'supprimer') });
            return;
        }

        // Une organisation dont `ownerId` pointe vers ce compte n'a pas de
        // contrainte de clé étrangère (cf. prisma/schema.prisma) : la
        // supprimer sans prévenir laisserait l'organisation orpheline pour
        // ses autres membres (même garde-fou que DELETE /api/users/me).
        const ownedOrgsCount = await prisma.organization.count({ where: { ownerId: userId } });
        if (ownedOrgsCount > 0) {
            res.status(409).json({
                error: 'Cet utilisateur est propriétaire d\'au moins une organisation. Transférez-en la propriété avant de le supprimer.'
            });
            return;
        }

        // Delete from Keycloak first: it's what actually guarantees the
        // account becomes unusable, even if the local cleanup below fails.
        try {
            const kcAdminClient = await getAdminClient();
            await kcAdminClient.users.del({ id: userId });
        } catch (kcError: any) {
            console.error('[ADMIN] Erreur suppression Keycloak (peut-être déjà supprimé):', kcError.message);
        }

        // Delete from DB
        await prisma.user.delete({ where: { id: userId } });
        void revokeUserTickets(userId);

        // Remove any admin/moderator grant they held — le compte étant
        // supprimé, onDelete: Cascade a déjà retiré ses SupportStaffKeyShare
        // (FK sur User), mais pas ces deux lignes qui n'ont pas de FK vers User.
        await prisma.adminGrant.deleteMany({ where: { userId } });
        await prisma.moderatorGrant.deleteMany({ where: { userId } });

        res.json({ success: true });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors de la suppression de l'utilisateur ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors de la suppression' });
    }
});

const MAX_BAN_REASON_LENGTH = 500;

/**
 * Garde-fous communs au bannissement et au débannissement.
 *
 * Tout administrateur peut bannir un utilisateur ordinaire, mais un admin
 * n'est pas bannissable par un autre admin (seul l'administrateur principal
 * peut sanctionner un admin), et l'administrateur principal ne l'est jamais —
 * sans quoi un seul compte admin compromis suffirait à verrouiller toute
 * l'équipe d'administration hors de Synco.
 */
const checkBanTarget = async (requesterId: string | undefined, targetId: string): Promise<string | null> => {
    if (!requesterId) return 'Non authentifié';
    if (targetId === requesterId) return 'Vous ne pouvez pas vous bannir vous-même.';
    if (targetId === SUPER_ADMIN_ID) return 'Impossible de bannir l\'administrateur principal.';
    if (requesterId !== SUPER_ADMIN_ID && await isAdminUser(targetId)) {
        return 'Seul l\'administrateur principal peut bannir un autre administrateur.';
    }
    return null;
};

// POST /api/admin/users/:id/ban - Bannir un utilisateur
router.post('/users/:id/ban', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = String(req.params.id);
        const requesterId = req.user?.sub;

        const refusal = await checkBanTarget(requesterId, userId);
        if (refusal) {
            res.status(403).json({ error: refusal });
            return;
        }

        const rawReason = req.body?.reason;
        if (rawReason !== undefined && typeof rawReason !== 'string') {
            res.status(400).json({ error: 'reason doit être une chaîne de caractères' });
            return;
        }
        const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, MAX_BAN_REASON_LENGTH) : '';

        const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (!target) {
            res.status(404).json({ error: 'Utilisateur introuvable' });
            return;
        }

        const bannedAt = new Date();
        const user = await prisma.user.update({
            where: { id: userId },
            data: {
                bannedAt,
                bannedReason: reason || null,
                bannedById: requesterId,
            },
            select: { id: true, bannedAt: true, bannedReason: true }
        });

        // Le cache du middleware est invalidé AVANT de couper les sockets :
        // le bannissement doit déjà être opposable à la prochaine requête HTTP
        // au moment où le client apprend qu'il est banni.
        invalidateBanState(userId);
        // Tickets du CDN déjà émis (envois, téléchargements) : refusés dès
        // maintenant plutôt qu'à leur expiration.
        void revokeUserTickets(userId);
        await disconnectBannedUser(userId, bannedAt, user.bannedReason).catch(err =>
            console.error('[ADMIN] Déconnexion temps réel du compte banni impossible:', err)
        );

        // La session Keycloak est volontairement laissée intacte : c'est ce qui
        // permet à l'app d'afficher SON écran de bannissement (avec le motif)
        // au lancement, avant l'écran de code PIN, au lieu de renvoyer
        // l'utilisateur sur un message générique de Keycloak. Le bannissement
        // ne repose pas sur la révocation du jeton mais sur banMiddleware, qui
        // refuse chaque requête, jeton valide ou non.
        res.json({ success: true, isBanned: true, bannedAt: user.bannedAt, bannedReason: user.bannedReason });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors du bannissement de l'utilisateur ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors du bannissement' });
    }
});

// DELETE /api/admin/users/:id/ban - Lever le bannissement d'un utilisateur
router.delete('/users/:id/ban', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = String(req.params.id);
        const requesterId = req.user?.sub;

        // Mêmes règles que pour bannir : qui n'a pas le droit de sanctionner un
        // compte n'a pas non plus celui de lever la sanction d'un autre admin.
        const refusal = await checkBanTarget(requesterId, userId);
        if (refusal) {
            res.status(403).json({ error: refusal });
            return;
        }

        const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (!target) {
            res.status(404).json({ error: 'Utilisateur introuvable' });
            return;
        }

        await prisma.user.update({
            where: { id: userId },
            data: { bannedAt: null, bannedReason: null, bannedById: null }
        });

        invalidateBanState(userId);

        res.json({ success: true, isBanned: false });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors du débannissement de l'utilisateur ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors du débannissement' });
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
        ownerId: true,
        maxUsers: true,
        maxStorage: true,
        features: true,
        memberCount: true,
        bannedAt: true,
        bannedReason: true,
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

    const ownerIds = [...new Set(orgs.map(org => org.ownerId))];
    const owners = await prisma.user.findMany({
      where: { id: { in: ownerIds } },
      select: userSelect
    });
    const ownersMap = new Map(owners.map(o => [o.id, o]));

    const formattedOrgs = orgs.map(org => ({
      id: org.id,
      name: org.name,
      logo: org.logo,
      owner: ownersMap.get(org.ownerId) || { id: org.ownerId, name: 'Utilisateur inconnu', email: '', avatarUrl: null },
      maxUsers: org.maxUsers,
      currentUsers: org.memberCount,
      maxStorage: org.maxStorage.toString(),
      usedStorage: (storageMap.get(org.id) || 0).toString(),
      features: org.features || [],
      isBanned: org.bannedAt !== null,
      bannedAt: org.bannedAt,
      bannedReason: org.bannedReason
    }));

    res.json(formattedOrgs);
  } catch (error) {
    console.error('[ADMIN] Erreur lors de la récupération des organisations:', error);
    res.status(500).json({ error: 'Erreur interne du serveur' });
  }
});

// GET /api/admin/system-storage - Renvoie les statistiques de stockage alloué à Synco
router.get('/system-storage', async (_req: Request, res: Response): Promise<void> => {
    try {
        // Le quota total alloué à l'instance Synco (par défaut 4 To = 4096 Go)
        const maxStorageGB = Number(process.env.SYNCO_MAX_STORAGE_GB) || 4096;
        const totalDiskSpace = maxStorageGB * 1024 * 1024 * 1024;
        
        // Calculer l'espace réellement utilisé par tous les fichiers
        const storageAgg = await prisma.storedFile.aggregate({
            _sum: { size: true }
        });
        const usedStorage = Number(storageAgg._sum.size || 0);
        const freeDiskSpace = Math.max(0, totalDiskSpace - usedStorage);

        res.json({
            totalDiskSpace: totalDiskSpace.toString(),
            freeDiskSpace: freeDiskSpace.toString(),
            usedStorage: usedStorage.toString()
        });
    } catch (error) {
        console.error('[ADMIN] Erreur lors de la récupération du stockage système:', error);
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
        if (!features.includes('agenda')) activeModules.agenda = false;
    }

    const org = await prisma.organization.update({
      where: { id },
      data: {
        ...(maxUsers !== undefined && { maxUsers: Number(maxUsers) }),
        ...(maxStorage !== undefined && { maxStorage: BigInt(Math.floor(Number(maxStorage))) }),
        ...(features !== undefined && { features, activeModules })
      },
      // aiApiKey est un secret du client (facturé sur son compte fournisseur) :
      // jamais renvoyé, même au panel admin (audit QA4).
      select: {
        id: true, name: true, logo: true, ownerId: true,
        maxUsers: true, maxStorage: true, features: true, activeModules: true, memberCount: true,
      },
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

// POST /api/admin/organizations/:id/ban - Bannir une organisation
//
// Une organisation bannie est intégralement bloquée : impossible de l'ouvrir
// (GET /api/orgs/:orgId, coupé par orgBanMiddleware) et impossible d'agir sur
// la moindre de ses ressources, propriétaire compris (espaces, salons,
// messages, tâches, fichiers... coupés par resolvePermissionsFull, le point
// de passage commun à getPermission()). Contrairement au bannissement d'un
// utilisateur, il n'y a pas de hiérarchie à protéger ici : tout administrateur
// peut bannir n'importe quelle organisation.
router.post('/organizations/:id/ban', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.id);
        const requesterId = req.user?.sub;

        const rawReason = req.body?.reason;
        if (rawReason !== undefined && typeof rawReason !== 'string') {
            res.status(400).json({ error: 'reason doit être une chaîne de caractères' });
            return;
        }
        const reason = typeof rawReason === 'string' ? rawReason.trim().slice(0, MAX_BAN_REASON_LENGTH) : '';

        const target = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true, ownerId: true } });
        if (!target) {
            res.status(404).json({ error: 'Organisation introuvable' });
            return;
        }

        const bannedAt = new Date();
        const org = await prisma.organization.update({
            where: { id: orgId },
            data: {
                bannedAt,
                bannedReason: reason || null,
                bannedById: requesterId,
            },
            select: { id: true, bannedAt: true, bannedReason: true }
        });

        // Même ordre que pour le bannissement d'un utilisateur : le cache est
        // invalidé avant de prévenir les clients connectés, pour que le
        // bannissement soit déjà opposable à la prochaine requête HTTP au
        // moment où ils l'apprennent.
        invalidateOrgBanState(orgId);
        notifyOrgBanned(orgId, bannedAt, org.bannedReason);

        // Fire-and-forget, même raisonnement que l'alerte de changement
        // d'e-mail (routes/users.ts) : le bannissement est déjà effectif des
        // deux côtés, un échec d'envoi ne doit pas faire échouer la requête.
        // Le propriétaire est le seul destinataire : c'est lui qui peut
        // engager une démarche auprès du support, pas chaque membre.
        //
        // Tout texte venant de la base (nom d'organisation, motif saisi par
        // l'administrateur) passe par escapeHtml() avant d'entrer dans le
        // HTML — même règle que le reste des e-mails Synco (cf. emailLayout.ts).
        prisma.user.findUnique({ where: { id: target.ownerId }, select: { email: true } })
            .then(owner => {
                if (!owner?.email) return;

                const orgName = escapeHtml(target.name);
                const reasonBlock = org.bannedReason
                    ? `
          <tr>
            <td class="pad-x" style="padding:0 32px 22px 32px;">
              <div class="intro" style="padding:14px 16px;background-color:${TONES.danger.bg};border-left:3px solid ${TONES.danger.solid};border-radius:0 8px 8px 0;font-size:14px;line-height:21px;color:#3f4b54;">
                <strong>Motif indiqué par l'administrateur</strong><br />${renderMarkdownEmail(org.bannedReason)}
              </div>
            </td>
          </tr>`
                    : '';

                const body = `
          <tr>
            <td class="pad-x headline" style="padding:28px 32px 4px 32px;font-size:22px;line-height:29px;font-weight:700;letter-spacing:-0.4px;color:#141b22;">
              Organisation bannie
            </td>
          </tr>
          <tr>
            <td class="pad-x muted" style="padding:0 32px 22px 32px;font-size:13px;line-height:19px;color:#5b6472;">
              ${orgName}
            </td>
          </tr>
          <tr>
            <td class="pad-x" style="padding:0 32px 22px 32px;font-size:14px;line-height:21px;color:#141b22;">
              Un administrateur Synco a banni votre organisation <strong>${orgName}</strong>. Elle n'est plus accessible, ni pour vous ni pour ses membres : impossible de l'ouvrir, d'y écrire ou de la modifier. Ses données restent conservées.
            </td>
          </tr>${reasonBlock}
          <tr>
            <td class="pad-x" style="padding:2px 32px 30px 32px;font-size:14px;line-height:21px;color:#141b22;">
              Pour toute demande à ce sujet, contactez le support à l'adresse <a href="mailto:support@silvercore.fr" style="color:${BRAND_DARK};font-weight:600;">support@silvercore.fr</a>.
            </td>
          </tr>`;

                const html = renderShell({
                    subject: `Organisation bannie — ${target.name}`,
                    eyebrow: 'Modération',
                    preview: `Votre organisation ${target.name} a été bannie.`,
                    body,
                    footer: `Vous recevez cet e-mail en tant que propriétaire de l'organisation «&nbsp;${orgName}&nbsp;». `
                        + 'Pour toute question, contactez le support à l\'adresse support@silvercore.fr.',
                });

                const text = `Votre organisation ${target.name} a été bannie par un administrateur Synco. `
                    + `Elle n'est plus accessible, ni pour vous ni pour ses membres. Ses données sont conservées.`
                    + (org.bannedReason ? ` Motif indiqué : ${org.bannedReason}.` : '')
                    + ` Pour toute demande, contactez le support à l'adresse support@silvercore.fr.`;

                return sendEmail({
                    to: owner.email,
                    subject: `Synco : votre organisation « ${target.name} » a été bannie`,
                    html,
                    text,
                });
            })
            .catch(err => console.error(`[ADMIN] Alerte de bannissement non envoyée au propriétaire de l'organisation ${orgId}:`, err));

        res.json({ success: true, isBanned: true, bannedAt: org.bannedAt, bannedReason: org.bannedReason });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors du bannissement de l'organisation ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors du bannissement' });
    }
});

// DELETE /api/admin/organizations/:id/ban - Lever le bannissement d'une organisation
router.delete('/organizations/:id/ban', async (req: Request, res: Response): Promise<void> => {
    try {
        const orgId = String(req.params.id);

        const target = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true, ownerId: true } });
        if (!target) {
            res.status(404).json({ error: 'Organisation introuvable' });
            return;
        }

        await prisma.organization.update({
            where: { id: orgId },
            data: { bannedAt: null, bannedReason: null, bannedById: null }
        });

        invalidateOrgBanState(orgId);
        notifyOrgUnbanned(orgId);

        // Fire-and-forget, même raisonnement que l'alerte de bannissement
        // ci-dessus : le débannissement est déjà effectif, un échec d'envoi
        // ne doit pas faire échouer la requête.
        prisma.user.findUnique({ where: { id: target.ownerId }, select: { email: true } })
            .then(owner => {
                if (!owner?.email) return;

                const orgName = escapeHtml(target.name);
                const body = `
          <tr>
            <td class="pad-x headline" style="padding:28px 32px 4px 32px;font-size:22px;line-height:29px;font-weight:700;letter-spacing:-0.4px;color:#141b22;">
              Bannissement levé
            </td>
          </tr>
          <tr>
            <td class="pad-x muted" style="padding:0 32px 22px 32px;font-size:13px;line-height:19px;color:#5b6472;">
              ${orgName}
            </td>
          </tr>
          <tr>
            <td class="pad-x" style="padding:0 32px 26px 32px;font-size:14px;line-height:21px;color:#141b22;">
              Un administrateur Synco a levé le bannissement de votre organisation <strong>${orgName}</strong>. Elle est de nouveau accessible normalement, pour vous comme pour ses membres.
            </td>
          </tr>
          <tr>
            <td class="pad-x" style="padding:2px 32px 30px 32px;">
              ${ctaButton(`${appDomain()}/${target.id}`, 'Ouvrir l’organisation')}
            </td>
          </tr>`;

                const html = renderShell({
                    subject: `Organisation débannie — ${target.name}`,
                    eyebrow: 'Modération',
                    preview: `Le bannissement de ${target.name} a été levé.`,
                    body,
                    footer: `Vous recevez cet e-mail en tant que propriétaire de l'organisation «&nbsp;${orgName}&nbsp;». `
                        + 'Pour toute question, contactez le support à l\'adresse support@silvercore.fr.',
                });

                const text = `Le bannissement de votre organisation ${target.name} a été levé par un administrateur Synco. `
                    + `Elle est de nouveau accessible normalement.`;

                return sendEmail({
                    to: owner.email,
                    subject: `Synco : votre organisation « ${target.name} » n'est plus bannie`,
                    html,
                    text,
                });
            })
            .catch(err => console.error(`[ADMIN] Alerte de débannissement non envoyée au propriétaire de l'organisation ${orgId}:`, err));

        res.json({ success: true, isBanned: false });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors du débannissement de l'organisation ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors du débannissement' });
    }
});

// DELETE /api/admin/organizations/:id - Delete an organization completely
router.delete('/organizations/:id', async (req: Request, res: Response): Promise<void> => {
    try {
        const id = String(req.params.id);
        // Prisma cascade delete will remove associated spaces, members, files, etc.
        await prisma.organization.delete({ where: { id } });
        res.json({ success: true });
    } catch (error) {
        console.error(`[ADMIN] Erreur lors de la suppression de l'organisation ${req.params.id}:`, error);
        res.status(500).json({ error: 'Erreur lors de la suppression' });
    }
});

export default router;

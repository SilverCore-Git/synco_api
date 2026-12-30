import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { AccountDeletionRefused, IdentityDeletionFailed, accountDeletionRefusal, defaultAccountDeletionDeps, deleteAccount, getDeletionPreview } from '@/privacy/accountDeletion.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import { listMyOrganizations } from '@/services/orgService.js';
import { listRecentDms } from '@/services/messagesService.js';
import { User } from '@/types/types.js';
import getUserProfile from '@/utils/getUserProfile.js';
import { parseStoredProfile, profileForOrg, profileForOrgs, profileHeadline, publicProfileFields, sanitizeProfile } from '@/utils/userProfile.js';
import { updateUserSettings, getAdminClient, verifyUserPassword } from '@/lib/keycloak.js';
import { z } from 'zod';
import { io } from '../websocket/ws.js';
import { safeEquals } from '@/utils/safeCompare.js';
import { requestPinReset, confirmPinReset, consumeVerifiedPinReset, sendPinResetDoneNotice, syncPinSecret, computeLockout, sendPinLockoutAlert, FREE_ATTEMPTS, ALERT_THRESHOLD } from '@/services/pinSecurityService.js';
import { sendEmail } from '@/services/emailService.js';
import { buildEmailChangedEmail } from '@/services/securityEmails.js';
// Source unique : une seconde déclaration locale portait le même repli codé
// en dur sans passer par IS_SUPER_ADMIN_CONFIGURED (audit QA21).
import { signPeerTicket } from '@/utils/peerTicket.js';
import { v5Enabled } from '@/utils/identitySig.js';
import { V5_REQUIRED } from '@/services/e2eeV4Service.js';
import { resetKeyRequestsData } from '@/services/threadKeyRequestService.js';

const router = Router();

// E2EE v4 : un compte v4 n'a plus de PIN côté serveur et ses clés d'identité sont enveloppées par sa
// clé de compte (routes /api/e2ee/v4). Les routes PIN et clés ci-dessous écraseraient cet état : une
// session Keycloak volée pourrait remplacer publicSignKey (et faire accepter ses propres appareils
// par le serveur), réintroduire un PIN testable hors ligne ou rendre l'identité illisible.
const V4_LOCKED_ROUTES = ['/me/initE2EE', '/me/resetE2EE', '/me/pin/migrate', '/me/pin/unlock', '/me/signKey', '/me/publicKey'];
router.use(V4_LOCKED_ROUTES, async (req: Request, res: Response, next) => {
  try {
    const account = await prisma.user.findUnique({ where: { id: req.user!.sub }, select: { pinSalt: true } });
    if (account?.pinSalt?.startsWith('v4:')) {
      res.status(409).json({ error: 'Ce compte utilise le chiffrement v4 : gérez vos clés depuis « Appareils et sécurité ».' });
      return;
    }
    next();
  } catch (error) {
    console.error('Erreur dans la garde v4 :', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/users/me/organizations - Get all organizations for the current user
router.get('/me/organizations', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;

    if (!userId)
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const result = await listMyOrganizations(userId);
    if (!result.ok) {
      res.status(result.status).json(result.body);
      return;
    }

    res.json(result.data);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/users/me - Get or Create current user profile
// GET /api/users/me/peer-ticket — ticket d'enregistrement PeerJS lié au
// compte (synco_app audit FC6 §4, cf. utils/peerTicket.ts).
router.get('/me/peer-ticket', (req: Request, res: Response): void => {
  res.json({ ticket: signPeerTicket(req.user!.sub) });
});

router.get('/me', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;

    if (!userId) 
    {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const userProfile = await getUserProfile(userId, { withE2EE: true, withProfile: true });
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

// D36 : une fois la v5 ouverte (E2EE_V5=on), ces routes ne créent plus d'identité RSA neuve ; la
// création et la réinitialisation passent par /api/e2ee/v4 avec une identité v5.
router.use(['/me/initE2EE', '/me/resetE2EE'], (_req: Request, res: Response, next) => {
  if (v5Enabled()) { res.status(V5_REQUIRED.status).json(V5_REQUIRED.body); return; }
  next();
});

// POST /api/users/me/initE2EE - Set E2EE keys for the first time
router.post('/me/initE2EE', validateRequest(validators.initE2EESchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { iv, pinSalt, publicKey, encryptedPrivateKey, verifier, wrapSecret } = req.body;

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

    await syncPinSecret(userId, pinSalt, verifier, wrapSecret);

    res.status(200).json({ message: 'Security setup completed' });
    
  } 
  catch (error) {
    console.error("Erreur dans /me/initE2EE:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/users/me/pin/reset/request - envoie le code de confirmation par email
router.post('/me/pin/reset/request', async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await requestPinReset(req.user!.sub);
    if (!result) { res.status(400).json({ error: 'Aucune adresse email associée au compte.' }); return; }
    if (!result.ok) {
      res.status(429).json({ error: `Un code vient d'être envoyé. Réessayez dans ${result.retryAfterSeconds}s.`, retryAfterSeconds: result.retryAfterSeconds });
      return;
    }
    res.status(200).json({ message: 'Code envoyé par email' });
  } catch (error) {
    console.error('Erreur dans /me/pin/reset/request:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/users/me/pin/reset/confirm - valide le code reçu par email
router.post('/me/pin/reset/confirm', validateRequest(validators.pinResetConfirmSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const result = await confirmPinReset(req.user!.sub, req.body.code);
    if (result === 'ok') { res.status(200).json({ message: 'Code validé' }); return; }
    if (result === 'dev') { res.status(200).json({ message: 'Mode développement : code de test accepté, aucun e-mail vérifié.', dev: true }); return; }
    const messages: Record<string, string> = {
      invalid: 'Code incorrect.',
      expired: 'Code expiré, demandez-en un nouveau.',
      too_many: 'Trop d\'essais. Demandez un nouveau code.',
      none: 'Aucune demande de réinitialisation en cours.',
    };
    res.status(result === 'too_many' ? 429 : 422).json({ error: messages[result], reason: result });
  } catch (error) {
    console.error('Erreur dans /me/pin/reset/confirm:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/users/me/resetE2EE - reset E2EE keys (when PIN is forgotten)
router.post('/me/resetE2EE', validateRequest(validators.resetE2EESchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { iv, pinSalt, publicKey, encryptedPrivateKey, verifier, wrapSecret } = req.body;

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

    // Garde-fou : la réinitialisation est destructive, elle exige un code
    // email validé (usage unique, fenêtre de 10 min).
    if (!(await consumeVerifiedPinReset(userId)))
    {
      res.status(403).json({ error: 'Validation par email requise avant de réinitialiser le code PIN.', reason: 'email_validation_required' });
      return;
    }

    // Copies de clés de salon chiffrées pour l'ancienne clé publique : supprimées, et redemandées (une
    // demande par salon, servie par un membre qui a vérifié la nouvelle clé : threadKeyRequestService.ts).
    const lostThreads = (await prisma.threadKey.findMany({ where: { userId }, select: { threadId: true } })).map((k) => k.threadId);
    await prisma.$transaction([
      prisma.threadKey.deleteMany({ where: { userId: userId } }),
      resetKeyRequestsData(userId, lostThreads),
    ]);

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

    await syncPinSecret(userId, pinSalt, verifier, wrapSecret);
    sendPinResetDoneNotice(userId).catch(() => {});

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

// POST /api/users/me/pin/unlock - verify a v3 PIN verifier and release wrapSecret
//
// Ne concerne que le schéma v3 (4 chiffres durcis). Un compte legacy/v2 ne
// possède pas de UserPinSecret et n'appelle jamais cette route (le PIN reste
// dérivé entièrement côté client comme avant).
//
// Statuts volontairement 422 (mauvais PIN, encore en zone libre) et 429
// (verrouillé) plutôt que 401 : sfetch côté frontend retente automatiquement
// une fois toute requête 401/403 en renvoyant le même body — un 401 ici
// ferait donc compter une seule mauvaise saisie comme deux tentatives
// serveur sans que le frontend ne voie la première réponse.
// POST /api/users/me/pin/migrate — compte au PIN legacy migré vers v3 au
// déverrouillage suivant (synco_app audit FC2) : ces comptes n'étaient
// jamais migrés et restaient sur PBKDF2 100 000 testable hors ligne. Réservé
// aux comptes legacy (ni v2 ni v3) ; la clé publique reste inchangée.
router.post('/me/pin/migrate', validateRequest(validators.migratePinV3Schema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const { pinSalt, iv, encryptedPrivateKey, verifier, wrapSecret } = req.body;

    const current = await prisma.user.findUnique({ where: { id: userId }, select: { pinSalt: true } });
    if (!current?.pinSalt || current.pinSalt.startsWith('v2:') || current.pinSalt.startsWith('v3:')) {
      res.status(409).json({ error: 'Ce compte ne relève pas du schéma de PIN legacy.' });
      return;
    }

    await prisma.user.update({
      where: { id: userId },
      data: { pinSalt, keyIv: iv, encryptedPrivateKey },
    });
    await syncPinSecret(userId, pinSalt, verifier, wrapSecret);

    res.status(200).json({ message: 'PIN migré' });
  } catch (error) {
    console.error('Erreur dans /me/pin/migrate:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

router.post('/me/pin/unlock', validateRequest(validators.pinUnlockSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { verifier: submittedVerifier } = req.body;

    const record = await prisma.userPinSecret.findUnique({ where: { userId } });
    if (!record) {
      res.status(404).json({ error: 'No v3 PIN configured for this account' });
      return;
    }

    // 1. Vérifier le verrou AVANT de toucher au verifier — ne compare rien,
    // n'incrémente rien pendant un lockout (évite un oracle de timing et
    // évite qu'une bonne réponse soit "gaspillée" silencieusement pendant la
    // fenêtre de verrouillage).
    if (record.lockedUntil && record.lockedUntil > new Date()) {
      const retryAfterSeconds = Math.ceil((record.lockedUntil.getTime() - Date.now()) / 1000);
      res.status(429).json({ error: 'Locked', retryAfterSeconds });
      return;
    }

    // 2. Comparaison à temps constant (même helper que l'auth webhook).
    const isMatch = safeEquals(record.verifier, submittedVerifier);

    if (!isMatch) {
      const failedAttempts = record.failedAttempts + 1;
      const lockedUntil = computeLockout(failedAttempts);

      await prisma.userPinSecret.update({
        where: { userId },
        data: { failedAttempts, lockedUntil, lastFailedAt: new Date() },
      });

      if (failedAttempts >= ALERT_THRESHOLD && !record.alertedAt) {
        await prisma.userPinSecret.update({ where: { userId }, data: { alertedAt: new Date() } }).catch(() => {});
        sendPinLockoutAlert(userId).catch(() => {});
      }

      if (lockedUntil) {
        const retryAfterSeconds = Math.ceil((lockedUntil.getTime() - Date.now()) / 1000);
        res.status(429).json({ error: 'Locked', retryAfterSeconds });
      } else {
        res.status(422).json({ error: 'Invalid PIN', attemptsRemaining: Math.max(0, FREE_ATTEMPTS - failedAttempts) });
      }
      return;
    }

    // 3. Succès : remettre les compteurs à zéro, renvoyer wrapSecret.
    await prisma.userPinSecret.update({
      where: { userId },
      data: { failedAttempts: 0, lockedUntil: null, lastFailedAt: null, alertedAt: null },
    });
    res.status(200).json({ wrapSecret: record.wrapSecret });

  }
  catch (error) {
    console.error("Erreur dans /me/pin/unlock:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


// Seuls ces attributs Keycloak sont pilotables par l'utilisateur lui-même.
// `z.record()` contraint le type des VALEURS, jamais l'ensemble des CLÉS : sans
// cette borne, n'importe quel attribut du realm était inscriptible sur son
// propre compte via le client admin de l'API. Dès qu'un protocol mapper
// « User Attribute -> claim » existe (motif courant pour department, tenant,
// tier, plan), c'est un chemin d'escalade — y compris vers les autres services
// qui consomment les tokens du même realm (audit P12).
//
// L'atténuation par le User Profile du realm, qui supprime silencieusement les
// attributs non déclarés, est externe au code et peut changer : on ne s'y fie
// pas. Les préférences applicatives passent de toute façon par
// /api/users/me/settings (User.data.settings), pas par cette route.
const ALLOWED_KC_ATTRIBUTES = ['locale', 'phoneNumber', 'timezone'] as const;

const attributeSchema = z
  .record(z.string(), z.union([z.string().max(256), z.array(z.string().max(256)).max(10)]))
  .refine(
    obj => Object.keys(obj).every(k => (ALLOWED_KC_ATTRIBUTES as readonly string[]).includes(k)),
    { message: 'Attribut non autorisé' }
  );

// POST /api/users/me/update-attr - update keycloak attributs
router.post('/me/update-attr', async (req: Request, res: Response): Promise<void> => {

  const userId = req.user!.sub;
  const { attributs } = req.body;

  try {

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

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

    // Logique partagée avec l'outil `list_recent_dms` de l'agent (messagesService.ts, L15f).
    const recentInteractions = await listRecentDms(userId);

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
    const requesterId = req.user!.sub;

    const response = await getUserProfile(userId, { withProfile: userId === requesterId });

    if (!response) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // Un utilisateur peut toujours voir son propre profil. Sinon, email/poste/
    // description/préférences ne sont renvoyés que s'il partage réellement une
    // organisation avec la cible — sans ce contrôle, n'importe quel utilisateur
    // authentifié pouvait énumérer les infos personnelles de toute la plateforme
    // (cf. audit HIGH-B).
    if (userId !== requesterId) {
      const sharedOrgs = await prisma.orgMember.findMany({
        where: {
          userId: requesterId,
          organization: { members: { some: { userId } } },
        },
        select: { organizationId: true },
      });

      if (sharedOrgs.length === 0) {
        res.json({
          id: response.id,
          name: response.name,
          pseudo: response.pseudo,
          avatarUrl: response.avatarUrl,
        });
        return;
      }

      // Seulement les blocs visibles dans une org commune aux deux.
      const stored = await prisma.user.findUnique({ where: { id: userId }, select: { profile: true, job: true } });
      const visible = profileForOrgs(parseStoredProfile(stored?.profile, stored?.job), sharedOrgs.map(o => o.organizationId));
      res.json({ ...response, profile: visible, job: profileHeadline(visible) ?? undefined });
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



// PATCH /api/users/me/signKey - Update current user's identity signing key (FC4 §2).
// Pas de restriction d'immutabilité : à la différence du PIN, la confiance
// sur cette clé est portée côté client par keyTrust.ts (TOFU + alerte sur
// changement), pas par le serveur — qui n'est jamais en position de la
// valider de toute façon.
router.patch('/me/signKey', validateRequest(validators.updateUserSignKeySchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { publicSignKey, encryptedSignPrivateKey, signKeyIv } = req.body;

    await prisma.user.update({
      where: { id: userId },
      data: {
        publicSignKey,
        ...(encryptedSignPrivateKey !== undefined ? { encryptedSignPrivateKey } : {}),
        ...(signKeyIv !== undefined ? { signKeyIv } : {}),
      },
    });

    res.status(200).json({ publicSignKey });

  } catch (error) {
    console.error('Erreur dans /me/signKey:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/users/me - Update current user
router.patch('/me', validateRequest(validators.updateUserSchema), async (req: Request, res: Response): Promise<void> => {
    
  try {

      const userId = req.user!.sub;
      const { name, avatarUrl, job, profile, description, notificationPreferences } = req.body;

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

      const userOrgs = await prisma.orgMember.findMany({
        where: { userId: user.id },
        select: { organizationId: true }
      });

      // Le titre `job` suit le poste principal des blocs visibles partout :
      // un poste réservé à une org n'a pas à fuiter dans les messages privés.
      let profileUpdate: { profile: string; job: string | null } | null = null;
      if (profile) {
        const clean = sanitizeProfile(profile, userOrgs.map(o => o.organizationId));
        profileUpdate = {
          profile: JSON.stringify(clean),
          job: profileHeadline(profileForOrg(clean, null)),
        };
      }

      user = await prisma.user.update({
        where: { id: user.id },
        data: { 
          ...(name && { name }), 
          ...(avatarUrl && { avatarUrl }), 
          // Anciens clients : `job` seul n'écrase pas un profil déjà composé.
          ...(job !== undefined && !profileUpdate && !user.profile && { job }),
          ...(profileUpdate ?? {}),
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
        profile: parseStoredProfile(user.profile, user.job),
        description: user.description || undefined,
        publicKey: user.publicKey || undefined,
        notificationPreferences: user.notificationPreferences || undefined,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };

      // Emit WS event to all orgs the user is part of — profil filtré par
      // org : chaque salle ne reçoit que les blocs qui lui sont destinés.
      const updated = user;
      userOrgs.forEach(org => {
        io.to(`org:${org.organizationId}`).emit('user-data-updated', {
          userId: updated.id,
          data: {
            name: updated.name,
            avatarUrl: updated.avatarUrl,
            description: updated.description,
            ...publicProfileFields(updated, org.organizationId),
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



// PATCH /api/users/me/name - Update current user's first/last name in Keycloak
//
// Le nom affiché (`User.name` en base) est recalculé et écrasé à partir de
// Keycloak à chaque appel à getUserProfile() (cf. utils/getUserProfile.ts) :
// modifier uniquement la colonne locale ne "tiendrait" donc pas. Keycloak est
// la source de vérité pour firstName/lastName, il faut donc passer par
// l'Admin API.
router.patch('/me/name', validateRequest(validators.updateUserNameSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { firstName, lastName } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const kcAdminClient = await getAdminClient();
    const kcUser = await kcAdminClient.users.findOne({ id: userId });

    if (!kcUser) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    await kcAdminClient.users.update({ id: userId }, { firstName, lastName });

    const fullName = `${firstName} ${lastName}`.trim();

    const user = await prisma.user.update({
      where: { id: userId },
      data: { name: fullName },
    });

    const response: User = {
      id: user.id,
      email: user.email,
      name: user.name,
      job: user.job || undefined,
      description: user.description || undefined,
      publicKey: user.publicKey || undefined,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };

    const userOrgs = await prisma.orgMember.findMany({
      where: { userId: user.id },
      select: { organizationId: true }
    });

    userOrgs.forEach(org => {
      io.to(`org:${org.organizationId}`).emit('user-data-updated', {
        userId: user.id,
        data: { name: user.name }
      });
    });

    res.json(response);

  }
  catch (error) {
    console.error("Erreur dans /me/name:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/users/me/email - Change the current user's email address
//
// Keycloak reste la source de vérité (getUserProfile() réécrit User.email
// depuis lui à chaque appel), mais l'utilisateur ne le voit jamais : on écrit
// via l'Admin API puis on répercute en base — même schéma que /me/name.
//
// Pas de double opt-in sur la nouvelle adresse (choix produit) : le
// changement est immédiat. Deux conséquences assumées, d'où le code plus bas :
//   - `emailVerified` repasse à false, pour ne pas affirmer à Keycloak qu'une
//     adresse jamais confirmée l'a été (elle le redeviendra via le parcours
//     de vérification si on en ajoute un) ;
//   - l'ANCIENNE adresse reçoit une alerte, seul signal restant si la session
//     de l'utilisateur a été détournée — l'e-mail étant l'identifiant de
//     connexion et le canal de réinitialisation du mot de passe.
router.patch('/me/email', validateRequest(validators.updateUserEmailSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { email } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const kcAdminClient = await getAdminClient();
    const kcUser = await kcAdminClient.users.findOne({ id: userId });

    if (!kcUser) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    const previousEmail = kcUser.email || '';

    // Sortie silencieuse plutôt qu'une écriture Keycloak + un e-mail d'alerte
    // pour un enregistrement qui ne change rien (le front renvoie le champ
    // tel quel dès que l'utilisateur touche au poste ou à la description).
    if (previousEmail.toLowerCase() === email) {
      res.status(200).json(await getUserProfile(userId, { withProfile: true }));
      return;
    }

    // Collision détectée ici pour rendre un 409 lisible : Keycloak refuserait
    // de toute façon, mais avec un 500 opaque côté client.
    const existing = await kcAdminClient.users.find({ email, exact: true });
    if (existing.some(u => u.id !== userId)) {
      res.status(409).json({ error: 'Cette adresse e-mail est déjà utilisée par un autre compte.' });
      return;
    }

    // Le realm est en `registrationEmailAsUsername` : username == email pour
    // tous les comptes. Déplacer la seule adresse laisserait le username sur
    // l'ancienne — donc `User.pseudo` en base (getUserProfile() le recopie
    // depuis username) et, pour un compte sans prénom/nom, le nom affiché.
    // La condition garde le cas d'un realm à usernames distincts, où il ne
    // faut surtout pas les réécrire.
    const usernameFollowsEmail = !!kcUser.username
      && kcUser.username.toLowerCase() === previousEmail.toLowerCase();

    try {
      await kcAdminClient.users.update(
        { id: userId },
        {
          email,
          emailVerified: false,
          ...(usernameFollowsEmail && { username: email }),
        }
      );
    } catch (updateError: any) {
      // Le realm peut refuser pour ses propres raisons (unicité gagnée par une
      // requête concurrente, format, politique) — les masquer derrière un 500
      // priverait l'utilisateur du motif.
      const kcMessage = updateError?.response?.data?.errorMessage;
      res.status(400).json({ error: kcMessage || "Cette adresse e-mail a été refusée." });
      return;
    }

    // Keycloak a accepté : la base peut suivre. Un échec ici ne doit pas faire
    // remonter un 500 sur un changement déjà appliqué côté identité — même
    // arbitrage que DELETE /me. `pseudo` étant @unique, une ligne locale
    // périmée portant déjà cette valeur suffirait à faire échouer l'écriture ;
    // le prochain getUserProfile() réaligne de toute façon depuis Keycloak.
    try {
      // `pseudo` n'est jamais réécrit avec l'e-mail ici : getUserProfile()
      // applique déjà la même règle (username == email => pseudo non exposé),
      // l'écrire directement en base la contournerait (audit QA16).
      await prisma.user.update({
        where: { id: userId },
        data: { email },
      });
    } catch (dbError) {
      console.error(`[users/me/email] Email changé côté Keycloak pour ${userId} mais échec de la mise à jour locale:`, dbError);
    }

    // Fire-and-forget : l'alerte ne doit pas faire échouer un changement déjà
    // appliqué des deux côtés.
    if (previousEmail) {
      sendEmail({
        to: previousEmail,
        ...buildEmailChangedEmail(email),
      }).catch(err => console.error('[users/me/email] Alerte à l\'ancienne adresse non envoyée:', err));
    }

    res.status(200).json(await getUserProfile(userId, { withProfile: true }));

  }
  catch (error) {
    console.error("Erreur dans PATCH /me/email:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/users/me/password - Change current user's password (self-service, via Keycloak)
router.post('/me/password', validateRequest(validators.changePasswordSchema), async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;
    const { currentPassword, newPassword } = req.body;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const kcAdminClient = await getAdminClient();
    const kcUser = await kcAdminClient.users.findOne({ id: userId });

    if (!kcUser || !kcUser.username) {
      res.status(404).json({ error: 'User not found' });
      return;
    }

    // On vérifie le mot de passe actuel via un grant "password" auprès de
    // Keycloak plutôt que de faire confiance au seul token déjà en main :
    // un token d'accès volé/rejoué ne doit pas suffire à changer le mot de passe.
    const isCurrentPasswordValid = await verifyUserPassword(kcUser.username, currentPassword);

    if (!isCurrentPasswordValid) {
      res.status(400).json({ error: 'Mot de passe actuel incorrect' });
      return;
    }

    try {
      await kcAdminClient.users.resetPassword({
        id: userId,
        credential: {
          type: 'password',
          value: newPassword,
          temporary: false,
        },
      });
    } catch (resetError: any) {
      // Keycloak refuse ici surtout à cause de la politique de mot de passe du
      // realm (longueur, historique, complexité...) — un 500 générique
      // masquerait cette raison à l'utilisateur.
      const kcMessage = resetError?.response?.data?.errorMessage;
      res.status(400).json({ error: kcMessage || 'Le nouveau mot de passe ne respecte pas la politique de sécurité du realm.' });
      return;
    }

    // Invalide les autres sessions actives (SSO) maintenant que le mot de
    // passe a changé ; le frontend force ensuite une reconnexion locale.
    try {
      await kcAdminClient.users.logout({ id: userId });
    } catch (logoutError) {
      console.error('[users/me/password] Erreur lors de la révocation des sessions Keycloak:', logoutError);
    }

    res.status(200).json({ success: true });

  }
  catch (error) {
    console.error("Erreur dans /me/password:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/users/me/deletion - Ce que la suppression du compte bloquerait ou
// entraînerait (page /deletemyaccount de synco_app).
router.get('/me/deletion', async (req: Request, res: Response): Promise<void> => {
  try {
    res.status(200).json(await getDeletionPreview(prisma, req.user!.sub));
  } catch (error) {
    console.error('Erreur dans GET /me/deletion:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

const deleteAccountSchema = z.object({ password: z.string().min(1).max(512) });
// DELETE /api/users/me - Suppression du compte par son titulaire : identité
// Keycloak et données personnelles ; les contenus d'organisation restent
// (voir privacy/accountDeletion.ts).
router.delete('/me', async (req: Request, res: Response): Promise<void> => {

  try {

    const userId = req.user!.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const parsed = deleteAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Mot de passe requis pour supprimer le compte.' });
      return;
    }

    // Service unique d'effacement (R2, privacy/accountDeletion.ts). Keycloak d'abord, obligatoire :
    // c'est lui qui rend le compte inutilisable ; s'il échoue, rien n'est effacé (500).
    const deps = await defaultAccountDeletionDeps();
    const refusal = await accountDeletionRefusal(deps.db, userId);
    if (refusal === 'super_admin') {
      res.status(403).json({ error: 'Le super-administrateur ne peut pas supprimer son propre compte.' });
      return;
    }
    if (refusal === 'org_owner') {
      res.status(409).json({
        error: 'Vous êtes propriétaire d\'au moins une organisation. Transférez-en la propriété ou supprimez-la avant de supprimer votre compte.'
      });
      return;
    }

    // Même exigence que le changement de mot de passe : un jeton d'accès
    // volé ou rejoué ne doit pas suffire à détruire le compte.
    const kcAdminClient = await getAdminClient();
    const kcUser = await kcAdminClient.users.findOne({ id: userId });
    if (!kcUser?.username || !(await verifyUserPassword(kcUser.username, parsed.data.password))) {
      res.status(400).json({ error: 'Mot de passe incorrect.' });
      return;
    }

    try {
      await deleteAccount(userId, { identity: 'required' }, deps);
    } catch (dbError) {
      if (dbError instanceof AccountDeletionRefused) {
        res.status(409).json({ error: 'Suppression impossible pour le moment.' });
        return;
      }
      if (dbError instanceof IdentityDeletionFailed) throw dbError.cause;
      // Identité supprimée mais nettoyage incomplet (étape externe ou transaction en échec) : la
      // tombstone et la ligne locale restent, la tâche `privacy.tombstoneReplay` termine le travail.
      // Pas de 200 silencieux : l'appelant sait que l'effacement n'est pas encore achevé.
      console.error(`[users/me] Compte Keycloak ${userId} supprimé mais nettoyage local incomplet:`, dbError);
      res.status(500).json({
        error: 'Votre compte est désactivé, mais son effacement complet n\'est pas terminé. Il sera achevé automatiquement.',
        code: 'deletion_incomplete',
      });
      return;
    }

    res.status(200).json({ success: true });

  }
  catch (error) {
    console.error("Erreur dans DELETE /me:", error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

export default router;

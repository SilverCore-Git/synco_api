import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import {
  LINK_REQUEST_TTL_MS, MAX_DEVICES, MAX_OPEN_LINK_REQUESTS,
  V5_REQUIRED, canonicalJwkString, checkIdentityGeneration, isV4Account, lockAccountRow, notifyDeviceEvent, verifyDeviceCertificate,
  verifyActionProof, verifyIdentityTransition, verifyPinProof, verifyPredecessorList, verifyPreparedDeviceKey, type PredecessorList, type ProofAction,
  publicTransitionSelect,
} from '@/services/e2eeV4Service.js';
import { canonicalDeviceKey, canonicalEncryptionKey, canonicalIdentitySignKey, v5Enabled } from '@/utils/identitySig.js';
import { migrationOpen } from '@/utils/e2eeMigration.js';
import { io } from '@/websocket/ws.js';
import { consumeVerifiedPinReset, sendPinResetDoneNotice } from '@/services/pinSecurityService.js';
import { resetKeyRequestsData } from '@/services/threadKeyRequestService.js';
import {
  PinRecoveryError, beginPinRecovery, commitPinRecovery, evaluatePinRecovery, pinRecoveryStatus, verifyPinRecovery,
} from '@/services/pinRecoveryService.js';

/**
 * E2EE v4 (multi-appareil) — doc/securite/13-e2ee-v4-multi-appareil.md (synco_app).
 *
 * Le serveur ne reçoit et ne sert que des clés publiques et des enveloppes chiffrées qu'il ne peut
 * pas ouvrir : aucune de ces routes ne manipule un secret, un PIN ou un vérificateur testable hors
 * ligne. Toutes agissent exclusivement sur le compte authentifié (req.user.sub).
 */
const router = Router();

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

/**
 * Écriture destructrice de l'état chiffré : exige la preuve de possession de l'identité (audit
 * V4A1). Une session Keycloak volée ne suffit plus à écraser enveloppes, récupération ou liaisons.
 */
async function requireProof(req: Request, res: Response, action: ProofAction): Promise<boolean> {
  if (await verifyActionProof(req.user!.sub, action, req.body)) return true;
  res.status(403).json({ error: "Preuve de possession de l'identité absente ou invalide.", reason: 'identity_proof_required' });
  return false;
}

/** Date d'entrée en v5 (User.e2eeV5At) d'une identité qui remplace celle du compte ; null pour une identité v4. */
const v5Since = (publicSignKey: string): Date | null => (canonicalIdentitySignKey(publicSignKey)?.generation === 'v5' ? new Date() : null);

async function loadAccount(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { pinSalt: true, publicKey: true, publicSignKey: true },
  });
}

// POST /api/e2ee/v4/init — crée l'état v4 d'un compte neuf, ou migre un compte v3 (preuve du PIN exigée)
// ou v2 (PIN long, entièrement côté client : preuve de possession de l'identité, faute de vérificateur sur le serveur).
router.post('/init', validateRequest(validators.v4InitSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const { device, identity, recoveryEnvelope, verifier } = req.body;

    const account = await loadAccount(userId);
    if (!account) { res.status(404).json({ error: 'Utilisateur introuvable.' }); return; }
    if (isV4Account(account.pinSalt)) { res.status(409).json({ error: 'Ce compte utilise déjà le chiffrement v4.' }); return; }

    if (account.publicKey) {
      // Migration : la paire d'identité ne change pas, seul son enveloppe.
      if (account.pinSalt?.startsWith('v2:')) {
        if (!(await requireProof(req, res, 'init'))) return;
      } else {
        if (!account.pinSalt?.startsWith('v3:')) {
          res.status(409).json({ error: "Migrez d'abord ce compte vers le schéma de PIN v3." });
          return;
        }
        if (!verifier) { res.status(400).json({ error: 'Preuve du PIN requise pour migrer.' }); return; }
        const proof = await verifyPinProof(userId, verifier);
        if (!proof.ok) { res.status(proof.status).json(proof.body); return; }
      }

      if (canonicalJwkString(identity.publicKey) !== canonicalJwkString(account.publicKey)) {
        res.status(409).json({ error: "La clé publique d'identité ne peut pas changer lors de la migration." });
        return;
      }
      if (account.publicSignKey && canonicalJwkString(identity.publicSignKey) !== canonicalJwkString(account.publicSignKey)) {
        res.status(409).json({ error: "La clé publique de signature ne peut pas changer lors de la migration." });
        return;
      }
    }

    // Compte neuf : identité neuve (v5 obligatoire une fois ouverte, D36). Migration : mêmes clés.
    const generationError = checkIdentityGeneration(identity.publicKey, identity.publicSignKey, { fresh: !account.publicKey });
    if (generationError) { res.status(generationError.status).json(generationError.body); return; }

    // L'appareil doit être certifié par l'identité du compte (celle qui sera enregistrée).
    if (!(await verifyDeviceCertificate(identity.publicSignKey, device.certificate, userId, device))) {
      res.status(400).json({ error: "Certificat d'appareil invalide." });
      return;
    }

    await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          pinSalt: 'v4:',
          publicKey: identity.publicKey,
          publicSignKey: identity.publicSignKey,
          encryptedPrivateKey: identity.encryptedPrivateKey,
          keyIv: identity.keyIv,
          encryptedSignPrivateKey: identity.encryptedSignPrivateKey,
          signKeyIv: identity.signKeyIv,
          e2eeV5At: v5Since(identity.publicSignKey),
        },
      }),
      prisma.userDevice.create({
        data: { id: device.id, userId, name: device.name, platform: device.platform, devicePublicKey: device.publicKey, certificate: device.certificate, deviceEnvelope: device.envelope, lastUsedAt: new Date() },
      }),
      ...(recoveryEnvelope
        ? [prisma.accountRecovery.upsert({ where: { userId }, create: { userId, recoveryEnvelope }, update: { recoveryEnvelope } })]
        : []),
      // Plus aucun vérificateur de PIN côté serveur : c'est le but de la v4.
      prisma.userPinSecret.deleteMany({ where: { userId } }),
      prisma.pinResetRequest.deleteMany({ where: { userId } }),
    ]);

    res.status(201).json({ message: 'E2EE v4 activé' });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: 'Appareil déjà enregistré.' }); return; }
    console.error('Erreur dans /e2ee/v4/init:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/e2ee/v4/devices — appareils du compte (clés publiques seulement).
router.get('/devices', async (req: Request, res: Response): Promise<void> => {
  try {
    const devices = await prisma.userDevice.findMany({
      where: { userId: req.user!.sub },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, platform: true, devicePublicKey: true, certificate: true, createdAt: true, lastUsedAt: true, pqPublicKey: true, pqCertificate: true },
    });
    // `prepared` (D45) : clé ML-KEM qu'un appareil v4 a préparée pour la migration, avec son certificat.
    res.json(devices.map(({ devicePublicKey, pqPublicKey, pqCertificate, ...d }) => ({
      ...d, publicKey: devicePublicKey, prepared: pqPublicKey && pqCertificate ? { publicKey: pqPublicKey, certificate: pqCertificate } : null,
    })));
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/devices:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/e2ee/v4/devices/:id/envelope — enveloppe d'un appareil du compte (inutilisable sans sa clé privée).
router.get('/devices/:id/envelope', async (req: Request, res: Response): Promise<void> => {
  try {
    const device = await prisma.userDevice.findFirst({
      where: { id: String(req.params.id), userId: req.user!.sub },
      select: { id: true, deviceEnvelope: true, devicePublicKey: true, certificate: true },
    });
    if (!device) { res.status(404).json({ error: 'Appareil introuvable.' }); return; }
    await prisma.userDevice.update({ where: { id: device.id }, data: { lastUsedAt: new Date() } });
    res.json({ envelope: device.deviceEnvelope, publicKey: device.devicePublicKey, certificate: device.certificate });
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/devices/:id/envelope:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PATCH /api/e2ee/v4/devices/:id — renommer.
router.patch('/devices/:id', validateRequest(validators.v4RenameDeviceSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const { count } = await prisma.userDevice.updateMany({
      where: { id: String(req.params.id), userId: req.user!.sub },
      data: { name: req.body.name },
    });
    if (count === 0) { res.status(404).json({ error: 'Appareil introuvable.' }); return; }
    res.json({ message: 'Appareil renommé' });
  } catch (error) {
    console.error('Erreur dans PATCH /e2ee/v4/devices/:id:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/e2ee/v4/devices — enregistre un nouvel appareil (liaison, ou récupération par clé de récupération).
router.post('/devices', validateRequest(validators.v4AddDeviceSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const { device, linkRequestId } = req.body;

    const account = await loadAccount(userId);
    if (!isV4Account(account?.pinSalt)) { res.status(409).json({ error: "Ce compte n'utilise pas le chiffrement v4." }); return; }

    // Seule l'identité du compte peut certifier un appareil : une session Keycloak volée ne suffit pas.
    if (!account?.publicSignKey || !(await verifyDeviceCertificate(account.publicSignKey, device.certificate, userId, device))) {
      res.status(400).json({ error: "Certificat d'appareil invalide." });
      return;
    }

    if ((await prisma.userDevice.count({ where: { userId } })) >= MAX_DEVICES) {
      res.status(409).json({ error: `Nombre maximal d'appareils atteint (${MAX_DEVICES}).` });
      return;
    }

    if (linkRequestId) {
      const link = await prisma.deviceLinkRequest.findFirst({ where: { id: linkRequestId, userId } });
      if (!link || link.expiresAt < new Date() || !link.envelope) {
        res.status(409).json({ error: 'Demande de liaison introuvable, expirée ou pas encore validée.' });
        return;
      }
    }

    await prisma.$transaction([
      prisma.userDevice.create({
        data: { id: device.id, userId, name: device.name, platform: device.platform, devicePublicKey: device.publicKey, certificate: device.certificate, deviceEnvelope: device.envelope, lastUsedAt: new Date() },
      }),
      // Usage unique : la demande disparaît dès qu'elle a servi.
      ...(linkRequestId ? [prisma.deviceLinkRequest.deleteMany({ where: { id: linkRequestId, userId } })] : []),
    ]);

    notifyDeviceEvent(userId, 'added', device.name).catch(() => {});
    res.status(201).json({ message: 'Appareil ajouté' });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: 'Appareil déjà enregistré.' }); return; }
    console.error('Erreur dans POST /e2ee/v4/devices:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/e2ee/v4/rotate — nouvelle clé de compte : retire éventuellement un appareil, réenveloppe
// l'identité et fournit une enveloppe pour CHAQUE appareil restant, en une seule transaction.
router.post('/rotate', validateRequest(validators.v4RotateSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    if (!(await requireProof(req, res, 'rotate'))) return;
    const { removeDeviceId, removeDeviceIds, identity, recoveryEnvelope, pinRecoveryEnvelope, identityArchive, envelopes } = req.body as {
      identityArchive?: string;
      removeDeviceId?: string;
      removeDeviceIds?: string[];
      identity: { encryptedPrivateKey: string; keyIv: string; encryptedSignPrivateKey: string; signKeyIv: string };
      recoveryEnvelope?: string;
      pinRecoveryEnvelope?: string;
      envelopes: Array<{ deviceId: string; envelope: string }>;
    };
    const toRemove = [...new Set([...(removeDeviceIds ?? []), ...(removeDeviceId ? [removeDeviceId] : [])])];

    const result = await prisma.$transaction(async (tx) => {
      // Preuve revérifiée sous le verrou : une autre rotation a pu passer depuis le premier contrôle, et ce corps
      // réenveloppe alors une clé de compte et une identité périmées. Le client relit l'état et recommence.
      await lockAccountRow(tx, userId);
      if (!(await verifyActionProof(userId, 'rotate', req.body, tx))) return { status: 409, error: 'Une autre rotation a eu lieu entre-temps.' };
      const account = await tx.user.findUnique({ where: { id: userId }, select: { pinSalt: true } });
      if (!isV4Account(account?.pinSalt)) return { status: 409, error: "Ce compte n'utilise pas le chiffrement v4." };

      const active = await tx.userDevice.findMany({ where: { userId }, select: { id: true, name: true } });
      const removed = active.filter((d) => toRemove.includes(d.id));
      if (removed.length !== toRemove.length) return { status: 404, error: 'Appareil introuvable.' };

      const remaining = active.filter((d) => !toRemove.includes(d.id)).map((d) => d.id).sort();
      const provided = envelopes.map((e) => e.deviceId).sort();
      if (provided.length !== remaining.length || provided.some((id, i) => id !== remaining[i])) {
        // Un appareil ajouté entre-temps, ou une enveloppe manquante : le client doit recommencer.
        return { status: 409, error: 'Les enveloppes ne couvrent pas exactement les appareils actifs.', activeDeviceIds: remaining };
      }

      // Si une clé de récupération existe, elle enveloppait l'ancienne AK : sans nouvelle enveloppe
      // elle cesserait d'ouvrir l'identité.
      const hasRecovery = !!(await tx.accountRecovery.findUnique({ where: { userId }, select: { userId: true } }));
      if (hasRecovery && !recoveryEnvelope) return { status: 400, error: 'Une nouvelle enveloppe de récupération est requise.' };

      // L'archive d'identité était scellée par l'ancienne AK : sans nouvelle version, elle deviendrait illisible.
      const archived = await tx.user.findUnique({ where: { id: userId }, select: { identityArchive: true } });
      if (archived?.identityArchive && !identityArchive) return { status: 400, error: "Une nouvelle archive d'identité est requise." };

      await tx.user.update({
        where: { id: userId },
        data: {
          encryptedPrivateKey: identity.encryptedPrivateKey,
          keyIv: identity.keyIv,
          encryptedSignPrivateKey: identity.encryptedSignPrivateKey,
          signKeyIv: identity.signKeyIv,
          ...(archived?.identityArchive && identityArchive ? { identityArchive } : {}),
        },
      });
      for (const e of envelopes) {
        await tx.userDevice.update({ where: { id: e.deviceId }, data: { deviceEnvelope: e.envelope } });
      }
      if (recoveryEnvelope && hasRecovery) await tx.accountRecovery.update({ where: { userId }, data: { recoveryEnvelope } });
      const pinRecovery = await tx.pinRecovery.findUnique({ where: { userId }, select: { envelope: true } });
      let pinRecoveryDisabled = false;
      if (pinRecovery?.envelope) {
        if (pinRecoveryEnvelope) await tx.pinRecovery.update({ where: { userId }, data: { envelope: pinRecoveryEnvelope } });
        else { await tx.pinRecovery.delete({ where: { userId } }); pinRecoveryDisabled = true; }
      }
      if (removed.length) await tx.userDevice.deleteMany({ where: { userId, id: { in: removed.map((d) => d.id) } } });
      // Clés de messages des appareils retirés : révoquées, jamais supprimées (D28).
      if (removed.length) {
        await tx.messageKeyCertificate.updateMany({ where: { userId, deviceId: { in: removed.map((d) => d.id) }, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      // Les liaisons en cours portaient l'ancienne AK.
      await tx.deviceLinkRequest.deleteMany({ where: { userId } });
      return { status: 200, removedNames: removed.map((d) => d.name), pinRecoveryDisabled };
    });

    if (result.status !== 200) {
      const { status, ...body } = result as { status: number } & Record<string, unknown>;
      res.status(status).json(body);
      return;
    }
    for (const name of result.removedNames ?? []) notifyDeviceEvent(userId, 'removed', name).catch(() => {});
    if (result.pinRecoveryDisabled) notifyDeviceEvent(userId, 'pin-recovery-disabled').catch(() => {});
    res.json({ message: 'Clé de compte renouvelée', pinRecoveryDisabled: !!result.pinRecoveryDisabled });
  } catch (error) {
    console.error('Erreur dans POST /e2ee/v4/rotate:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/e2ee/v4/reset — dernier recours d'un compte v4 qui n'a plus ni appareil ni clé de
// récupération : nouvelle identité, premier appareil, l'historique devient illisible. Exige le code
// reçu par e-mail (même garde-fou que /me/resetE2EE). Tous les appareils et la récupération
// précédents disparaissent : ils enveloppaient l'ancienne AK.
router.post('/reset', validateRequest(validators.v4ResetSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const { device, identity, recoveryEnvelope } = req.body;

    const account = await loadAccount(userId);
    if (!account) { res.status(404).json({ error: 'Utilisateur introuvable.' }); return; }
    // D6 : un compte v3 (ou plus ancien) qui a oublié son PIN se réinitialise ici, en v5 seulement.
    const fromPin = !isV4Account(account.pinSalt);
    if (fromPin && (!account.publicKey || canonicalEncryptionKey(identity.publicKey)?.generation !== 'v5')) {
      res.status(409).json({ error: "Ce compte n'utilise pas le chiffrement v4." });
      return;
    }

    const generationError = checkIdentityGeneration(identity.publicKey, identity.publicSignKey, { fresh: true });
    if (generationError) { res.status(generationError.status).json(generationError.body); return; }

    if (!(await verifyDeviceCertificate(identity.publicSignKey, device.certificate, userId, device))) {
      res.status(400).json({ error: "Certificat d'appareil invalide." });
      return;
    }
    if (!(await consumeVerifiedPinReset(userId))) {
      res.status(403).json({ error: 'Validation par email requise avant de réinitialiser le chiffrement.', reason: 'email_validation_required' });
      return;
    }

    // Salons dont la copie va disparaître : une demande de clé chacun, servie par un autre membre qui a
    // vérifié la nouvelle clé publique (threadKeyRequestService.ts).
    const lostThreads = (await prisma.threadKey.findMany({ where: { userId }, select: { threadId: true } })).map((k) => k.threadId);
    await prisma.$transaction([
      prisma.threadKey.deleteMany({ where: { userId } }),
      resetKeyRequestsData(userId, lostThreads),
      // Copies de clé d'espace que la nouvelle identité ne peut pas ouvrir : retirées, un autre détenteur en redonne une
      // (GET /spaces/:id/key/missing). Gardée s'il n'y a pas d'autre détenteur, sinon une nouvelle clé v1 remplacerait celle-ci.
      prisma.workspaceKey.deleteMany({ where: { userId, workspace: { workspaceKeys: { some: { userId: { not: userId } } } } } }),
      prisma.userDevice.deleteMany({ where: { userId } }),
      // Nouvelle identité : les clés de messages certifiées par l'ancienne sont révoquées (D28).
      prisma.messageKeyCertificate.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } }),
      prisma.accountRecovery.deleteMany({ where: { userId } }),
      prisma.pinRecovery.deleteMany({ where: { userId } }),
      prisma.deviceLinkRequest.deleteMany({ where: { userId } }),
      prisma.user.update({
        where: { id: userId },
        data: {
          ...(fromPin ? { pinSalt: 'v4:' } : {}),
          publicKey: identity.publicKey,
          publicSignKey: identity.publicSignKey,
          encryptedPrivateKey: identity.encryptedPrivateKey,
          keyIv: identity.keyIv,
          encryptedSignPrivateKey: identity.encryptedSignPrivateKey,
          signKeyIv: identity.signKeyIv,
          // Scellée par l'ancienne AK, perdue avec elle.
          identityArchive: null,
          e2eeV5At: v5Since(identity.publicSignKey),
          e2eeMigrationForcedAt: null,
        },
      }),
      // Ancien compte à PIN : plus aucun vérificateur côté serveur (comme /init).
      ...(fromPin ? [prisma.userPinSecret.deleteMany({ where: { userId } })] : []),
      prisma.userDevice.create({
        data: { id: device.id, userId, name: device.name, platform: device.platform, devicePublicKey: device.publicKey, certificate: device.certificate, deviceEnvelope: device.envelope, lastUsedAt: new Date() },
      }),
      ...(recoveryEnvelope ? [prisma.accountRecovery.create({ data: { userId, recoveryEnvelope } })] : []),
    ]);

    sendPinResetDoneNotice(userId).catch(() => {});
    res.json({ message: 'Chiffrement réinitialisé. Vos anciens messages sont désormais illisibles.' });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: 'Appareil déjà enregistré.' }); return; }
    console.error('Erreur dans POST /e2ee/v4/reset:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- Rotation d'identité ------------------------------------------------------

// POST /api/e2ee/v4/rotate-identity — nouvelles clés d'identité, nouvelle AK : v4 → v5 (migration, une fois
// ouverte), v5 → v5, et v4 → v4 tant que la migration est fermée.
// La transition est signée par l'ANCIENNE clé de signature ; chaque appareil restant reçoit une
// enveloppe et un certificat signé par la NOUVELLE. Les anciennes clés privées RSA voyagent dans
// l'archive scellée par la nouvelle AK : l'historique reste lisible pour les appareils légitimes.
// Migration (D45) : chaque appareil gardé passe à la clé ML-KEM qu'il a préparée (`devices[].publicKey`).
router.post('/rotate-identity', validateRequest(validators.v4RotateIdentitySchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    if (!(await requireProof(req, res, 'rotate-identity'))) return;
    const { transition, identity, devices, removeDeviceIds, recoveryEnvelope, pinRecoveryEnvelope, identityArchive } = req.body as {
      transition: { seq: number; publicKey: string; publicSignKey: string; signature: string; predecessors?: PredecessorList };
      identity: { encryptedPrivateKey: string; keyIv: string; encryptedSignPrivateKey: string; signKeyIv: string };
      devices: Array<{ deviceId: string; publicKey?: string; envelope: string; certificate: string }>;
      removeDeviceIds?: string[];
      recoveryEnvelope?: string;
      pinRecoveryEnvelope?: string;
      identityArchive: string;
    };
    // Nouvelle paire d'une seule génération ; une paire v5 attend l'ouverture de la P2 (E2EE_V5).
    const newPub = canonicalEncryptionKey(transition.publicKey);
    const newSign = canonicalIdentitySignKey(transition.publicSignKey);
    if (!newPub || !newSign || newPub.generation !== newSign.generation) { res.status(400).json({ error: 'Clés publiques invalides.' }); return; }
    if (newSign.generation === 'v5' && !v5Enabled()) {
      res.status(409).json({ error: "Les identités v5 ne sont pas encore ouvertes sur ce serveur.", reason: 'v5_disabled' });
      return;
    }
    if (newSign.generation === 'v4' && migrationOpen()) { res.status(V5_REQUIRED.status).json(V5_REQUIRED.body); return; }
    const newPublicKey = newPub.canonical;
    const newPublicSignKey = newSign.canonical;
    const toRemove = [...new Set(removeDeviceIds ?? [])];

    const result = await prisma.$transaction(async (tx) => {
      // Preuve revérifiée sous le verrou : une autre rotation a pu passer depuis le premier contrôle, et ce corps
      // réenveloppe alors une clé de compte et une identité périmées. Le client relit l'état et recommence.
      await lockAccountRow(tx, userId);
      if (!(await verifyActionProof(userId, 'rotate-identity', req.body, tx))) return { status: 409, error: 'Une autre rotation a eu lieu entre-temps.' };
      const account = await tx.user.findUnique({ where: { id: userId }, select: { pinSalt: true, publicSignKey: true } });
      if (!isV4Account(account?.pinSalt) || !account?.publicSignKey) return { status: 409, error: "Ce compte n'utilise pas le chiffrement v4." };

      const migrating = canonicalIdentitySignKey(account.publicSignKey)?.generation === 'v4' && newSign.generation === 'v5';
      if (migrating && !migrationOpen()) return { status: 409, error: "La migration vers la v5 n'est pas ouverte.", reason: 'migration_closed' };

      const seq = await tx.identityTransition.count({ where: { userId } });
      if (transition.seq !== seq) return { status: 409, error: 'Une autre rotation a eu lieu entre-temps.' };
      // Seul un détenteur de l'identité actuelle peut la remplacer : une session Keycloak ne suffit pas.
      if (!(await verifyIdentityTransition(account.publicSignKey, userId, seq, newPublicKey, newPublicSignKey, transition.signature))) {
        return { status: 400, error: 'Transition d\'identité non signée par la clé actuelle.' };
      }
      if (transition.predecessors) {
        const past = await tx.identityTransition.findMany({ where: { userId }, orderBy: { seq: 'asc' }, select: { oldPublicSignKey: true } });
        const olds = [...past.map((t) => t.oldPublicSignKey), account.publicSignKey];
        if (!(await verifyPredecessorList(userId, newPublicSignKey, transition.predecessors, olds))) {
          return { status: 400, error: 'Liste des anciennes clés invalide.' };
        }
      }

      const active = await tx.userDevice.findMany({ where: { userId }, select: { id: true, name: true, platform: true, devicePublicKey: true, pqPublicKey: true, pqCertificate: true } });
      const removed = active.filter((d) => toRemove.includes(d.id));
      if (removed.length !== toRemove.length) return { status: 404, error: 'Appareil introuvable.' };
      const remaining = active.filter((d) => !toRemove.includes(d.id));
      const provided = devices.map((d) => d.deviceId).sort();
      const expected = remaining.map((d) => d.id).sort();
      if (provided.length !== expected.length || provided.some((id, i) => id !== expected[i])) {
        return { status: 409, error: 'Les enveloppes ne couvrent pas exactement les appareils actifs.', activeDeviceIds: expected };
      }
      const migratedKeys = new Map<string, string>();
      for (const d of devices) {
        const known = remaining.find((r) => r.id === d.deviceId)!;
        let publicKey = known.devicePublicKey;
        if (migrating) {
          // La clé doit être celle que CET appareil a publiée, certifiée par l'identité qui part.
          const prepared = known.pqPublicKey && known.pqCertificate
            && (await verifyPreparedDeviceKey(account.publicSignKey, known.pqCertificate, userId, { id: known.id, publicKey: known.pqPublicKey }))
            ? canonicalDeviceKey(known.pqPublicKey)!.canonical : null;
          if (!prepared || !d.publicKey || canonicalDeviceKey(d.publicKey)?.canonical !== prepared) {
            return { status: 409, error: "Un appareil n'a pas préparé sa clé.", reason: 'device_not_prepared', deviceId: known.id };
          }
          publicKey = prepared;
          migratedKeys.set(known.id, prepared);
        } else if (d.publicKey !== undefined) {
          return { status: 400, error: "La clé d'un appareil ne change qu'à la migration." };
        }
        const ok = await verifyDeviceCertificate(newPublicSignKey, d.certificate, userId, { id: known.id, platform: known.platform, publicKey });
        if (!ok) return { status: 400, error: "Certificat d'appareil invalide pour la nouvelle identité." };
      }

      const hasRecovery = !!(await tx.accountRecovery.findUnique({ where: { userId }, select: { userId: true } }));
      if (hasRecovery && !recoveryEnvelope) return { status: 400, error: 'Une nouvelle enveloppe de récupération est requise.' };

      await tx.user.update({
        where: { id: userId },
        data: {
          publicKey: newPublicKey,
          publicSignKey: newPublicSignKey,
          encryptedPrivateKey: identity.encryptedPrivateKey,
          keyIv: identity.keyIv,
          encryptedSignPrivateKey: identity.encryptedSignPrivateKey,
          signKeyIv: identity.signKeyIv,
          identityArchive,
          ...(migrating ? { e2eeV5At: new Date(), e2eeMigrationForcedAt: null } : {}),
        },
      });
      for (const d of devices) {
        await tx.userDevice.update({ where: { id: d.deviceId }, data: {
          deviceEnvelope: d.envelope, certificate: d.certificate,
          ...(migrating ? { devicePublicKey: migratedKeys.get(d.deviceId)! } : {}),
          // Une clé préparée est certifiée par l'identité qui vient de partir : caduque dans tous les cas.
          pqPublicKey: null, pqCertificate: null,
        } });
      }
      if (removed.length) await tx.userDevice.deleteMany({ where: { userId, id: { in: removed.map((d) => d.id) } } });
      // Toutes les clés de messages étaient certifiées par l'ancienne identité : révoquées, jamais supprimées
      // (D28). Chaque appareil en tire une neuve à son prochain déverrouillage (D33).
      await tx.messageKeyCertificate.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      if (hasRecovery && recoveryEnvelope) await tx.accountRecovery.update({ where: { userId }, data: { recoveryEnvelope } });
      const pin = await tx.pinRecovery.findUnique({ where: { userId }, select: { envelope: true } });
      let pinRecoveryDisabled = false;
      if (pin?.envelope) {
        if (pinRecoveryEnvelope) await tx.pinRecovery.update({ where: { userId }, data: { envelope: pinRecoveryEnvelope } });
        else { await tx.pinRecovery.delete({ where: { userId } }); pinRecoveryDisabled = true; }
      }
      await tx.identityTransition.create({
        data: {
          userId, seq, oldPublicSignKey: canonicalIdentitySignKey(account.publicSignKey)?.canonical ?? account.publicSignKey, newPublicKey, newPublicSignKey, signature: transition.signature,
          ...(transition.predecessors ? { predecessors: transition.predecessors.keys, predecessorsSignature: transition.predecessors.signature } : {}),
        },
      });
      await tx.deviceLinkRequest.deleteMany({ where: { userId } });
      return { status: 200, removedNames: removed.map((d) => d.name), pinRecoveryDisabled };
    }, { timeout: 20_000 });

    if (result.status !== 200) {
      const { status, ...body } = result as { status: number } & Record<string, unknown>;
      res.status(status).json(body);
      return;
    }
    // Les autres sessions ouvertes du compte gardent l'ancienne identité en mémoire : elles doivent se reverrouiller.
    // Clé publique seulement, pour que l'appareil qui vient de renouveler se reconnaisse.
    io.to(`user:${userId}`).emit('e2ee-identity-changed', { publicSignKey: newPublicSignKey });
    notifyDeviceEvent(userId, 'identity-rotated').catch(() => {});
    for (const name of result.removedNames ?? []) notifyDeviceEvent(userId, 'removed', name).catch(() => {});
    if (result.pinRecoveryDisabled) notifyDeviceEvent(userId, 'pin-recovery-disabled').catch(() => {});
    res.json({ message: 'Identité renouvelée', pinRecoveryDisabled: !!result.pinRecoveryDisabled });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: 'Une autre rotation a eu lieu entre-temps.' }); return; }
    console.error('Erreur dans POST /e2ee/v4/rotate-identity:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/e2ee/v4/identity/predecessors — la clé de signature ACTUELLE reconnaît d'anciennes clés du compte, pour les
// renouvellements faits avant ce contrôle. La signature de la liste sert de preuve de possession. Une liste ne peut être
// remplacée que par une liste qui la contient : ce qu'un appareil a reconnu n'est jamais retiré.
router.put('/identity/predecessors', validateRequest(validators.v4PredecessorsSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const list = req.body as PredecessorList;
    const result = await prisma.$transaction(async (tx) => {
      await lockAccountRow(tx, userId);
      const account = await tx.user.findUnique({ where: { id: userId }, select: { pinSalt: true, publicSignKey: true } });
      if (!isV4Account(account?.pinSalt) || !account?.publicSignKey) return { status: 409, error: "Ce compte n'utilise pas le chiffrement v4." };
      const chain = await tx.identityTransition.findMany({
        where: { userId }, orderBy: { seq: 'asc' },
        select: { id: true, oldPublicSignKey: true, newPublicSignKey: true, predecessors: true },
      });
      const current = canonicalIdentitySignKey(account.publicSignKey)?.canonical;
      const row = chain.filter((t) => canonicalIdentitySignKey(t.newPublicSignKey)?.canonical === current).pop();
      if (!current || !row) return { status: 404, error: 'Aucun renouvellement de clés pour ce compte.' };
      if (!(await verifyPredecessorList(userId, current, list, chain.map((t) => t.oldPublicSignKey)))) {
        return { status: 400, error: 'Liste des anciennes clés invalide.' };
      }
      const stored = Array.isArray(row.predecessors) ? (row.predecessors as unknown[]) : [];
      if (stored.some((fp) => !list.keys.includes(String(fp)))) return { status: 409, error: 'Une liste plus complète existe déjà.' };
      await tx.identityTransition.update({ where: { id: row.id }, data: { predecessors: list.keys, predecessorsSignature: list.signature } });
      return { status: 200 };
    });
    if (result.status !== 200) { res.status(result.status).json({ error: result.error }); return; }
    res.json({ message: 'Anciennes clés reconnues' });
  } catch (error) {
    console.error('Erreur dans PUT /e2ee/v4/identity/predecessors:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/e2ee/v4/identity/archive — archive de ses propres anciennes clés (scellée par AK).
router.get('/identity/archive', async (req: Request, res: Response): Promise<void> => {
  try {
    const user = await prisma.user.findUnique({ where: { id: req.user!.sub }, select: { identityArchive: true } });
    res.json({ identityArchive: user?.identityArchive ?? null });
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/identity/archive:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/e2ee/v4/users/:id/transitions — chaîne publique des rotations d'identité d'un utilisateur
// (clés publiques et signatures seulement). Le client la vérifie lui-même depuis la clé épinglée.
router.get('/users/:id/transitions', async (req: Request, res: Response): Promise<void> => {
  try {
    const transitions = await prisma.identityTransition.findMany({
      where: { userId: String(req.params.id) },
      orderBy: { seq: 'asc' },
      select: publicTransitionSelect,
    });
    res.json(transitions);
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/users/:id/transitions:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- Récupération par PIN (acteur OPRF n° 1 ; le n° 2 est synco_keyguard) ---

const pinRecoveryHandler = (fn: (userId: string, req: Request) => Promise<unknown>) =>
  async (req: Request, res: Response): Promise<void> => {
    try {
      const account = await loadAccount(req.user!.sub);
      if (!isV4Account(account?.pinSalt)) { res.status(409).json({ error: "Ce compte n'utilise pas le chiffrement v4." }); return; }
      res.json((await fn(req.user!.sub, req)) ?? { ok: true });
    } catch (error) {
      if (error instanceof PinRecoveryError) { res.status(error.status).json({ error: error.message, ...error.body }); return; }
      console.error(`Erreur dans ${req.method} /e2ee/v4${req.path}:`, error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  };

router.get('/pin-recovery', pinRecoveryHandler((userId) => pinRecoveryStatus(userId)));

router.post('/pin-recovery/begin', validateRequest(validators.v4PinRecoveryBeginSchema),
  pinRecoveryHandler((userId, req) => beginPinRecovery(userId, req.body.blinded)));

router.post('/pin-recovery/commit', validateRequest(validators.v4PinRecoveryCommitSchema),
  pinRecoveryHandler(async (userId, req) => {
    if (!(await verifyActionProof(userId, 'pin-commit', req.body))) throw new PinRecoveryError(403, "Preuve de possession de l'identité absente ou invalide.", { reason: 'identity_proof_required' });
    await commitPinRecovery(userId, req.body.setupId, req.body.verifyHash, req.body.envelope, req.body.verifyVersion);
    notifyDeviceEvent(userId, 'pin-recovery-enabled').catch(() => {});
    return { message: 'Récupération par PIN activée' };
  }));

router.post('/pin-recovery/evaluate', validateRequest(validators.v4PinRecoveryEvaluateSchema),
  pinRecoveryHandler(async (userId, req) => {
    const result = await evaluatePinRecovery(userId, req.body.blinded);
    // Chaque essai prévient le propriétaire : un intrus qui tente des PIN déclenche une alerte.
    notifyDeviceEvent(userId, 'pin-recovery-attempt', String(result.attemptsLeft)).catch(() => {});
    return result;
  }));

router.post('/pin-recovery/verify', validateRequest(validators.v4PinRecoveryVerifySchema),
  pinRecoveryHandler((userId, req) => verifyPinRecovery(userId, req.body.token, req.body.nextVerifyHash)));

router.delete('/pin-recovery', validateRequest(validators.v4ProofSchema), pinRecoveryHandler(async (userId, req) => {
  if (!(await verifyActionProof(userId, 'pin-delete', req.body))) throw new PinRecoveryError(403, "Preuve de possession de l'identité absente ou invalide.", { reason: 'identity_proof_required' });
  const { count } = await prisma.pinRecovery.deleteMany({ where: { userId } });
  if (count) notifyDeviceEvent(userId, 'pin-recovery-disabled').catch(() => {});
  return { message: 'Récupération par PIN désactivée' };
}));

// --- Clé de récupération ---------------------------------------------------

router.get('/recovery', async (req: Request, res: Response): Promise<void> => {
  try {
    const recovery = await prisma.accountRecovery.findUnique({ where: { userId: req.user!.sub }, select: { recoveryEnvelope: true } });
    if (!recovery) { res.status(404).json({ error: 'Aucune clé de récupération.' }); return; }
    res.json(recovery);
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/recovery:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

router.put('/recovery', validateRequest(validators.v4RecoverySchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const account = await loadAccount(userId);
    if (!isV4Account(account?.pinSalt)) { res.status(409).json({ error: "Ce compte n'utilise pas le chiffrement v4." }); return; }
    if (!(await requireProof(req, res, 'recovery-put'))) return;
    const { recoveryEnvelope } = req.body;
    await prisma.accountRecovery.upsert({ where: { userId }, create: { userId, recoveryEnvelope }, update: { recoveryEnvelope } });
    notifyDeviceEvent(userId, 'recovery-changed').catch(() => {});
    res.json({ message: 'Clé de récupération enregistrée' });
  } catch (error) {
    console.error('Erreur dans PUT /e2ee/v4/recovery:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

router.delete('/recovery', validateRequest(validators.v4ProofSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    if (!(await requireProof(req, res, 'recovery-delete'))) return;
    await prisma.accountRecovery.deleteMany({ where: { userId } });
    notifyDeviceEvent(userId, 'recovery-changed').catch(() => {});
    res.json({ message: 'Clé de récupération supprimée' });
  } catch (error) {
    console.error('Erreur dans DELETE /e2ee/v4/recovery:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- Liaison d'un nouvel appareil -----------------------------------------

// POST /link — le NOUVEL appareil (connecté à Keycloak avec le même compte) ouvre une demande.
router.post('/link', validateRequest(validators.v4LinkCreateSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const { id, publicKey, name, platform } = req.body;

    const account = await loadAccount(userId);
    if (!isV4Account(account?.pinSalt)) { res.status(409).json({ error: "Ce compte n'utilise pas le chiffrement v4." }); return; }
    // Clé de liaison de la génération du compte : ECDH pour une identité v4, ML-KEM-1024 pour une v5 (D34).
    const linkKey = canonicalDeviceKey(publicKey);
    const idGen = account?.publicSignKey ? canonicalIdentitySignKey(account.publicSignKey)?.generation : undefined;
    if (!linkKey || (idGen && linkKey.generation !== idGen)) { res.status(400).json({ error: 'Clé de liaison invalide pour ce compte.' }); return; }

    await prisma.deviceLinkRequest.deleteMany({ where: { userId, expiresAt: { lt: new Date() } } });
    if ((await prisma.deviceLinkRequest.count({ where: { userId } })) >= MAX_OPEN_LINK_REQUESTS) {
      res.status(429).json({ error: 'Trop de demandes de liaison en cours.' });
      return;
    }

    const expiresAt = new Date(Date.now() + LINK_REQUEST_TTL_MS);
    await prisma.deviceLinkRequest.create({ data: { id, userId, devicePublicKey: publicKey, name, platform, expiresAt } });
    notifyDeviceEvent(userId, 'link-requested', name).catch(() => {});
    res.status(201).json({ id, expiresAt });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: 'Demande déjà existante.' }); return; }
    console.error('Erreur dans POST /e2ee/v4/link:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /link/pending — demandes en attente de validation (vue de l'appareil déjà connecté).
router.get('/link/pending', async (req: Request, res: Response): Promise<void> => {
  try {
    const pending = await prisma.deviceLinkRequest.findMany({
      where: { userId: req.user!.sub, expiresAt: { gt: new Date() }, envelope: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, platform: true, devicePublicKey: true, createdAt: true, expiresAt: true },
    });
    res.json(pending.map(({ devicePublicKey, ...r }) => ({ ...r, publicKey: devicePublicKey })));
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/link/pending:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /link/:id/answer — l'appareil connecté dépose l'enveloppe d'AK chiffrée vers le nouvel appareil.
router.post('/link/:id/answer', validateRequest(validators.v4LinkAnswerSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    // La preuve couvre aussi l'identifiant de la demande (ajouté au corps signé).
    if (!(await verifyActionProof(req.user!.sub, 'link-answer', { ...req.body, requestId: String(req.params.id) }))) {
      res.status(403).json({ error: "Preuve de possession de l'identité absente ou invalide.", reason: 'identity_proof_required' });
      return;
    }
    // ECDH (v4) : clé éphémère de la réponse obligatoire ; ML-KEM (v5, D34) : enveloppe pq1 seule.
    const request = await prisma.deviceLinkRequest.findFirst({
      where: { id: String(req.params.id), userId: req.user!.sub }, select: { devicePublicKey: true },
    });
    const pq = request ? canonicalDeviceKey(request.devicePublicKey)?.generation === 'v5' : false;
    if (request && (pq ? (req.body.responderPublicKey !== undefined || !String(req.body.envelope).startsWith('pq1:')) : !req.body.responderPublicKey)) {
      res.status(400).json({ error: 'Réponse de liaison incohérente avec la demande.' });
      return;
    }
    const { count } = await prisma.deviceLinkRequest.updateMany({
      // Une seule réponse par demande : un second dépôt ne peut pas écraser le premier.
      where: { id: String(req.params.id), userId: req.user!.sub, expiresAt: { gt: new Date() }, envelope: null },
      data: { responderPublicKey: req.body.responderPublicKey ?? null, envelope: req.body.envelope },
    });
    if (count === 0) { res.status(404).json({ error: 'Demande introuvable, expirée ou déjà traitée.' }); return; }
    // Push vers le nouvel appareil (même compte) : évite qu'il interroge GET /link/:id en boucle.
    // Aucun secret ni enveloppe dans l'événement : il ne sert qu'à déclencher la lecture.
    io.to(`user:${req.user!.sub}`).emit('e2ee-link-answered', { requestId: String(req.params.id) });
    res.json({ message: 'Réponse enregistrée' });
  } catch (error) {
    console.error('Erreur dans POST /e2ee/v4/link/:id/answer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /link/:id — le nouvel appareil attend la réponse.
router.get('/link/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    const link = await prisma.deviceLinkRequest.findFirst({
      where: { id: String(req.params.id), userId: req.user!.sub, expiresAt: { gt: new Date() } },
      select: { responderPublicKey: true, envelope: true, expiresAt: true },
    });
    if (!link) { res.status(404).json({ error: 'Demande introuvable ou expirée.' }); return; }
    res.json({ answered: !!link.envelope, responderPublicKey: link.responderPublicKey, envelope: link.envelope, expiresAt: link.expiresAt });
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v4/link/:id:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

router.delete('/link/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    await prisma.deviceLinkRequest.deleteMany({ where: { id: String(req.params.id), userId: req.user!.sub } });
    res.json({ message: 'Demande annulée' });
  } catch (error) {
    console.error('Erreur dans DELETE /e2ee/v4/link/:id:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

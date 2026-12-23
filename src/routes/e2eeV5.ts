import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import { MKID_RE, messageKeyId, verifyMkc1 } from '@/utils/messageKeyCert.js';
import { pqSignPublicKey, canonicalPqSignKey } from '@/utils/pqSig.js';
import { v5Enabled } from '@/utils/identitySig.js';

/**
 * E2EE v5 : certificats de clé de messages (spéc D26-D28, synco_app msgV5.ts).
 *
 * Un appareil publie sa clé ML-DSA-44, certifiée par l'identité ML-DSA-87 du compte ; le serveur
 * vérifie le certificat avant de l'enregistrer, puis le sert à tout lecteur qui rencontre son `mkid`
 * dans un message `m4`/`d4`. Le serveur pose `revokedAt` quand l'appareil disparaît (D28) : il ne
 * supprime jamais un certificat, pour que les messages signés avant restent vérifiables.
 */
const router = Router();

/** Écart toléré entre l'horloge de l'appareil et celle du serveur pour `issuedAt`. */
const ISSUED_AT_SKEW_MS = 10 * 60 * 1000;

const isUniqueViolation = (e: unknown) => (e as { code?: string })?.code === 'P2002';

type CertRow = { id: string; userId: string; deviceId: string; publicKey: string; issuedAt: Date; certificate: string; revokedAt: Date | null };
const certSelect = { id: true, userId: true, deviceId: true, publicKey: true, issuedAt: true, certificate: true, revokedAt: true } as const;
const toWire = (c: CertRow) => ({
  mkid: c.id, userId: c.userId, deviceId: c.deviceId, publicKey: c.publicKey,
  issuedAt: c.issuedAt.getTime(), certificate: c.certificate, revokedAt: c.revokedAt?.getTime() ?? null,
});

/** Identité ML-DSA-87 du compte, ou null tant que le compte n'est pas en v5. */
function identityPq87(publicSignKey: string | null | undefined): string | null {
  if (!publicSignKey) return null;
  try {
    pqSignPublicKey(publicSignKey, 'ML-DSA-87');
    return publicSignKey;
  } catch {
    return null;
  }
}

// GET /api/e2ee/v5/status — la v5 est-elle ouverte sur ce serveur (E2EE_V5, D36) ? L'app choisit ainsi
// la génération des identités qu'elle crée (compte neuf, réinitialisation). Aucune donnée de compte.
router.get('/status', (_req: Request, res: Response): void => {
  res.json({ enabled: v5Enabled() });
});

// POST /api/e2ee/v5/message-keys — publie la clé de messages d'un appareil du compte. Une seule clé
// active par appareil : la précédente est révoquée à cet instant.
router.post('/message-keys', validateRequest(validators.v5PublishMessageKeySchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const { deviceId, publicKey, issuedAt, certificate } = req.body as { deviceId: string; publicKey: string; issuedAt: number; certificate: string };

    if (Math.abs(Date.now() - issuedAt) > ISSUED_AT_SKEW_MS) {
      res.status(400).json({ error: "Date d'émission du certificat hors tolérance.", reason: 'issued_at_skew' });
      return;
    }

    let mkid: string;
    let canonical: string;
    try {
      mkid = messageKeyId(publicKey);
      canonical = canonicalPqSignKey(publicKey);
    } catch {
      res.status(400).json({ error: 'Clé de messages invalide (ML-DSA-44 attendue).' });
      return;
    }

    const [account, device] = await Promise.all([
      prisma.user.findUnique({ where: { id: userId }, select: { publicSignKey: true } }),
      prisma.userDevice.findFirst({ where: { id: deviceId, userId }, select: { id: true } }),
    ]);
    const identity = identityPq87(account?.publicSignKey);
    if (!identity) { res.status(409).json({ error: "Ce compte n'a pas d'identité v5.", reason: 'not_v5' }); return; }
    if (!device) { res.status(404).json({ error: 'Appareil introuvable.' }); return; }

    if (!verifyMkc1({ userId, deviceId, mkid, publicKey: canonical, issuedAt, certificate }, identity)) {
      res.status(400).json({ error: 'Certificat de clé de messages invalide.' });
      return;
    }

    const now = new Date();
    await prisma.$transaction([
      prisma.messageKeyCertificate.updateMany({ where: { userId, deviceId, revokedAt: null }, data: { revokedAt: now } }),
      prisma.messageKeyCertificate.create({
        data: { id: mkid, userId, deviceId, publicKey: canonical, issuedAt: new Date(issuedAt), certificate },
      }),
    ]);
    res.status(201).json({ mkid });
  } catch (error) {
    if (isUniqueViolation(error)) { res.status(409).json({ error: 'Clé de messages déjà publiée.' }); return; }
    console.error('Erreur dans POST /e2ee/v5/message-keys:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/e2ee/v5/message-keys/:mkid — certificat cité par un message (données publiques).
router.get('/message-keys/:mkid', async (req: Request, res: Response): Promise<void> => {
  try {
    const mkid = String(req.params.mkid);
    if (!MKID_RE.test(mkid)) { res.status(400).json({ error: 'mkid invalide.' }); return; }
    const cert = await prisma.messageKeyCertificate.findUnique({ where: { id: mkid }, select: certSelect });
    if (!cert) { res.status(404).json({ error: 'Clé de messages introuvable.' }); return; }
    res.json(toWire(cert));
  } catch (error) {
    console.error('Erreur dans GET /e2ee/v5/message-keys/:mkid:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/e2ee/v5/message-keys/lookup — plusieurs certificats d'un coup (chargement d'un salon).
// Les mkid inconnus sont simplement absents de la réponse.
router.post('/message-keys/lookup', validateRequest(validators.v5LookupMessageKeysSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const mkids = [...new Set((req.body as { mkids: string[] }).mkids)];
    const certs = await prisma.messageKeyCertificate.findMany({ where: { id: { in: mkids } }, select: certSelect });
    res.json(certs.map(toWire));
  } catch (error) {
    console.error('Erreur dans POST /e2ee/v5/message-keys/lookup:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

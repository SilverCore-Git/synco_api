import express, { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { sharesOrgWith } from '@/websocket/routes/dm.js';
import { io } from '@/websocket/ws.js';
import { CHAIN_PATTERN } from '@/services/keyRotation/logic.js';
import { migrationOpen } from '@/utils/e2eeMigration.js';
import { isPqSealed } from '@/utils/sealFormat.js';
import { SIGNATURE_B64_MAX } from '../validators/index.js';
import { attestDmKeyCopies, dmCopiesNeedEnvelope, keyEnvelopeSchema, ownDmKeySigned } from '@/services/keyEnvelopeService.js';

const router = Router();

// ============================================
// DM Conversation Keys (E2EE pour les pièces jointes en messagerie privée)
// ============================================
// Même principe que les WorkspaceKey (src/routes/spaces.ts) mais scopé à
// exactement 2 participants : pas d'entité "conversation" en base, la paire
// (userOneId, userTwoId) est triée pour que la recherche soit symétrique
// quel que soit qui l'initie.

function sortedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

/** Clé à renouveler (P4, D47) : migration ouverte, participants tous en v5, et une copie de cette version encore en RSA. */
async function rotationDue(key: { userOneId: string; userTwoId: string; version: number }): Promise<boolean> {
  if (!migrationOpen()) return false;
  const { userOneId, userTwoId, version } = key;
  const copies = await prisma.dMConversationKey.findMany({ where: { userOneId, userTwoId, version }, select: { encryptedKey: true } });
  if (copies.every((c) => isPqSealed(c.encryptedKey))) return false;
  const participants = [...new Set([userOneId, userTwoId])];
  return (await prisma.user.count({ where: { id: { in: participants }, e2eeV5At: { not: null } } })) === participants.length;
}

// GET /api/dm/:peerId/key - Get the caller's encrypted DMConversationKey for this conversation
router.get('/:peerId/key', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const peerId = String(req.params.peerId);

    if (!(await sharesOrgWith(userId, peerId))) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const [userOneId, userTwoId] = sortedPair(userId, peerId);

    // `?version=n` (E2EE v5, D27) : un MP `d4` est chiffré avec la clé de version k, qui n'est plus
    // forcément la dernière après une rotation. Sans `version` : la plus récente, comme avant.
    const wanted = req.query.version === undefined ? undefined : Number(req.query.version);
    if (wanted !== undefined && (!Number.isSafeInteger(wanted) || wanted < 1)) {
      res.status(400).json({ error: 'invalid_body' });
      return;
    }

    const key = wanted !== undefined
      ? await prisma.dMConversationKey.findUnique({
        where: { userOneId_userTwoId_ownerId_version: { userOneId, userTwoId, ownerId: userId, version: wanted } },
      })
      : await prisma.dMConversationKey.findFirst({
        where: { userOneId, userTwoId, ownerId: userId },
        orderBy: { version: 'desc' }
      });

    if (!key) {
      // Copie absente alors que la conversation a une clé : l'app propose d'en créer une nouvelle, à partir de cette version.
      const latest = await prisma.dMConversationKey.findFirst({ where: { userOneId, userTwoId }, orderBy: { version: 'desc' }, select: { version: true } });
      res.status(404).json({ error: 'Key not found', ...(latest ? { currentVersion: latest.version } : {}) });
      return;
    }

    res.json(wanted === undefined
      ? { ...key, rotationDue: await rotationDue(key), unsigned: await dmCopiesNeedEnvelope(userId, peerId, key.version) }
      : key);
  } catch (error) {
    console.error('GET DM Conversation Key Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/dm/:peerId/key - Create version 1 of the DMConversationKey (both wrapped copies)
class KeyAlreadyExistsError extends Error {}

const MAX_ATTEMPTS = 5;

// cf. isSerializationFailure dans src/cdn/storageQuota.ts : P2034 signifie
// que PostgreSQL a détecté un conflit de sérialisation entre deux
// transactions concurrentes, pas que l'autre a forcément persisté sa clé —
// il faut rejouer la transaction, pas la traiter comme KeyAlreadyExistsError.
const isSerializationFailure = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';

router.post('/:peerId/key', express.json(), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const peerId = String(req.params.peerId);
    const { encryptedKeyForMe, encryptedKeyForPeer, commitment, signature } = req.body;

    if (typeof encryptedKeyForMe !== 'string' || typeof encryptedKeyForPeer !== 'string') {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }
    // FC4 §2 : une seule clé, une seule signature pour les deux copies.
    if ((commitment !== undefined && (typeof commitment !== 'string' || commitment.length > 200))
      || (signature !== undefined && (typeof signature !== 'string' || signature.length > SIGNATURE_B64_MAX))) {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }

    if (!(await sharesOrgWith(userId, peerId))) {
      res.status(403).json({ error: 'Unauthorized' });
      return;
    }

    const [userOneId, userTwoId] = sortedPair(userId, peerId);

    // Les deux participants peuvent créer la clé en même temps (pièces
    // jointes envoyées simultanément). Avec skipDuplicates, les deux
    // recevaient 201 et chiffraient chacun avec leur propre clé : le premier
    // arrivé l'emporte, l'autre reçoit 409 et relit la clé persistée.
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          await prisma.$transaction(async (tx) => {
            const existing = await tx.dMConversationKey.findFirst({
              where: { userOneId, userTwoId, version: 1 },
              select: { id: true },
            });
            if (existing) throw new KeyAlreadyExistsError();
            const data = [{
              userOneId, userTwoId, ownerId: userId, version: 1, encryptedKey: encryptedKeyForMe,
              creatorId: userId, commitment: commitment ?? null, signature: signature ?? null,
            }];
            // MP à soi-même : une seule copie, sinon les deux lignes violent l'unicité (P2002 → 409 à chaque envoi).
            if (peerId !== userId) {
              data.push({
                userOneId, userTwoId, ownerId: peerId, version: 1, encryptedKey: encryptedKeyForPeer,
                creatorId: userId, commitment: commitment ?? null, signature: signature ?? null,
              });
            }
            await tx.dMConversationKey.createMany({ data });
          }, { isolationLevel: 'Serializable' });
          break;
        } catch (e: any) {
          if (isSerializationFailure(e) && attempt < MAX_ATTEMPTS) {
            await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40 * attempt));
            continue;
          }
          throw e;
        }
      }
    } catch (e: any) {
      if (e instanceof KeyAlreadyExistsError || e?.code === 'P2002') {
        res.status(409).json({ error: 'Key already exists' });
        return;
      }
      throw e;
    }

    res.status(201).json({ success: true, version: 1 });
  } catch (error) {
    console.error('POST DM Conversation Key Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/dm/:peerId/key/envelope - Enveloppe signée posée après coup (keyEnvelopeService.ts) : un appareil qui connaît la
// clé rend l'écriture à un appareil neuf de l'un ou l'autre participant.
router.post('/:peerId/key/envelope', express.json(), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const peerId = String(req.params.peerId);
    const parsed = keyEnvelopeSchema.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: 'Enveloppe invalide.' }); return; }
    if (!(await sharesOrgWith(userId, peerId))) { res.status(403).json({ error: 'Unauthorized' }); return; }
    const result = await attestDmKeyCopies(userId, peerId, parsed.data);
    if (!result.ok) { res.status(result.status).json({ error: result.error }); return; }
    for (const id of new Set(result.data.userIds)) io.to(`user:${id}`).emit('dm:key-signed', { peerId: id === userId ? peerId : userId });
    res.json({ signed: result.data.signed });
  } catch (error) {
    console.error('POST DM Conversation Key envelope Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ============================================
// Rotation de la clé de MP (E2EE v5, P4, D47)
// ============================================
// Une fois les DEUX participants en v5, la clé tirée du temps de RSA est remplacée : version n+1 scellée `pq1` pour
// chacun, ancienne clé enfermée sous la nouvelle (maillon `skc1`, kind `dm`), anciennes copies supprimées. Faite par
// l'app à l'ouverture de la conversation : la charge s'étale d'elle-même.
//
// `manual` : nouvelle clé demandée par un participant qui ne peut pas écrire avec l'actuelle, quelle que soit la génération
// des deux comptes. Avec maillon, seulement si sa copie n'est pas signée par une identité actuelle. Sans maillon (il ne peut
// plus ouvrir l'ancienne clé : compte réinitialisé), les copies que l'autre détient sont GARDÉES : son historique en dépend.

/** Référence de la conversation dans E2eeKeyChainLink : participants triés. */
const dmRef = (one: string, two: string) => `${one}:${two}`;

class RotationLost extends Error {}

router.post('/:peerId/key/rotate', express.json(), async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const peerId = String(req.params.peerId);
    const { fromVersion, encryptedKeyForMe, encryptedKeyForPeer, commitment, signature, chain, manual: manualFlag } = (req.body ?? {}) as Record<string, unknown>;
    const manual = manualFlag === true;
    const sealedOk = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096 && (manual || isPqSealed(v));
    const chainOk = (typeof chain === 'string' && CHAIN_PATTERN.test(chain)) || (manual && chain === undefined);
    if (typeof fromVersion !== 'number' || !Number.isSafeInteger(fromVersion) || fromVersion < 1
      || !sealedOk(encryptedKeyForMe) || !sealedOk(encryptedKeyForPeer)
      || typeof commitment !== 'string' || !commitment || commitment.length > 200
      || typeof signature !== 'string' || !signature || signature.length > SIGNATURE_B64_MAX
      || !chainOk) {
      res.status(400).json({ error: 'Invalid payload' });
      return;
    }
    if (!(await sharesOrgWith(userId, peerId))) { res.status(403).json({ error: 'Unauthorized' }); return; }
    const participants = [...new Set([userId, peerId])];
    const sealedFor = (ownerId: string) => (ownerId === userId ? encryptedKeyForMe : encryptedKeyForPeer);
    const inV5 = new Set((await prisma.user.findMany({ where: { id: { in: participants }, e2eeV5At: { not: null } }, select: { id: true } })).map((u) => u.id));
    if (manual) {
      // Une copie que son destinataire ne saurait pas ouvrir l'écarterait de la conversation.
      if (participants.some((id) => isPqSealed(sealedFor(id)) !== inV5.has(id))) {
        res.status(409).json({ error: 'Copie scellée pour une autre génération de clés.', reason: 'stale_recipient' });
        return;
      }
      if (chain !== undefined && await ownDmKeySigned(userId, peerId)) {
        res.status(409).json({ error: 'La clé actuelle est déjà confirmée.', reason: 'not_needed' });
        return;
      }
    } else if (!migrationOpen() || inV5.size !== participants.length) {
      res.status(409).json({ error: 'Les deux participants doivent être en v5.', reason: 'not_v5' });
      return;
    }

    const [userOneId, userTwoId] = sortedPair(userId, peerId);
    const version = fromVersion + 1;
    try {
      await prisma.$transaction(async (tx) => {
        const copies = await tx.dMConversationKey.findMany({ where: { userOneId, userTwoId }, select: { ownerId: true, version: true, encryptedKey: true } });
        const current = Math.max(0, ...copies.map((c) => c.version));
        // Clé déjà renouvelée (par l'autre participant) ou déjà post-quantique : rien à faire.
        if (current !== fromVersion) throw new RotationLost();
        if (chain !== undefined && !copies.some((c) => c.ownerId === userId && c.version === current)) throw new RotationLost();
        if (!manual && copies.filter((c) => c.version === current).every((c) => isPqSealed(c.encryptedKey))) throw new RotationLost();
        const shared = { userOneId, userTwoId, version, creatorId: userId, commitment, signature };
        // L'unicité (participants, propriétaire, version) départage deux rotations simultanées.
        await tx.dMConversationKey.createMany({ data: participants.map((ownerId) => ({ ...shared, ownerId, encryptedKey: sealedFor(ownerId) })) });
        if (typeof chain !== 'string') {
          // Ses copies ne s'ouvrent plus : seules les siennes disparaissent.
          await tx.dMConversationKey.deleteMany({ where: { userOneId, userTwoId, ownerId: userId, version: { lt: version } } });
          return;
        }
        await tx.e2eeKeyChainLink.create({ data: { kind: 'dm', ref: dmRef(userOneId, userTwoId), version, chain, createdBy: userId } });
        // Une copie ne disparaît que si la chaîne mène à elle depuis la nouvelle clé : une clé repartie sans maillon l'interrompt.
        const links = new Set((await tx.e2eeKeyChainLink.findMany({ where: { kind: 'dm', ref: dmRef(userOneId, userTwoId) }, select: { version: true } })).map((l) => l.version));
        let reachable = version;
        while (links.has(reachable)) reachable -= 1;
        await tx.dMConversationKey.deleteMany({ where: { userOneId, userTwoId, version: { gte: reachable, lt: version } } });
      }, { isolationLevel: 'Serializable' });
    } catch (e) {
      if (e instanceof RotationLost || (e as { code?: string })?.code === 'P2002' || isSerializationFailure(e)) {
        res.status(409).json({ error: 'rotation_lost' });
        return;
      }
      throw e;
    }
    for (const id of participants) io.to(`user:${id}`).emit('dm:key-rotated', { peerId: id === userId ? peerId : userId, version });
    res.json({ version });
  } catch (error) {
    console.error('POST DM Conversation Key rotate Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// GET /api/dm/:peerId/key/chain — maillons de la conversation, du plus récent au plus ancien : de la clé courante, un
// participant remonte jusqu'à celle d'un ancien message ou fichier.
router.get('/:peerId/key/chain', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const peerId = String(req.params.peerId);
    if (!(await sharesOrgWith(userId, peerId))) { res.status(403).json({ error: 'Unauthorized' }); return; }
    const [one, two] = sortedPair(userId, peerId);
    const links = await prisma.e2eeKeyChainLink.findMany({
      where: { kind: 'dm', ref: dmRef(one, two) }, orderBy: { version: 'desc' }, take: 100, select: { version: true, chain: true },
    });
    res.json({ links });
  } catch (error) {
    console.error('GET DM key chain Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

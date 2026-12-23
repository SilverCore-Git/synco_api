import express, { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { sharesOrgWith } from '@/websocket/routes/dm.js';
import { SIGNATURE_B64_MAX } from '../validators/index.js';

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
      res.status(404).json({ error: 'Key not found' });
      return;
    }

    res.json(key);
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

export default router;

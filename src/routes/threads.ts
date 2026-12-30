import { Router, Request, Response } from 'express';
import { z } from 'zod';
import * as validators from '../validators/index.js';
import { prisma } from '@/lib/prisma.js';
import { validateRequest } from '../middleware/validation.js';
import { Thread } from '@/types/types.js';
import parsePrismaThread from '@/utils/parsePrismaThread.js';
import getPermission from '@/utils/getPermission.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { getThread, updateThread, deleteThread, addThreadMembers } from '@/services/threadsService.js';
import { createThread } from '@/services/threadCreationService.js';
import { attestKeyCopies, keyEnvelopeSchema } from '@/services/keyEnvelopeService.js';
import { distributeThreadKeyBatch, threadKeyBatchSchema } from '@/services/threadKeyBatchService.js';
import { recordPlanOutputFromRequest } from '@/services/aiRuntime/actionPlanHeader.js';
import { V5_REQUIRED_FOR_KEYS, allowedCopies, excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqSealed } from '@/utils/sealFormat.js';

const router = Router();

// GET /api/threads/org/:orgId - Get threads in organization home
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const threads = await prisma.thread.findMany({
      where: { organizationId: orgId, membersId: { has: userId } },
      orderBy: { index: 'asc' },
    });

    const response: Thread[] = threads.map((thread: any) => parsePrismaThread(thread));

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/threads/space/:spaceId - Get threads in workspace
router.get('/space/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    // Appartenance à l'org et à l'espace revérifiée (audit QA2).
    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const threads = await prisma.thread.findMany({
      where: { workspaceId: spaceId, membersId: { has: userId } },
      orderBy: { index: 'asc' },
    });

    const response: Thread[] = threads.map((thread: any) => parsePrismaThread(thread));

    res.json(response);
    
  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/threads/:threadId - Get thread details
router.get('/:threadId', async (req: Request, res: Response): Promise<void> => {

  try {

    const result = await getThread(req.user!.sub, String(req.params.threadId));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    const response: Thread = result.data;

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/threads/org/:orgId - Create thread in organization home
router.post('/org/:orgId', validateRequest(validators.createThreadSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const userId = req.user!.sub;
      // Logique métier partagée avec le canal du runtime Synco AI (threadCreationService.ts).
      const result = await createThread({ userId, keyCreatorId: userId }, { kind: 'org', orgId: String(req.params.orgId) }, req.body);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      // Plan d'action (12 §8.5) : sans effet sur les droits, enregistre la sortie si l'en-tête X-Synco-Plan est présent.
      await recordPlanOutputFromRequest(req, { id: result.data.thread.id }, String(req.params.orgId));
      res.status(201).json(result.data.thread);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

});

// POST /api/threads/space/:spaceId - Create thread in workspace
router.post('/space/:spaceId', validateRequest(validators.createThreadSchema), async (req: Request, res: Response): Promise<void> => {
    
  try {

      const userId = req.user!.sub;
      // Logique métier partagée avec le canal du runtime Synco AI (threadCreationService.ts).
      const result = await createThread({ userId, keyCreatorId: userId }, { kind: 'space', spaceId: String(req.params.spaceId) }, req.body);
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      await recordPlanOutputFromRequest(req, { id: result.data.thread.id, spaceId: String(req.params.spaceId) });
      res.status(201).json(result.data.thread);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
    
});

// POST /api/threads/:threadId/bootstrap-e2ee - Backfill a ThreadKey for a
// thread that currently has none (e.g. a voice channel created before
// vocal threads also generated one — cf. CreateNewThread.vue).
router.post('/:threadId/bootstrap-e2ee', async (req: Request, res: Response): Promise<void> => {
  try {

    const threadId = String(req.params.threadId);
    const userId = req.user!.sub;
    const { keys, commitment, signature } = req.body;

    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const thread = await prisma.thread.findUnique({
      where: { id: threadId },
      include: { workspace: { select: { orgId: true } } },
    });
    if (!thread) {
      res.status(404).json({ error: 'Salon introuvable.' });
      return;
    }

    // requireThreadAccess suffit pour LIRE un salon non-privé d'espace (tout
    // membre de l'espace), mais pas pour écrire sa clé média : seul un
    // membre explicite du salon — celui à qui la clé sera réellement
    // distribuée côté appel — peut déclencher le bootstrap. Sans ça,
    // n'importe quel membre de l'espace pouvait injecter une clé AES
    // arbitraire pour les vrais membres du salon.
    if (!thread.membersId.includes(userId) && !access.perm.isOwner) {
      res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de ce salon" });
      return;
    }

    if (!Array.isArray(keys) || keys.length === 0 || keys.length > 500) {
      res.status(400).json({ error: 'Clés invalides.' });
      return;
    }
    for (const k of keys) {
      if (typeof k?.userId !== 'string' || typeof k?.encryptedKey !== 'string'
        || k.encryptedKey.length === 0 || k.encryptedKey.length > 4096) {
        res.status(400).json({ error: 'Clés invalides.' });
        return;
      }
    }
    // Les destinataires doivent être membres du salon ET toujours membres de
    // l'organisation — même double contrôle que /org et /space (C7) : un
    // membersId du salon pas encore purgé après un départ/exclusion ne doit
    // pas suffire à recevoir une nouvelle copie de clé.
    const keyRecipients: string[] = keys.map((k: { userId: string }) => k.userId);
    if (keyRecipients.some(id => !thread.membersId.includes(id))) {
      res.status(400).json({ error: "Un ou plusieurs destinataires ne sont pas membres du salon" });
      return;
    }
    const orgId = thread.organizationId ?? thread.workspace?.orgId;
    if (!orgId) {
      res.status(500).json({ error: 'Organisation introuvable pour ce salon.' });
      return;
    }
    const validRecipients = await prisma.orgMember.count({
      where: { userId: { in: keyRecipients }, organizationId: orgId },
    });
    if (validRecipients !== keyRecipients.length) {
      res.status(400).json({ error: "Un ou plusieurs destinataires ne sont pas membres de l'organisation" });
      return;
    }
    if ((commitment !== undefined && (typeof commitment !== 'string' || commitment.length > 200))
      || (signature !== undefined && (typeof signature !== 'string' || signature.length > validators.SIGNATURE_B64_MAX))) {
      res.status(400).json({ error: 'Enveloppe invalide.' });
      return;
    }

    // Bootstrap uniquement si personne n'a encore de clé pour ce salon :
    // deux membres qui "réparent" en même temps avec deux clés AES
    // différentes casseraient l'appel pour tout le monde plutôt que de le
    // réparer (même règle de non-remplacement que /spaces/:id/key/share,
    // audit QW5).
    if ((await excludedFromNewKeys(prisma, [userId])).size > 0) {
      res.status(409).json({ error: V5_REQUIRED_FOR_KEYS, reason: 'v5_required' });
      return;
    }
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.threadKey.count({ where: { threadId } });
      if (existing > 0) return null;
      const current = await tx.thread.findUnique({ where: { id: threadId }, select: { keyVersion: true } });
      return tx.threadKey.createMany({
        data: (await allowedCopies(tx, keys as Array<{ userId: string; encryptedKey: string }>)).map((k) => ({
          threadId,
          userId: k.userId,
          version: current?.keyVersion ?? 1,
          encryptedKey: k.encryptedKey,
          pq: isPqSealed(k.encryptedKey),
          creatorId: userId,
          commitment: commitment ?? null,
          signature: signature ?? null,
        })),
      });
    });

    if (result === null) {
      res.status(409).json({ error: 'Ce salon a déjà une clé de chiffrement.', alreadyBootstrapped: true });
      return;
    }

    res.status(201).json({ ok: true, count: result.count });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/threads/:threadId/keys - Clés du salon au-delà des 500 portées par la création, par lots
// (organisation ou espace de plus de 500 membres ; cf. threadKeyBatchService.ts).
router.post('/:threadId/keys', async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = threadKeyBatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Clés invalides.' });
      return;
    }
    const threadId = String(req.params.threadId);
    const result = await distributeThreadKeyBatch(req.user!.sub, threadId, parsed.data);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    // Un destinataire qui a ouvert le salon avant de recevoir sa copie réessaie (même signal que distribute-thread-keys).
    if (result.data.count > 0) {
      const { io } = await import('@/websocket/ws.js');
      for (const k of parsed.data.keys) io.to(`user:${k.userId}`).emit('keys-distributed', { threadId });
    }
    res.status(201).json({ ok: true, ...result.data });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// POST /api/threads/:threadId/key-envelope - Enveloppe signée posée après coup sur les copies de la clé
// (salon neuf, dont l'id n'était pas connu à la création ; copies sans enveloppe vérifiable ; cf. keyEnvelopeService.ts).
router.post('/:threadId/key-envelope', async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = keyEnvelopeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enveloppe invalide.' });
      return;
    }
    const threadId = String(req.params.threadId);
    const result = await attestKeyCopies(req.user!.sub, 'thread', threadId, parsed.data);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    // Un appareil en lecture seule sur ce salon revérifie sa clé.
    if (result.data.userIds.length > 0) {
      const { io } = await import('@/websocket/ws.js');
      for (const id of result.data.userIds) io.to(`user:${id}`).emit('thread:key-signed', { threadId });
    }
    res.json({ signed: result.data.signed });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PATCH /api/threads/:threadId - Update thread
router.patch(
  '/:threadId',
  validateRequest(validators.updateThreadSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = req.user!.sub;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { name, type, index, categoryId, isReadOnly, writersId, isPrivate } = req.body;
      const result = await updateThread(userId, String(req.params.threadId), { name, type, index, categoryId, isReadOnly, writersId, isPrivate });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }

      res.json(result.data);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// POST /api/threads/:threadId/members - Donner l'accès à un salon privé (clé du salon scellée par l'appelant)
const addThreadMembersSchema = z.object({
  userIds: z.array(z.string().min(1).max(64)).min(1).max(100),
  keyVersion: z.number().int().positive().optional(),
  keys: z.array(z.object({
    userId: z.string().min(1).max(64),
    encryptedKey: z.string().min(1).max(4096),
    commitment: z.string().max(200).optional(),
    signature: validators.signatureB64.optional(),
  })).max(100).optional(),
});

router.post('/:threadId/members', async (req: Request, res: Response): Promise<void> => {
  try {
    const parsed = addThreadMembersSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid payload format' });
      return;
    }

    const result = await addThreadMembers(req.user!.sub, String(req.params.threadId), parsed.data);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.json(result.data);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/threads/:threadId - Delete thread
router.delete('/:threadId', async (req: Request, res: Response): Promise<void> => {
  try {

    const userId = req.user!.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const result = await deleteThread(userId, String(req.params.threadId));
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.status(204).send();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});


export default router;

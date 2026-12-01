import { Router, Request, Response } from 'express';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';
import { prisma } from '@/lib/prisma.js';
import * as validators from '@/validators/index.js';
import { validateRequest } from '@/middleware/validation.js';
import type { Message } from '@/types/types.js';
import parsePrismaMessage from '@/utils/parsePrismaMessage.js';
import getPermission from '@/utils/getPermission.js';
import { requireThreadAccess } from '@/utils/access.js';
import { z } from 'zod';
import { deleteThreadMessage } from '@/services/messagesService.js';
import { threadNonceAllowed } from '@/services/aiRuntime/textDeclaration.js';


const router = Router();


// GET /api/messages/threads/:threadId - Get messages from thread
router.get('/threads/:threadId', async (req: Request, res: Response): Promise<void> => {

  try {

    const threadId = String(req.params.threadId);
    const userId = req.user!.sub;
    const { limit = '50', offset = '0' } = req.query;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Mêmes règles que POST /api/messages et que le handler WebSocket
    // join-thread : l'appartenance à l'organisation ne donne accès ni à un
    // salon privé, ni au contenu si READ est explicitement refusé (audit P6).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    if (!access.perm.permissions['READ']) {
      res.status(403).json({ error: 'Forbidden: read permission required' });
      return;
    }

    // Validation des paramètres de pagination avec Zod
    const paginationSchema = z.object({
      limit: z.string().transform(Number).pipe(z.number().min(1).max(100)).optional(),
      offset: z.string().transform(Number).pipe(z.number().min(0)).optional()
    });

    const validatedParams = paginationSchema.parse({ limit, offset });
    const limitNum = validatedParams.limit || 50;
    const offsetNum = validatedParams.offset || 0;

    const [messages, total] = await Promise.all([
      prisma.message.findMany({
        where: { threadId },
        orderBy: { createdAt: 'desc' },
        take: limitNum,
        skip: offsetNum,
      }),
      prisma.message.count({ where: { threadId } }),
    ]);

    const response = {
      messages: messages.reverse().map((msg: any) => parsePrismaMessage(msg)),
      pagination: {
        total,
        limit: limitNum,
        offset: offsetNum,
      },
    };

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/messages - Send message
router.post('/', validateRequest(validators.createMessageSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const { threadId, content, nonce } = req.body;
      const senderId = req.user!.sub;

      if (!senderId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      // Le nonce est libre côté expéditeur : jamais un m3/d3 d'auteur non permis.
      if (!threadNonceAllowed(nonce)) {
        res.status(400).json({ error: 'Format de message refusé.' });
        return;
      }

      // Check if thread exists
      const thread = await prisma.thread.findUnique({ where: { id: threadId } });
      if (!thread) {
        res.status(404).json({ error: 'Thread not found' });
        return;
      }

      // Même règle que la lecture (GET /threads/:id) et que send-message :
      // org, espace et salon privé. getPermission seul laissait écrire un
      // membre de l'org hors de l'espace (audit QA12).
      const access = await requireThreadAccess(senderId, threadId);
      if (!access.ok) {
        res.status(access.status).json({ error: access.error });
        return;
      }
      const perm = access.perm;

      if (!perm.permissions['WRITE']) {
        res.status(403).json({ error: 'Forbidden: write permission required' });
        return;
      }

      if (thread.isReadOnly) {
        let canWrite = false;
        if (thread.ownerId === senderId) {
            canWrite = true;
        } else if (thread.writersId && thread.writersId.includes(senderId)) {
            canWrite = true;
        } else {
            const perm = await getPermission(senderId, { threadId });
            // Même règle que le chemin WebSocket : `role === 'ADMIN'` n'était
            // jamais écrit dans OrgMember.role, les administrateurs étaient
            // refusés (audit QA20).
            if (perm && (perm.isOwner || perm.permissions['THREAD_MANAGE'])) {
                canWrite = true;
            }
        }
        
        if (!canWrite) {
            res.status(403).json({ error: 'Forbidden: This thread is read-only' });
            return;
        }
      }

      // Check if user exists
      const user = await prisma.user.findUnique({
        where: { id: senderId },
      });
      if (!user) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      // Rotation des clés (docs/plan/14 §4.2) : même garde que send-message, dans la transaction de l'écriture (verrou de
      // ligne du salon). Route non utilisée par l'app ; gardée pour les intégrations, refusée sous une clé à renouveler.
      const written = await inGuardedWrite('thread', threadId, req.body.keyVersion, (tx, version) => tx.message.create({
        data: {
          threadId,
          senderId: user.id,
          content,
          nonce,
          keyVersion: version === 1 ? null : version,
        },
      }));
      if (!written.ok) {
        res.status(written.status).json({ error: written.error });
        return;
      }
      const message = written.value;

      const response: Message = parsePrismaMessage(message);

      res.status(201).json(response);

    }
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// GET /api/messages/:messageId - Get single message
router.get('/message/:messageId', async (req: Request, res: Response): Promise<void> => {

  try {

    const messageId = String(req.params.messageId);
    const userId = req.user!.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const message = await prisma.message.findUnique({
      where: { id: messageId },
    });

    if (!message) {
      res.status(404).json({ error: 'Message not found' });
      return;
    }

    // Même règle que le listing ci-dessus : un message d'un salon privé n'est
    // pas lisible du seul fait d'appartenir à l'organisation (audit P6).
    const access = await requireThreadAccess(userId, message.threadId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    if (!access.perm.permissions['READ']) {
      res.status(403).json({ error: 'Forbidden: read permission required' });
      return;
    }

    const response: Message = parsePrismaMessage(message);

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// PATCH /api/messages/:messageId - Update message
router.patch('/message/:messageId', validateRequest(validators.updateMessageSchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const messageId = String(req.params.messageId);
      const { content, nonce } = req.body;
      const userId = req.user!.sub;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      if (!threadNonceAllowed(nonce)) {
        res.status(400).json({ error: 'Format de message refusé.' });
        return;
      }

      const message = await prisma.message.findUnique({
        where: { id: messageId },
        // `sender` n'est jamais lu ci-dessous (seul `senderId`/`isWebhook`
        // comptent) : pas de raison de déchiffrer la ligne User (audit QA1).
        select: { id: true, senderId: true, isWebhook: true, threadId: true },
      });

      if (!message) {
        res.status(404).json({ error: 'Message not found' });
        return;
      }

      if (message.isWebhook) {
        res.status(403).json({ error: 'Forbidden: Webhook messages cannot be edited' });
        return;
      }

      if (message.senderId !== userId) {
        res.status(403).json({ error: 'Forbidden: You can only edit your own messages' });
        return;
      }

      // Être l'auteur ne suffit pas : un membre expulsé réécrivait encore ses
      // anciens messages (audit QA2).
      const access = await requireThreadAccess(userId, message.threadId);
      if (!access.ok) {
        res.status(access.status).json({ error: access.error });
        return;
      }

      // Rotation des clés (14 §4.2) : un nouveau contenu est une écriture sous la clé du salon, gardée comme edit-message.
      const written = await inGuardedWrite('thread', message.threadId, req.body.keyVersion, (tx, version) => tx.message.update({
        where: { id: messageId },
        data: {
          ...(content && { content, keyVersion: version === 1 ? null : version }),
          ...(nonce && { nonce }),
        },
      }));
      if (!written.ok) {
        res.status(written.status).json({ error: written.error });
        return;
      }
      const updated = written.value;

      const response: Message = parsePrismaMessage(updated);

      res.json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

const transferOriginQuerySchema = z.object({
  kind: z.enum(['thread', 'dm']),
  id: z.string().min(1),
});

// GET /api/messages/transfer-origin - Résout la destination de navigation
// ("Voir l'original") d'un message transféré, par LECTEUR du message
// transféré — pas par l'émetteur qui a construit le pointeur à l'envoi (voir
// messageTransferService.validateTransferOrigin). Un pointeur valide à
// l'envoi peut ne plus l'être pour un lecteur donné (salon privé, DM dont il
// n'est pas participant) : 403 plutôt que 404 pour ne pas confirmer
// l'existence de l'original à un lecteur sans accès.
router.get('/transfer-origin', async (req: Request, res: Response): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const parsed = transferOriginQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid query' });
      return;
    }
    const { kind, id } = parsed.data;

    if (kind === 'thread') {
      const message = await prisma.message.findUnique({
        where: { id },
        select: { threadId: true, thread: { select: { workspaceId: true } } },
      });
      if (!message) {
        res.status(403).json({ error: 'Accès refusé.' });
        return;
      }
      const access = await requireThreadAccess(userId, message.threadId);
      if (!access.ok || !access.perm.permissions['READ']) {
        res.status(403).json({ error: 'Accès refusé.' });
        return;
      }
      res.json({ nav: { kind: 'thread', threadId: message.threadId, spaceId: message.thread.workspaceId, messageId: id } });
      return;
    }

    const dm = await prisma.dMMessage.findUnique({ where: { id }, select: { senderId: true, recipientId: true } });
    if (!dm || (dm.senderId !== userId && dm.recipientId !== userId)) {
      res.status(403).json({ error: 'Accès refusé.' });
      return;
    }
    const peerId = dm.senderId === userId ? dm.recipientId : dm.senderId;
    res.json({ nav: { kind: 'dm', peerId, messageId: id } });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// DELETE /api/messages/:messageId - Delete message
router.delete('/message/:messageId', async (req: Request, res: Response): Promise<void> => {
  
  try {

    const messageId = String(req.params.messageId);
    const userId = req.user!.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Logique partagée avec l'outil `delete_message` de l'agent (messagesService.ts, L15f) ; la route ne diffuse pas.
    const result = await deleteThreadMessage(userId, messageId);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
  
});

export default router;

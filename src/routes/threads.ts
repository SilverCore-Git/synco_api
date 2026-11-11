import { Router, Request, Response } from 'express';
import * as validators from '../validators/index.js';
import { prisma } from '@/lib/prisma.js';
import { validateRequest } from '../middleware/validation.js';
import { Thread } from '@/types/types.js';
import parsePrismaThread from '@/utils/parsePrismaThread.js';
import getPermission from '@/utils/getPermission.js';
import { isSpaceMember, requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { io } from '@/websocket/ws.js';
import { fileManager } from '@/cdn/FileManager.js';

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

    const threadId = String(req.params.threadId);
    const userId = req.user!.sub;

    // membersId seul ne prouvait plus rien après une expulsion (audit QA2).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }

    const thread = await prisma.thread.findFirst({
      where: { id: threadId, membersId: { has: userId } },
    });

    if (!thread) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }

    const response: Thread = parsePrismaThread(thread);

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

      const orgId = String(req.params.orgId);
      const { name, type, index, categoryId, keys, isReadOnly, writersId, isPrivate, accessMembersId, commitment, signature } = req.body;
      const userId = req.user!.sub;

      const org = await prisma.organization.findUnique({ where: { id: orgId } });
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const perm = await getPermission(userId, { orgId });
      if (!perm || !perm.permissions['THREAD_CREATE']) {
        res.status(403).json({ error: 'Forbidden: you cannot create threads in this organization' });
        return;
      }
      if (isPrivate && !perm.permissions['THREAD_CREATE_PRIVATE']) {
        res.status(403).json({ error: 'Vous ne pouvez pas créer de thread privé ici' });
        return;
      }

      const category = await prisma.category.findFirst({
        where: { id: categoryId, organizationId: orgId },
      });
      if (!category)
      {
        res.status(404).json({ error: 'Category not found in this organization' });
        return;
      }

      let calculatedMembers: string[] = [];
      if (isPrivate) {
        calculatedMembers = accessMembersId || [];
      } else {
        calculatedMembers = keys && keys.length > 0 ? keys.map((k: any) => k.userId) : [userId];
      }

      if (!calculatedMembers.includes(userId))
      {
        calculatedMembers.push(userId);
      }

      // Added members must belong to the carrying organization.
      if (calculatedMembers.length > 0) {
        const validMembers = await prisma.orgMember.count({
          where: { userId: { in: calculatedMembers }, organizationId: orgId },
        });
        if (validMembers !== calculatedMembers.length) {
          res.status(400).json({ error: "Un ou plusieurs membres ne font pas partie de l'organisation" });
          return;
        }
      }

      // Same for ThreadKey recipients (same pattern as C7).
      const keyRecipients: string[] = (keys ?? []).map((k: { userId: string }) => k.userId);
      if (keyRecipients.length > 0) {
        const validRecipients = await prisma.orgMember.count({
          where: { userId: { in: keyRecipients }, organizationId: orgId },
        });
        if (validRecipients !== keyRecipients.length) {
          res.status(400).json({ error: "Un ou plusieurs destinataires de clé ne sont pas membres" });
          return;
        }
      }

      const thread = await prisma.thread.create({
        data: {
          name,
          type,
          index,
          categoryId,
          ownerId: userId,
          membersId: calculatedMembers,
          organizationId: orgId,
          isReadOnly: isReadOnly || false,
          isPrivate: isPrivate || false,
          writersId: writersId || [],
          // Tous les salons (texte ET vocal) doivent être E2EE — un salon
          // vocal créé sans ThreadKey ne pourrait plus jamais être chiffré.
          e2eeKeys: keys && keys.length > 0 ? {
            // FC4 §2 : creatorId est toujours l'appelant authentifié, jamais
            // une valeur du corps de la requête — commitment/signature sont
            // partagés par tout le lot (une seule ThreadKey, un scellé par
            // destinataire).
            create: keys.map((k: { userId: string; encryptedKey: string }) => ({
              userId: k.userId,
              encryptedKey: k.encryptedKey,
              creatorId: userId,
              commitment: commitment ?? null,
              signature: signature ?? null,
            }))
          } : undefined
        },
      });

      const response: Thread = parsePrismaThread(thread);

      const eventPayload = { orgId, thread: response };
      if (response.isPrivate) {
          response.membersId.forEach(uid => {
              io.to(`user:${uid}`).emit("thread:created", eventPayload);
          });
      } else {
          io.to(`org:${orgId}`).emit("thread:created", eventPayload);
      }

      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

});

// POST /api/threads/space/:spaceId - Create thread in workspace
router.post('/space/:spaceId', validateRequest(validators.createThreadSchema), async (req: Request, res: Response): Promise<void> => {
    
  try {

      const spaceId = String(req.params.spaceId);
      const { name, type, index, categoryId, keys, isReadOnly, writersId, isPrivate, accessMembersId, commitment, signature } = req.body;
      const userId = req.user!.sub;

      const space = await prisma.workSpace.findUnique({ where: { id: spaceId } });
      if (!space)
      {
        res.status(404).json({ error: 'WorkSpace not found' });
        return;
      }

      const perm = await getPermission(userId, { spaceId });
      if (!perm || !perm.permissions['THREAD_CREATE']) {
        res.status(403).json({ error: 'Forbidden: you cannot create threads in this space' });
        return;
      }
      if (isPrivate && !perm.permissions['THREAD_CREATE_PRIVATE']) {
        res.status(403).json({ error: 'Vous ne pouvez pas créer de thread privé dans ce space' });
        return;
      }
      // THREAD_CREATE est accordé à MEMBER par défaut : sans ce contrôle, tout
      // membre de l'org créait des salons dans un espace restreint (audit QA12).
      if (!(await isSpaceMember(userId, spaceId, perm))) {
        res.status(403).json({ error: "Unauthorized: vous n'êtes pas membre de cet espace" });
        return;
      }

      const category = await prisma.category.findFirst({
        where: { id: categoryId, workspaceId: spaceId },
      });
      if (!category)
      {
        res.status(404).json({ error: 'Category not found in this space' });
        return;
      }

      let calculatedMembers: string[] = [];
      if (isPrivate) {
        calculatedMembers = accessMembersId || [];
      } else {
        calculatedMembers = keys && keys.length > 0 ? keys.map((k: any) => k.userId) : [userId];
      }

      if (!calculatedMembers.includes(userId))
      {
        calculatedMembers.push(userId);
      }

      // Added members must belong to the space's organization.
      if (calculatedMembers.length > 0) {
        const validMembers = await prisma.orgMember.count({
          where: { userId: { in: calculatedMembers }, organizationId: space.orgId },
        });
        if (validMembers !== calculatedMembers.length) {
          res.status(400).json({ error: "Un ou plusieurs membres ne font pas partie de l'organisation" });
          return;
        }
      }

      // Same for ThreadKey recipients (same pattern as C7).
      const keyRecipients: string[] = (keys ?? []).map((k: { userId: string }) => k.userId);
      if (keyRecipients.length > 0) {
        const validRecipients = await prisma.orgMember.count({
          where: { userId: { in: keyRecipients }, organizationId: space.orgId },
        });
        if (validRecipients !== keyRecipients.length) {
          res.status(400).json({ error: "Un ou plusieurs destinataires de clé ne sont pas membres" });
          return;
        }
      }

      const thread = await prisma.thread.create({
        data: {
          name,
          type,
          index,
          categoryId,
          ownerId: userId,
          membersId: calculatedMembers,
          workspaceId: spaceId,
          isReadOnly: isReadOnly || false,
          isPrivate: isPrivate || false,
          writersId: writersId || [],
          // Tous les salons (texte ET vocal) doivent être E2EE — un salon
          // vocal créé sans ThreadKey ne pourrait plus jamais être chiffré.
          e2eeKeys: keys && keys.length > 0 ? {
            create: keys.map((k: { userId: string; encryptedKey: string }) => ({
              userId: k.userId,
              encryptedKey: k.encryptedKey,
              creatorId: userId,
              commitment: commitment ?? null,
              signature: signature ?? null,
            }))
          } : undefined
        },
      });

      const response: Thread = parsePrismaThread(thread);

      const eventPayload = { orgId: space.orgId, thread: response };
      if (response.isPrivate) {
          response.membersId.forEach(uid => {
              io.to(`user:${uid}`).emit("thread:created", eventPayload);
          });
      } else {
          io.to(`org:${space.orgId}`).emit("thread:created", eventPayload);
      }

      res.status(201).json(response);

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
      || (signature !== undefined && (typeof signature !== 'string' || signature.length > 200))) {
      res.status(400).json({ error: 'Enveloppe invalide.' });
      return;
    }

    // Bootstrap uniquement si personne n'a encore de clé pour ce salon :
    // deux membres qui "réparent" en même temps avec deux clés AES
    // différentes casseraient l'appel pour tout le monde plutôt que de le
    // réparer (même règle de non-remplacement que /spaces/:id/key/share,
    // audit QW5).
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.threadKey.count({ where: { threadId } });
      if (existing > 0) return null;
      return tx.threadKey.createMany({
        data: keys.map((k: { userId: string; encryptedKey: string }) => ({
          threadId,
          userId: k.userId,
          encryptedKey: k.encryptedKey,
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

// PATCH /api/threads/:threadId - Update thread
router.patch(
  '/:threadId',
  validateRequest(validators.updateThreadSchema),
  async (req: Request, res: Response): Promise<void> => {
    try {
      const threadId = String(req.params.threadId);
      const userId = req.user!.sub;
      const { name, type, index, categoryId, isReadOnly, writersId, isPrivate } = req.body;

      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const existing = await prisma.thread.findUnique({
        where: { id: threadId },
        select: { organizationId: true, workspaceId: true, ownerId: true, isPrivate: true },
      });
      if (!existing) {
        res.status(404).json({ error: 'Thread not found' });
        return;
      }

      // Accès réel au salon (privé, espace) avant toute gestion : un porteur
      // de THREAD_MANAGE renommait un salon privé dont il n'était pas membre
      // et en recevait la liste des membres (audit QA13).
      const access = await requireThreadAccess(userId, threadId);
      if (!access.ok) {
        res.status(access.status).json({ error: access.error });
        return;
      }
      const perm = access.perm;
      // Le créateur gère toujours son thread ; THREAD_MANAGE porte sur ceux des autres.
      const isThreadOwner = existing.ownerId === userId;
      if (!perm.isOwner && !isThreadOwner && !perm.permissions['THREAD_MANAGE']) {
        res.status(403).json({ error: 'Forbidden: You do not have permission to update this thread' });
        return;
      }

      // Changer la confidentialité n'est pas une opération de gestion
      // ordinaire : THREAD_MANAGE ne porte pas sur CE salon. Réservé au
      // propriétaire du salon et au propriétaire de l'organisation (audit
      // P19) ; le rendre privé demande en plus THREAD_CREATE_PRIVATE.
      if (isPrivate !== undefined && isPrivate !== existing.isPrivate) {
        if (!isThreadOwner && !perm.isOwner) {
          res.status(403).json({ error: 'Seul le propriétaire du salon peut changer sa confidentialité' });
          return;
        }
        if (isPrivate && !perm.isOwner && !perm.permissions['THREAD_CREATE_PRIVATE']) {
          res.status(403).json({ error: 'Vous ne pouvez pas rendre ce thread privé' });
          return;
        }
      }

      // Même validation qu'à la création (POST /org/:orgId, POST /space/:spaceId) :
      // la catégorie doit appartenir au même conteneur que le salon, sinon il
      // apparaît dans l'arborescence d'un autre espace (audit P19).
      if (categoryId) {
        const category = await prisma.category.findFirst({
          where: existing.workspaceId
            ? { id: categoryId, workspaceId: existing.workspaceId }
            : { id: categoryId, organizationId: existing.organizationId ?? undefined },
          select: { id: true },
        });
        if (!category) {
          res.status(400).json({ error: 'Catégorie invalide pour ce salon' });
          return;
        }
      }

      const thread = await prisma.thread.update({
        where: { id: threadId },
        data: {
          ...(name && { name }),
          ...(type && { type }),
          ...(index !== undefined && { index }),
          ...(categoryId && { categoryId }),
          ...(isReadOnly !== undefined && { isReadOnly }),
          ...(isPrivate !== undefined && { isPrivate }),
          ...(writersId && { writersId }),
        },
      });

      const response: Thread = parsePrismaThread(thread);

      const orgIdToEmit = thread.organizationId || 
        (thread.workspaceId ? (await prisma.workSpace.findUnique({ where: { id: thread.workspaceId } }))?.orgId : null);

      if (orgIdToEmit) {
        const eventPayload = { orgId: orgIdToEmit, thread: response };
        if (response.isPrivate) {
            response.membersId.forEach(uid => {
                io.to(`user:${uid}`).emit("thread:updated", eventPayload);
            });
        } else {
            io.to(`org:${orgIdToEmit}`).emit("thread:updated", eventPayload);
        }
      }

      res.json(response);
    } catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }
  }
);

// DELETE /api/threads/:threadId - Delete thread
router.delete('/:threadId', async (req: Request, res: Response): Promise<void> => {
  try {

    const threadId = String(req.params.threadId);
    const userId = req.user!.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Accès réel au salon + surcharges de son espace (audit QA13).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }
    const perm = access.perm;

    const thread = await prisma.thread.findUnique({
      where: { id: threadId },
      select: { organizationId: true, workspaceId: true, ownerId: true },
    });

    // Le créateur supprime toujours son thread ; THREAD_DELETE porte sur ceux des autres.
    if (thread && !perm.isOwner && thread.ownerId !== userId && !perm.permissions['THREAD_DELETE']) {
      res.status(403).json({ error: 'Forbidden: You do not have permission to delete this thread' });
      return;
    }
    if (!thread) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }

    // Deleting the thread cascades Message and StoredFile *rows* away
    // (Thread -> Message -> StoredFile are onDelete: Cascade), but never
    // touches the encrypted blobs on disk — fileManager.deleteFile() is
    // what removes those, so it must run first while the file ids still
    // exist (see the identical fix in tasksService.deleteTask).
    const attachments = await prisma.storedFile.findMany({
      where: { message: { threadId } },
      select: { id: true },
    });
    for (const file of attachments) {
      await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /threads] Failed to delete attachment file', file.id, err));
    }

    await prisma.thread.delete({
      where: { id: threadId },
    });

    res.status(204).send();

    const orgIdToEmit = thread.organizationId ||
      (thread.workspaceId ? (await prisma.workSpace.findUnique({ where: { id: thread.workspaceId } }))?.orgId : null);
    if (orgIdToEmit) {
      io.to(`org:${orgIdToEmit}`).emit("thread:deleted", { threadId, orgId: orgIdToEmit });
    }
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

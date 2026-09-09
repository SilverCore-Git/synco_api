import { Router, Request, Response, NextFunction } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '@/validators/index.js';
import { validateRequest } from '@/middleware/validation.js';
import getPermission from '@/utils/getPermission.js';
import parsePrismaCard from '@/utils/parsePrismaCard.js';
import { io } from '@/websocket/ws.js';
import {
  callAiProviderOnce,
  extractJsonFromCompletion,
  AiConfigError,
  AiModuleDisabledError,
} from '@/utils/aiProvider.js';
import { getBoardSystemPrompt, getBoardStepLabel } from '@/utils/aiPrompt.js';

// Mounted at /api/orgs/:orgId/boards/:threadId
const router = Router({ mergeParams: true });

function isOwnerOrManager(perms: any, thread: any, userId: string) {
  return thread.ownerId === userId ||
    perms?.role === 'OWNER' ||
    perms?.permissions?.['FOLDER_MANAGE'] === 'ALLOW';
}

// Loads the board (a Thread of type 'board') and checks access for every route below.
router.use(async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const userId = req.user!.sub;
    const orgId = String(req.params.orgId);
    const threadId = String(req.params.threadId);

    const thread = await prisma.thread.findUnique({ where: { id: threadId } });
    if (!thread || thread.type !== 'board' || !thread.workspaceId) {
      res.status(404).json({ error: 'Cahier des charges introuvable.' });
      return;
    }

    const space = await prisma.workSpace.findUnique({ where: { id: thread.workspaceId }, select: { orgId: true } });
    if (!space || space.orgId !== orgId) {
      res.status(404).json({ error: 'Cahier des charges introuvable.' });
      return;
    }

    const perm = await getPermission(userId, { threadId, orgId, spaceId: thread.workspaceId || undefined });
    if (!perm) {
      res.status(403).json({ error: 'Accès refusé.' });
      return;
    }

    if (thread.isPrivate && !thread.membersId.includes(userId) && thread.ownerId !== userId) {
      res.status(403).json({ error: 'Accès refusé à ce cahier des charges privé.' });
      return;
    }

    (req as any).board = thread;
    (req as any).perm = perm;
    next();
  } catch (error) {
    console.error('[boards] access check error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// GET /cards - list all cards of the board
router.get('/cards', async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const userId = req.user!.sub;

    const cards = await prisma.card.findMany({
      where: { threadId },
      include: { votes: true },
      orderBy: { createdAt: 'asc' },
    });

    res.json(cards.map((c) => parsePrismaCard(c, userId)));
  } catch (error) {
    console.error('[boards] list cards error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /cards - create a card (human or AI-authored, content already E2E-encrypted client-side)
router.post('/cards', validateRequest(validators.createCardSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const board = (req as any).board;
    const userId = req.user!.sub;
    const { step, content, nonce, iv, isAiGenerated } = req.body;

    if (board.isReadOnly) {
      res.status(403).json({ error: 'Ce cahier des charges est en lecture seule.' });
      return;
    }

    const card = await prisma.card.create({
      data: {
        threadId,
        step,
        content,
        nonce,
        iv,
        isAiGenerated: !!isAiGenerated,
        authorId: userId,
      },
      include: { votes: true },
    });

    const parsed = parsePrismaCard(card, userId);
    io.to(`thread:${threadId}`).emit('board:card_created', { threadId, card: parsed });
    res.status(201).json(parsed);
  } catch (error) {
    console.error('[boards] create card error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// PATCH /cards/:cardId - edit content (author) or flag a similarity suggestion (any member)
router.patch('/cards/:cardId', validateRequest(validators.updateCardSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const cardId = String(req.params.cardId);
    const board = (req as any).board;
    const perm = (req as any).perm;
    const userId = req.user!.sub;
    const { content, nonce, iv, step, status, similarToCardId } = req.body;

    const existing = await prisma.card.findUnique({ where: { id: cardId } });
    if (!existing || existing.threadId !== threadId) {
      res.status(404).json({ error: 'Carte introuvable.' });
      return;
    }

    const isManager = isOwnerOrManager(perm, board, userId);
    const data: any = {};

    if (content !== undefined || step !== undefined) {
      if (existing.authorId !== userId && !isManager) {
        res.status(403).json({ error: 'Seul l\'auteur peut modifier le contenu de cette carte.' });
        return;
      }
      if (content !== undefined) data.content = content;
      if (nonce !== undefined) data.nonce = nonce;
      if (iv !== undefined) data.iv = iv;
      if (step !== undefined) data.step = step;
    }

    if (status !== undefined) {
      // Moderation (validate/reject) is the Owner's call, per spec.
      if (!isManager) {
        res.status(403).json({ error: 'Seul le propriétaire du cahier des charges peut modérer une carte.' });
        return;
      }
      data.status = status;
      data.moderatedById = userId;
      data.moderatedAt = new Date();
    }

    if (similarToCardId !== undefined) {
      // Flagging a possible duplicate is non-destructive: any member can accept the AI's suggestion.
      data.similarToCardId = similarToCardId;
    }

    if (Object.keys(data).length === 0) {
      res.status(400).json({ error: 'Aucune modification fournie.' });
      return;
    }

    const updated = await prisma.card.update({ where: { id: cardId }, data, include: { votes: true } });
    const parsed = parsePrismaCard(updated, userId);
    io.to(`thread:${threadId}`).emit('board:card_updated', { threadId, card: parsed });
    res.json(parsed);
  } catch (error) {
    console.error('[boards] update card error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// DELETE /cards/:cardId - author or board owner
router.delete('/cards/:cardId', async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const cardId = String(req.params.cardId);
    const board = (req as any).board;
    const perm = (req as any).perm;
    const userId = req.user!.sub;

    const existing = await prisma.card.findUnique({ where: { id: cardId } });
    if (!existing || existing.threadId !== threadId) {
      res.status(404).json({ error: 'Carte introuvable.' });
      return;
    }

    if (existing.authorId !== userId && !isOwnerOrManager(perm, board, userId)) {
      res.status(403).json({ error: 'Interdit.' });
      return;
    }

    await prisma.card.delete({ where: { id: cardId } });
    io.to(`thread:${threadId}`).emit('board:card_deleted', { threadId, cardId });
    res.status(204).end();
  } catch (error) {
    console.error('[boards] delete card error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /cards/:cardId/vote - equal-weight upvote/downvote (one vote per member, upsert)
router.post('/cards/:cardId/vote', validateRequest(validators.voteCardSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const cardId = String(req.params.cardId);
    const userId = req.user!.sub;
    const { value } = req.body;

    const existing = await prisma.card.findUnique({ where: { id: cardId } });
    if (!existing || existing.threadId !== threadId) {
      res.status(404).json({ error: 'Carte introuvable.' });
      return;
    }

    await prisma.cardVote.upsert({
      where: { cardId_userId: { cardId, userId } },
      update: { value },
      create: { cardId, userId, value },
    });

    const updated = await prisma.card.findUnique({ where: { id: cardId }, include: { votes: true } });
    const parsed = parsePrismaCard(updated, userId);
    io.to(`thread:${threadId}`).emit('board:card_updated', { threadId, card: { id: cardId, score: parsed.score } });
    res.json(parsed);
  } catch (error) {
    console.error('[boards] vote error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// POST /cards/:cardId/merge - Owner merges a duplicate into another card
router.post('/cards/:cardId/merge', validateRequest(validators.mergeCardSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const threadId = String(req.params.threadId);
    const cardId = String(req.params.cardId);
    const board = (req as any).board;
    const perm = (req as any).perm;
    const userId = req.user!.sub;
    const { intoCardId } = req.body;

    if (!isOwnerOrManager(perm, board, userId)) {
      res.status(403).json({ error: 'Seul le propriétaire du cahier des charges peut fusionner des cartes.' });
      return;
    }

    if (cardId === intoCardId) {
      res.status(400).json({ error: 'Une carte ne peut pas être fusionnée avec elle-même.' });
      return;
    }

    const [source, target] = await Promise.all([
      prisma.card.findUnique({ where: { id: cardId } }),
      prisma.card.findUnique({ where: { id: intoCardId } }),
    ]);
    if (!source || !target || source.threadId !== threadId || target.threadId !== threadId) {
      res.status(404).json({ error: 'Carte introuvable.' });
      return;
    }

    const updated = await prisma.card.update({
      where: { id: cardId },
      data: { status: 'MERGED', mergedIntoId: intoCardId, moderatedById: userId, moderatedAt: new Date() },
      include: { votes: true },
    });

    const parsed = parsePrismaCard(updated, userId);
    io.to(`thread:${threadId}`).emit('board:card_updated', { threadId, card: parsed });
    res.json(parsed);
  } catch (error) {
    console.error('[boards] merge error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

function handleAiError(res: Response, error: unknown) {
  if (error instanceof AiModuleDisabledError) {
    res.status(403).json({ error: error.message });
    return;
  }
  if (error instanceof AiConfigError) {
    res.status(400).json({ error: error.message });
    return;
  }
  console.error('[boards] AI error:', error);
  res.status(500).json({ error: "Erreur lors de l'appel à l'IA." });
}

// POST /ai/suggest - "Ghost Participant" proposes new cards for one step (on-demand, or after a discrete trigger client-side)
router.post('/ai/suggest', validateRequest(validators.boardAiSuggestSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const board = (req as any).board;
    const { step, existingCards } = req.body;

    const listing = existingCards.length
      ? existingCards.map((c: any) => `- [${getBoardStepLabel(c.step)}] ${c.content}`).join('\n')
      : '(aucune carte pour le moment)';

    const prompt = `Voici les cartes déjà proposées sur ce cahier des charges :\n${listing}\n\n` +
      `Propose entre 1 et 4 nouvelles cartes pour l'étape "${getBoardStepLabel(step)}" : soit des idées manquantes, soit des oublis probables (sécurité, normes, accessibilité, coûts, légal...).\n` +
      `Ne répète pas une idée déjà présente.\n` +
      `Réponds UNIQUEMENT avec un tableau JSON, sans texte autour, de la forme :\n` +
      `[{"content": "texte court et concret de la carte", "reason": "pourquoi c'est utile"}]`;

    const completion = await callAiProviderOnce(orgId, [
      { role: 'system', content: getBoardSystemPrompt(board.boardCategory) },
      { role: 'user', content: prompt },
    ]);

    const suggestions = extractJsonFromCompletion(completion);
    res.json({ step, suggestions });
  } catch (error) {
    handleAiError(res, error);
  }
});

// POST /ai/duplicates - detect likely duplicate cards; returns pairs, client/owner decides whether to merge
router.post('/ai/duplicates', validateRequest(validators.boardAiDuplicatesSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const board = (req as any).board;
    const { cards } = req.body;

    const listing = cards.map((c: any) => `- id="${c.id}" [${getBoardStepLabel(c.step)}] ${c.content}`).join('\n');

    const prompt = `Voici les cartes actuelles du cahier des charges :\n${listing}\n\n` +
      `Identifie les paires de cartes qui expriment probablement la même idée (doublons ou quasi-doublons).\n` +
      `Réponds UNIQUEMENT avec un tableau JSON, sans texte autour, de la forme :\n` +
      `[{"cardIdA": "...", "cardIdB": "...", "reason": "pourquoi elles se ressemblent"}]\n` +
      `Si aucun doublon n'est trouvé, réponds [].`;

    const completion = await callAiProviderOnce(orgId, [
      { role: 'system', content: getBoardSystemPrompt(board.boardCategory) },
      { role: 'user', content: prompt },
    ]);

    const pairs = extractJsonFromCompletion(completion);
    res.json({ pairs });
  } catch (error) {
    handleAiError(res, error);
  }
});

// POST /ai/synthesize - compile validated cards into a full cahier des charges (Markdown)
router.post('/ai/synthesize', validateRequest(validators.boardAiSynthesizeSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const board = (req as any).board;
    const { cards } = req.body;

    const bySteps = ['CONTEXT', 'SCOPE', 'FUNCTIONAL', 'TECHNICAL', 'CONSTRAINTS']
      .map((step) => {
        const stepCards = cards.filter((c: any) => c.step === step);
        if (stepCards.length === 0) return null;
        return `### ${getBoardStepLabel(step)}\n${stepCards.map((c: any) => `- ${c.content}`).join('\n')}`;
      })
      .filter(Boolean)
      .join('\n\n');

    const prompt = `Voici les cartes validées de ce cahier des charges, groupées par étape :\n\n${bySteps}\n\n` +
      `Rédige un cahier des charges complet, structuré et professionnel en Markdown à partir de ces cartes, ` +
      `en suivant les 5 sections dans cet ordre : Contexte & Vision, Périmètre & Utilisateurs, Spécifications Fonctionnelles, ` +
      `Spécifications Techniques, Contraintes & Livrables. N'invente pas d'information absente des cartes : reformule, structure, complète les phrases, mais ne rajoute pas de fonctionnalité qui n'a pas été proposée.\n` +
      `Réponds UNIQUEMENT avec le document Markdown, sans commentaire autour.`;

    const markdown = await callAiProviderOnce(orgId, [
      { role: 'system', content: getBoardSystemPrompt(board.boardCategory) },
      { role: 'user', content: prompt },
    ]);

    res.json({ markdown });
  } catch (error) {
    handleAiError(res, error);
  }
});

// POST /convert-to-tasks - turn validated cards into real Tasks (client sends decrypted plaintext; Task fields are
// server-side encrypted at rest like the rest of the Task model, there is no E2E layer for Tasks in Synco today)
router.post('/convert-to-tasks', validateRequest(validators.convertCardsToTasksSchema), async (req: Request, res: Response): Promise<void> => {
  try {
    const orgId = String(req.params.orgId);
    const threadId = String(req.params.threadId);
    const userId = req.user!.sub;
    const { cards, spaceId } = req.body;

    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { features: true, activeModules: true } });
    const features = (org?.features as string[]) || [];
    const activeModules = (org?.activeModules as any) || {};
    if (!features.includes('todo') || !activeModules.todo) {
      res.status(403).json({ error: "Le module Tâches n'est pas activé pour cette organisation : impossible de convertir les cartes en tâches." });
      return;
    }

    const cardIds = cards.map((c: any) => c.cardId);
    const validCards = await prisma.card.findMany({ where: { id: { in: cardIds }, threadId } });
    if (validCards.length !== cardIds.length) {
      res.status(404).json({ error: 'Certaines cartes sont introuvables sur ce cahier des charges.' });
      return;
    }

    const created = await prisma.$transaction(
      cards.map((c: any) =>
        prisma.task.create({
          data: {
            title: c.title,
            description: c.description || null,
            creatorId: userId,
            organizationId: orgId,
            spaceId: spaceId || null,
          },
        })
      )
    );

    res.status(201).json({ tasks: created });
  } catch (error) {
    console.error('[boards] convert-to-tasks error:', error);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

export default router;

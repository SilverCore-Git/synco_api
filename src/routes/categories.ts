import { Router, Request, Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import * as validators from '../validators/index.js';
import { validateRequest } from '../middleware/validation.js';
import type { Category } from '@/types/types.js';
import parsePrismaCategory from '@/utils/parsePrismaCategory.js';
import getPermission from '@/utils/getPermission.js';
import { recordPlanOutputFromRequest } from '@/services/aiRuntime/actionPlanHeader.js';
import { isSpaceMember, requireSpaceAccess } from '@/utils/access.js';
import { fileManager } from '@/cdn/FileManager.js';

const router = Router();

/**
 * Droits sur une catégorie : résolus sur son espace (surcharges comprises) et
 * réservés aux membres de cet espace — ils étaient résolus sur la seule org,
 * si bien qu'un DENY posé sur l'espace restait sans effet (audit QA13).
 */
async function resolveCategoryPermission(userId: string, catId: string) {
  const cat = await prisma.category.findUnique({
    where: { id: catId },
    select: { organizationId: true, workspaceId: true, workspace: { select: { orgId: true } } },
  });
  const orgId = cat?.organizationId ?? cat?.workspace?.orgId;
  if (!cat || !orgId) return { cat: null, perm: null };
  if (cat.workspaceId) {
    const access = await requireSpaceAccess(userId, cat.workspaceId);
    return { cat, perm: access.ok ? access.perm : null };
  }
  return { cat, perm: await getPermission(userId, { orgId }) };
}

// GET /api/categories/org/:orgId - Get categories in organization home
router.get('/org/:orgId', async (req: Request, res: Response): Promise<void> => {

  try {

    const orgId = String(req.params.orgId);
    const userId = req.user!.sub;

    const perm = await getPermission(userId, { orgId });
    if (!perm) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const categories = await prisma.category.findMany({
      where: { organizationId: orgId },
      orderBy: { index: 'asc' },
    });

    const response: Category[] = categories.map((cat: any) => parsePrismaCategory(cat));

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// GET /api/categories/space/:spaceId - Get categories in workspace
router.get('/space/:spaceId', async (req: Request, res: Response): Promise<void> => {

  try {

    const spaceId = String(req.params.spaceId);
    const userId = req.user!.sub;

    const access = await requireSpaceAccess(userId, spaceId);
    if (!access.ok) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const categories = await prisma.category.findMany({
      where: { workspaceId: spaceId, membersId: { has: userId } },
      orderBy: { index: 'asc' },
    });

    const response: Category[] = categories.map((cat: any) => parsePrismaCategory(cat));

    res.json(response);

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});

// POST /api/categories/org/:orgId - Create category in organization home
router.post('/org/:orgId', validateRequest(validators.createCategorySchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const orgId = String(req.params.orgId);
      const { name, index } = req.body;
      const userId = req.user!.sub;

      // Check if org exists
      const org = await prisma.organization.findUnique({
        where: { id: orgId },
        include: { members: { select: { userId: true } } }
      });
      if (!org) {
        res.status(404).json({ error: 'Organization not found' });
        return;
      }

      const perm = await getPermission(userId, { orgId });
      if (!perm || !perm.permissions['CATEGORY_MANAGE']) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const membersId = org.members.map(m => m.userId);
      if (!membersId.includes(userId)) membersId.push(userId);

      const category = await prisma.category.create({
        data: {
          name,
          index,
          ownerId: userId,
          membersId,
          organizationId: orgId,
        },
      });

      const response: Category = parsePrismaCategory(category);

      // Plan d'action (12 §8.5) : sans effet sur les droits, enregistre la sortie si l'en-tête X-Synco-Plan est présent.
      await recordPlanOutputFromRequest(req, { id: category.id }, orgId);
      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// POST /api/categories/space/:spaceId - Create category in workspace
router.post('/space/:spaceId', validateRequest(validators.createCategorySchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const spaceId = String(req.params.spaceId);
      const { name, index } = req.body;
      const userId = req.user!.sub;

      // Check if space exists
      const space = await prisma.workSpace.findUnique({ where: { id: spaceId } });
      if (!space) {
        res.status(404).json({ error: 'WorkSpace not found' });
        return;
      }

      const perm = await getPermission(userId, { spaceId });
      // Membre de l'espace, pas seulement de l'org (audit QA12).
      if (!perm || !perm.permissions['CATEGORY_MANAGE'] || !(await isSpaceMember(userId, spaceId, perm))) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const category = await prisma.category.create({
        data: {
          name,
          index,
          workspaceId: spaceId,
          ownerId: userId,
          membersId: [userId],
        },
      });

      const response: Category = parsePrismaCategory(category);

      await recordPlanOutputFromRequest(req, { id: category.id, spaceId });
      res.status(201).json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// PATCH /api/categories/:catId - Update category
router.patch('/:catId', validateRequest(validators.updateCategorySchema), async (req: Request, res: Response): Promise<void> => {

    try {

      const catId = String(req.params.catId);
      const { name, index } = req.body;
      const userId = req.user!.sub;

      const { cat, perm } = await resolveCategoryPermission(userId, catId);
      if (!cat) {
        res.status(404).json({ error: 'Category not found' });
        return;
      }

      if (!perm || !perm.permissions['CATEGORY_MANAGE']) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const category = await prisma.category.update({
        where: { id: catId },
        data: {
          ...(name && { name }),
          ...(index !== undefined && { index }),
        },
      });

      const response: Category = parsePrismaCategory(category);

      res.json(response);

    } 
    catch (error) {
      console.error(error);
      res.status(500).json({ error: 'Internal Server Error' });
    }

  }

);

// DELETE /api/categories/:catId - Delete category
router.delete('/:catId', async (req: Request, res: Response): Promise<void> => {

  try {

    const catId = String(req.params.catId);
    const userId = req.user!.sub;

    const { cat, perm } = await resolveCategoryPermission(userId, catId);
    if (!cat) {
      res.status(404).json({ error: 'Category not found' });
      return;
    }

    if (!perm || !perm.permissions['CATEGORY_MANAGE']) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    // La suppression part en cascade sur les salons : pas question d'effacer
    // un salon privé auquel on n'a pas accès (audit QA13).
    const threads = await prisma.thread.findMany({ where: { categoryId: catId }, select: { isPrivate: true, membersId: true } });
    if (!perm.isOwner && threads.some(t => t.isPrivate && !t.membersId.includes(userId))) {
      res.status(403).json({ error: 'Cette catégorie contient un salon privé auquel vous n\'avez pas accès' });
      return;
    }

    // La cascade Thread -> Message -> StoredFile supprime les lignes, jamais
    // les blobs chiffrés sur disque : on les efface d'abord, comme
    // DELETE /threads/:id.
    const attachments = await prisma.storedFile.findMany({
      where: { message: { thread: { categoryId: catId } } },
      select: { id: true },
    });
    for (const file of attachments) {
      await fileManager.deleteFile(file.id).catch(err => console.error('[DELETE /categories] Failed to delete attachment file', file.id, err));
    }

    await prisma.category.delete({
      where: { id: catId },
    });

    res.status(204).send();

  } 
  catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal Server Error' });
  }

});


export default router;

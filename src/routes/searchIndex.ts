import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { prisma } from '@/lib/prisma.js';
import { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';

const router = Router();

// Aucun des cinq champs du corps n'était validé : borner les blobs comme tous
// les autres champs texte libres de l'API (audit P5).
const createIndexSchema = z.object({
  workspaceId: z.string().min(1).optional().nullable(),
  threadId: z.string().min(1).optional().nullable(),
  type: z.string().min(1).max(64),
  resourceId: z.string().min(1).max(128),
  encryptedBlob: z.string().min(1).max(256 * 1024),
  iv: z.string().min(1).max(256),
  // Rotation des clés (docs/plan/14 §4.2) : version de la clé sous laquelle le blob est chiffré (salon, sinon espace).
  keyVersion: z.unknown().optional(),
});

// Récupérer les index d'un Workspace
router.get('/workspace/:workspaceId', async (req: Request, res: Response) => {
  try {
    const workspaceId = String(req.params.workspaceId);
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Membre de l'org ET de l'espace : membersId seul laissait un membre
    // expulsé lire les index créés après son départ (audit QA2).
    const access = await requireSpaceAccess(userId, workspaceId);
    if (!access.ok) {
      res.status(403).json({ error: 'Forbidden or Workspace not found' });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { workspaceId }
    });

    const threadKeys = await prisma.threadKey.findMany({
      where: {
        userId,
        thread: {
          workspaceId
        }
      }
    });

    return res.json({ indexes, threadKeys });
  } catch (error) {
    console.error('[SearchIndex] Error fetching workspace indexes:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Récupérer les index d'un Thread
router.get('/thread/:threadId', async (req: Request, res: Response) => {
  try {
    const threadId = String(req.params.threadId);
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    // Seule condition avant ce correctif : être authentifié. Le threadId venant
    // du client atteignait Prisma sans aucun contrôle d'appartenance, ce qui
    // rendait l'index de n'importe quel salon de la plateforme lisible, toutes
    // organisations confondues (audit P5).
    const access = await requireThreadAccess(userId, threadId);
    if (!access.ok) {
      res.status(access.status).json({ error: access.error });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { threadId }
    });

    return res.json(indexes);
  } catch (error) {
    console.error('[SearchIndex] Error fetching thread indexes:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Récupérer les index personnels (DMs)
router.get('/user', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;

    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const indexes = await prisma.encryptedSearchIndex.findMany({
      where: { userId }
    });

    return res.json(indexes);
  } catch (error) {
    console.error('[SearchIndex] Error fetching user indexes:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// Créer ou Mettre à jour un index vectoriel
router.post('/', async (req: Request, res: Response) => {
  try {
    const userId = req.user?.sub;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const parsed = createIndexSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Validation Error' });
      return;
    }
    const { workspaceId, threadId, type, resourceId, encryptedBlob, iv, keyVersion } = parsed.data;

    if (workspaceId) {
      const access = await requireSpaceAccess(userId, workspaceId);
      if (!access.ok) {
        res.status(403).json({ error: 'Forbidden or Workspace not found' });
        return;
      }
    }

    // `threadId` n'était contrôlé nulle part : n'envoyer que lui contournait
    // l'unique garde et permettait d'empoisonner l'index du salon de n'importe
    // quelle organisation (audit P5).
    if (threadId) {
      const access = await requireThreadAccess(userId, threadId);
      if (!access.ok) {
        res.status(access.status).json({ error: access.error });
        return;
      }
    }

    const data = {
      workspaceId: workspaceId || null,
      threadId: threadId || null,
      userId: workspaceId ? null : userId,
      type,
      resourceId,
      encryptedBlob,
      iv
    };
    // Rotation des clés (14 §4.2) : un index de salon est chiffré sous la clé du salon, un index d'espace sous celle de
    // l'espace ; garde et écriture dans la même transaction. Un index personnel (DM) n'est pas concerné.
    const scope = threadId ? { kind: 'thread' as const, ref: threadId } : workspaceId ? { kind: 'space' as const, ref: workspaceId } : null;
    let index;
    if (scope) {
      const written = await inGuardedWrite(scope.kind, scope.ref, keyVersion, (tx) => tx.encryptedSearchIndex.create({ data }));
      if (!written.ok) {
        res.status(written.status).json({ error: written.error });
        return;
      }
      index = written.value;
    } else {
      index = await prisma.encryptedSearchIndex.create({ data });
    }

    return res.status(201).json(index);
  } catch (error) {
    console.error('[SearchIndex] Error saving index:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;

import { Router, Request, Response } from 'express';
import { z } from 'zod';
import type { prisma } from '@/lib/prisma.js';
import type { requireSpaceAccess, requireThreadAccess } from '@/utils/access.js';
import type { inGuardedWrite } from '@/services/keyRotation/keyRotationService.js';

/** Dépendances injectables : les tests du lot R7 les remplacent sans toucher aux modules partagés (pas de mock.module). */
export interface SearchIndexDeps {
  db: Pick<typeof prisma, 'encryptedSearchIndex' | 'threadKey' | 'thread'>;
  requireSpaceAccess: typeof requireSpaceAccess;
  requireThreadAccess: typeof requireThreadAccess;
  inGuardedWrite: typeof inGuardedWrite;
}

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

export function createSearchIndexRouter(deps: SearchIndexDeps): Router {
  const router = Router();
  const { db, requireSpaceAccess: spaceAccess, requireThreadAccess: threadAccess, inGuardedWrite: guardedWrite } = deps;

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
      const access = await spaceAccess(userId, workspaceId);
      if (!access.ok) {
        res.status(403).json({ error: 'Forbidden or Workspace not found' });
        return;
      }

      const threadKeys = await db.threadKey.findMany({
        where: {
          userId,
          thread: {
            workspaceId
          }
        }
      });

      // Seulement les entrées des salons dont l'utilisateur détient la clé (donc membre) : sans ce filtre, tout membre
      // de l'espace récupérait les blobs des salons privés qu'il ne peut pas lire (lot R7).
      const indexes = await db.encryptedSearchIndex.findMany({
        where: { workspaceId, threadId: { in: [...new Set(threadKeys.map((k) => k.threadId))] } }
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
      const access = await threadAccess(userId, threadId);
      if (!access.ok) {
        res.status(access.status).json({ error: access.error });
        return;
      }

      const indexes = await db.encryptedSearchIndex.findMany({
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

      const indexes = await db.encryptedSearchIndex.findMany({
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

      // Un message se retrouve par son salon pour être effacé avec lui : sans salon, l'entrée resterait orpheline.
      if (type === 'MESSAGE' && !threadId) {
        res.status(400).json({ error: 'Validation Error' });
        return;
      }

      if (workspaceId) {
        const access = await spaceAccess(userId, workspaceId);
        if (!access.ok) {
          res.status(403).json({ error: 'Forbidden or Workspace not found' });
          return;
        }
      }

      // `threadId` n'était contrôlé nulle part : n'envoyer que lui contournait
      // l'unique garde et permettait d'empoisonner l'index du salon de n'importe
      // quelle organisation (audit P5).
      if (threadId) {
        const access = await threadAccess(userId, threadId);
        if (!access.ok) {
          res.status(access.status).json({ error: access.error });
          return;
        }
      }

      // Le salon doit appartenir à l'espace annoncé : l'accès à l'un et à l'autre ne suffisait pas (lot R7).
      if (threadId && workspaceId) {
        const inSpace = await db.thread.findFirst({ where: { id: threadId, workspaceId }, select: { id: true } });
        if (!inSpace) {
          res.status(404).json({ error: 'Thread not found in this workspace' });
          return;
        }
      }

      const base = {
        workspaceId: workspaceId || null,
        threadId: threadId || null,
        userId: workspaceId ? null : userId,
        type,
        resourceId,
        encryptedBlob,
        iv,
      };
      // Rotation des clés (14 §4.2) : un index de salon est chiffré sous la clé du salon, un index d'espace sous celle de
      // l'espace ; garde et écriture dans la même transaction. Un index personnel (DM) n'est pas concerné.
      const scope = threadId ? { kind: 'thread' as const, ref: threadId } : workspaceId ? { kind: 'space' as const, ref: workspaceId } : null;
      let index;
      if (scope) {
        const written = await guardedWrite(scope.kind, scope.ref, keyVersion, async (tx, version) => {
          // Refuse d'indexer un message qui n'existe pas (ou plus) dans ce salon : sinon l'entrée ne serait jamais
          // effacée (la suppression du message est déjà passée). Vérifié sous la transaction de la garde.
          if (type === 'MESSAGE' && threadId) {
            const exists = await tx.message.findFirst({ where: { id: resourceId, threadId }, select: { id: true } });
            if (!exists) return null;
          }
          // Une ressource réindexée (message modifié, autre membre qui indexe) remplace ses entrées au lieu de
          // s'empiler : sinon l'ancien texte d'un message modifié resterait en base.
          if (threadId) await tx.encryptedSearchIndex.deleteMany({ where: { threadId, resourceId } });
          return tx.encryptedSearchIndex.create({ data: { ...base, keyVersion: version } });
        });
        if (!written.ok) {
          res.status(written.status).json({ error: written.error });
          return;
        }
        if (!written.value) {
          res.status(404).json({ error: 'Message not found in this thread' });
          return;
        }
        index = written.value;
      } else {
        index = await db.encryptedSearchIndex.create({ data: base });
      }

      return res.status(201).json(index);
    } catch (error) {
      console.error('[SearchIndex] Error saving index:', error);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  return router;
}

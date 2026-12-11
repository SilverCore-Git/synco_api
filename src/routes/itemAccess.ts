import { Router, Request, Response } from 'express';
import { getItemAccess, setItemAccess, itemAccessPutSchema, type ItemKind } from '@/services/itemAccessService.js';

/**
 * « Gérer les accès » d'un fichier ou d'un dossier de space — logique dans
 * services/itemAccessService.ts (partagée avec les outils IA).
 */

const router = Router();

const kindParam = (req: Request): ItemKind | null =>
  req.params.kind === 'files' ? 'file' : req.params.kind === 'folders' ? 'folder' : null;

// GET /api/orgs/:orgId/:kind(files|folders)/:itemId/access
router.get('/:orgId/:kind/:itemId/access', async (req: Request, res: Response): Promise<void> => {
  try {
    const kind = kindParam(req);
    if (!kind) { res.status(404).json({ error: 'Not found' }); return; }

    const result = await getItemAccess(req.user!.sub, String(req.params.orgId), kind, String(req.params.itemId));
    if (!result.ok) { res.status(result.status).json({ error: result.error }); return; }

    res.json(result.data);
  } catch (error) {
    console.error('GET item access Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// PUT /api/orgs/:orgId/:kind(files|folders)/:itemId/access
router.put('/:orgId/:kind/:itemId/access', async (req: Request, res: Response): Promise<void> => {
  try {
    const kind = kindParam(req);
    if (!kind) { res.status(404).json({ error: 'Not found' }); return; }

    const parsed = itemAccessPutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Données invalides', details: parsed.error.flatten() });
      return;
    }

    const result = await setItemAccess(req.user!.sub, String(req.params.orgId), kind, String(req.params.itemId), parsed.data.access);
    if (!result.ok) {
      res.status(result.status).json('body' in result ? result.body : { error: result.error });
      return;
    }

    res.json(result.data);
  } catch (error) {
    console.error('PUT item access Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

export default router;

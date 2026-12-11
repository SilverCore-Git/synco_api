import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { searchMentions, getMentionFile, getMentionFolder, resolveMentions } from '@/services/mentionsService.js';

const router = Router();

const searchQuerySchema = z.object({
    q: z.string().max(200).optional().default(''),
    types: z.string().optional().default('user,thread,task,file,folder,role'),
    orgId: z.string(),
    spaceId: z.string().optional(),
});

router.get('/search', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsed = searchQuerySchema.safeParse(req.query);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid query' });
            return;
        }
        const { q, orgId, spaceId } = parsed.data;
        const types = new Set(parsed.data.types.split(',').map(t => t.trim()));

        const result = await searchMentions(userId, { q, orgId, spaceId, types });
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        res.json(result.data);
    } catch (error) {
        console.error('[mentions/search]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const fileParamsSchema = z.object({ fileId: z.string().min(1) });
const fileQuerySchema = z.object({ orgId: z.string() });

// Contrepartie de GET /api/tasks/:orgId/tasks/:taskId (déjà utilisé pour
// afficher une TaskCard réelle) mais pour StoredFile — nécessaire pour que le
// chat puisse embarquer le vrai FileCard.vue (pas une carte HTML statique) :
// il lui faut le modèle complet, pas juste {label, spaceId} de /resolve.
// Même contrôle par-fichier que /resolve : un lecteur peut avoir un accès
// restreint à ce fichier précis même s'il est membre de l'espace.
router.get('/file/:fileId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsedParams = fileParamsSchema.safeParse(req.params);
        const parsedQuery = fileQuerySchema.safeParse(req.query);
        if (!parsedParams.success || !parsedQuery.success) {
            res.status(400).json({ error: 'Invalid request' });
            return;
        }

        const result = await getMentionFile(userId, parsedQuery.data.orgId, parsedParams.data.fileId);
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        res.json(result.data);
    } catch (error) {
        console.error('[mentions/file]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const folderParamsSchema = z.object({ folderId: z.string().min(1) });

// Contrepartie de GET /api/mentions/file/:fileId pour un dossier — modèle
// complet nécessaire au FolderRefCard affiché dans le chat (voir
// MarkdownRender.vue), pas juste {label, spaceId} de /resolve.
router.get('/folder/:folderId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsedParams = folderParamsSchema.safeParse(req.params);
        const parsedQuery = fileQuerySchema.safeParse(req.query);
        if (!parsedParams.success || !parsedQuery.success) {
            res.status(400).json({ error: 'Invalid request' });
            return;
        }

        const result = await getMentionFolder(userId, parsedQuery.data.orgId, parsedParams.data.folderId);
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        res.json(result.data);
    } catch (error) {
        console.error('[mentions/folder]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

const resolveBodySchema = z.object({
    orgId: z.string(),
    items: z.array(z.object({
        type: z.enum(['user', 'thread', 'task', 'file', 'folder', 'role']),
        id: z.string().min(1),
    })).max(100),
});

// Point d'anti-fuite : la résolution se fait par LECTEUR (req.user), jamais en
// faisant confiance au sidecar `references[]` de l'émetteur (voir le service).
router.post('/resolve', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsed = resolveBodySchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Invalid body' });
            return;
        }

        const result = await resolveMentions(userId, parsed.data.orgId, parsed.data.items);
        if (!result.ok) {
            res.status(result.status).json({ error: result.error });
            return;
        }
        res.json(result.data);
    } catch (error) {
        console.error('[mentions/resolve]', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;

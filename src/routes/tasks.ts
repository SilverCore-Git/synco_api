import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkTodoEnabled } from '../middleware/todoModule.js';
import { createTask, updateTask, deleteTask, getTask, listMyTasks, listSpaceTodoLists, listMyArchivedTasks, listSpaceArchivedTasks, reorderMyTasks, createTodoList, updateTodoList, deleteTodoList, createTaskInList, listTags, createTag, updateTag, deleteTag, linkFileToTask, unlinkFileFromTask } from '../services/tasksService.js';
import { referencesSidecarSchema } from '../validators/index.js';

const router = Router();
router.use(authMiddleware);


// Schemas
const createListSchema = z.object({
    title: z.string().min(1).max(200),
    description: z.string().max(5000).optional().nullable(),
    spaceId: z.string().optional().nullable(),
    assigneeId: z.string().optional().nullable(),
});

const updateListSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional().nullable(),
    assigneeId: z.string().optional().nullable(),
});

const createTaskSchema = z.object({
    title: z.string().min(1).max(200),
    description: z.string().max(5000).optional().nullable(),
    status: z.enum(['TODO', 'IN_PROGRESS', 'DONE']).default('TODO'),
    dueDate: z.string().datetime().optional().nullable(),
    assigneeIds: z.array(z.string()).max(200).optional(),
    tagIds: z.array(z.string()).max(20).optional(),
    spaceId: z.string().optional().nullable(),
    parentTaskId: z.string().optional().nullable(),
    references: referencesSidecarSchema.optional()
});

const updateTaskSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional().nullable(),
    status: z.enum(['TODO', 'IN_PROGRESS', 'DONE']).optional(),
    dueDate: z.string().datetime().optional().nullable(),
    assigneeIds: z.array(z.string()).max(200).optional(),
    tagIds: z.array(z.string()).max(20).optional(),
    todoListId: z.string().optional().nullable(), // For moving tasks between lists
    archived: z.boolean().optional(),
    stackId: z.string().uuid().optional().nullable(), // Pile Kanban (null = hors pile)
    spaceId: z.string().optional().nullable(), // Déplacer la tâche (null = Général)
    references: referencesSidecarSchema.optional()
});

const taskOrderSchema = z.object({
    orderedTaskIds: z.array(z.string()).min(1).max(1000)
});

const createTagSchema = z.object({
    name: z.string().min(1).max(40),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional()
});

const updateTagSchema = z.object({
    name: z.string().min(1).max(40).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional()
});

// GET /:orgId/lists/me
router.get('/:orgId/lists/me', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;

        const result = await listMyTasks(userId, orgId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/spaces/:spaceId/lists
router.get('/:orgId/spaces/:spaceId/lists', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, spaceId } = req.params;
        const userId = req.user!.sub;

        const result = await listSpaceTodoLists(userId, orgId, spaceId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/archived/me - Tâches archivées visibles par l'utilisateur (hors espace)
router.get('/:orgId/archived/me', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;

        const result = await listMyArchivedTasks(userId, orgId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/spaces/:spaceId/archived - Tâches archivées d'un espace
router.get('/:orgId/spaces/:spaceId/archived', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, spaceId } = req.params;
        const userId = req.user!.sub;

        const result = await listSpaceArchivedTasks(userId, orgId, spaceId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/task-order - Ordre personnel de l'utilisateur pour ses tâches de cette organisation
router.get('/:orgId/task-order', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;

        const orders = await prisma.taskOrder.findMany({
            where: { userId, task: { organizationId: orgId } },
            select: { taskId: true, position: true }
        });

        res.json(Object.fromEntries(orders.map(o => [o.taskId, o.position])));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// PUT /:orgId/task-order - Réordonne les tâches d'une colonne pour l'utilisateur courant uniquement
router.put('/:orgId/task-order', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;
        const { orderedTaskIds } = taskOrderSchema.parse(req.body);

        const result = await reorderMyTasks(userId, orgId, orderedTaskIds);
        if (!result.ok) return res.status(result.status).json({ error: result.error });

        res.status(204).send();
    } catch (error) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: (error as any).errors });
        } else {
            console.error('[PUT /task-order]', error);
            res.status(500).json({ error: 'Server error' });
        }
    }
});

// GET /:orgId/tasks/:taskId
router.get('/:orgId/tasks/:taskId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, taskId } = req.params;
        const userId = req.user!.sub;
        const result = await getTask(userId, orgId, taskId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/lists
router.post('/:orgId/lists', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;
        const validated = createListSchema.parse(req.body);

        const result = await createTodoList(userId, orgId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(201).json(result.data);
    } catch (error) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: (error as any).errors });
        } else {
            console.error('[POST /lists]', error);
            res.status(500).json({ error: 'Server error' });
        }
    }
});

// PUT /:orgId/lists/:listId
router.put('/:orgId/lists/:listId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, listId } = req.params;
        const userId = req.user!.sub;
        const validated = updateListSchema.parse(req.body);

        const result = await updateTodoList(userId, orgId, listId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/lists/:listId
router.delete('/:orgId/lists/:listId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, listId } = req.params;
        const userId = req.user!.sub;

        const result = await deleteTodoList(userId, orgId, listId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(204).send();
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/lists/:listId/tasks
router.post('/:orgId/lists/:listId/tasks', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, listId } = req.params;
        const userId = req.user!.sub;
        const validated = createTaskSchema.parse(req.body);

        const result = await createTaskInList(userId, orgId, listId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(201).json(result.data);
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/tasks
router.post('/:orgId/tasks', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;
        const validated = createTaskSchema.parse(req.body);

        const result = await createTask(userId, orgId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(201).json(result.data);
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// PUT /:orgId/tasks/:taskId
router.put('/:orgId/tasks/:taskId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, taskId } = req.params;
        const userId = req.user!.sub;
        const validated = updateTaskSchema.parse(req.body);

        const result = await updateTask(userId, orgId, taskId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error("PUT TASK ERROR:", error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/tasks/:taskId
router.delete('/:orgId/tasks/:taskId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, taskId } = req.params;
        const userId = req.user!.sub;

        const result = await deleteTask(userId, orgId, taskId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(204).send();
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// ── Tags ─────────────────────────────────────────────────────────────
// Tags à l'échelle de l'organisation (partagés entre tâches personnelles et
// tâches d'espace) : n'importe quel membre peut en créer, mais seul le
// créateur ou un admin peut renommer/supprimer un tag partagé.

// GET /:orgId/tags
router.get('/:orgId/tags', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;

        const result = await listTags(userId, orgId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error('[GET /tags]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// POST /:orgId/tags
router.post('/:orgId/tags', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;
        const validated = createTagSchema.parse(req.body);

        const result = await createTag(userId, orgId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(201).json(result.data);
    } catch (error: any) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: (error as any).errors });
        } else {
            console.error('[POST /tags]', error);
            res.status(500).json({ error: 'Server error' });
        }
    }
});

// PUT /:orgId/tags/:tagId
router.put('/:orgId/tags/:tagId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, tagId } = req.params;
        const userId = req.user!.sub;
        const validated = updateTagSchema.parse(req.body);

        const result = await updateTag(userId, orgId, tagId, validated);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error: any) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: (error as any).errors });
        } else {
            console.error('[PUT /tags]', error);
            res.status(500).json({ error: 'Server error' });
        }
    }
});

// DELETE /:orgId/tags/:tagId
router.delete('/:orgId/tags/:tagId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, tagId } = req.params;
        const userId = req.user!.sub;

        const result = await deleteTag(userId, orgId, tagId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(204).send();
    } catch (error) {
        console.error('[DELETE /tags]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// ── Fichiers liés (référence vers le gestionnaire de fichiers) ─────────
// Le lien ne possède pas le fichier : le supprimer ne supprime jamais le
// fichier réel, à la différence des pièces jointes (attachments) ci-dessus.

// POST /:orgId/tasks/:taskId/files/:fileId
router.post('/:orgId/tasks/:taskId/files/:fileId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, taskId, fileId } = req.params;
        const userId = req.user!.sub;

        const result = await linkFileToTask(userId, orgId, taskId, fileId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(201).json(result.data);
    } catch (error) {
        console.error('[POST /tasks/:taskId/files/:fileId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/tasks/:taskId/files/:fileId
router.delete('/:orgId/tasks/:taskId/files/:fileId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, taskId, fileId } = req.params;
        const userId = req.user!.sub;

        const result = await unlinkFileFromTask(userId, orgId, taskId, fileId);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.status(204).send();
    } catch (error) {
        console.error('[DELETE /tasks/:taskId/files/:fileId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

export default router;

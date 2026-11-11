import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkTodoEnabled } from '../middleware/todoModule.js';
import { io } from '../websocket/ws.js';
import { createAndSendNotification } from '../services/notificationService.js';
import { getUserMaxRolePosition, createTask, updateTask, deleteTask, getTask, listMyTasks, filterOrgTagIds, canEditTask, canEditTodoList, actsAsTaskCreator, notifyTaskAssignment, canAccessTaskScope, emitTaskEvent } from '../services/tasksService.js';
import { referencesSidecarSchema } from '../validators/index.js';
import { recordTaskEvents, creationEvents } from '../services/taskEvents.js';
import { getSpaceTaskStats } from '../services/spaceStats/index.js';
import { statsQuerySchema } from '../services/spaceStats/period.js';

const router = Router();
router.use(authMiddleware);

import getPermission from '../utils/getPermission.js';
import { canAccessStoredFile } from '@/cdn/fileAccess.js';
import { filterOrgMemberIds } from '../utils/orgMembership.js';

const tagSelect = { id: true, name: true, color: true, creatorId: true } as const;
const linkedFileSelect = { id: true, originalName: true, mimeType: true, size: true, folderId: true } as const;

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

        // Membre de l'espace, pas seulement de l'org (audit QA8).
        const perm = await canAccessTaskScope(userId, orgId, spaceId);
        if (!perm) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        const lists = await prisma.todoList.findMany({
            where: {
                organizationId: orgId,
                spaceId: spaceId
            },
            include: {
                assignee: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                tasks: {
                    // Défense en profondeur, même raison que listMyTasks (audit QA15).
                    where: { archived: false, organizationId: orgId },
                    include: {
                        assignees: { select: { id: true, name: true, avatarUrl: true } },
                        creator: { select: { id: true, name: true, avatarUrl: true } },
                        subtasks: { include: { assignees: { select: { id: true, name: true, avatarUrl: true } } } },
                        parentTask: { select: { id: true, title: true } },
                        tags: { select: tagSelect },
                        _count: { select: { attachments: true } }
                    },
                    orderBy: { createdAt: 'desc' }
                }
            },
            orderBy: { createdAt: 'asc' }
        });

        const unlistedTasks = await prisma.task.findMany({
            where: {
                organizationId: orgId,
                spaceId: spaceId,
                todoListId: null,
                archived: false
            },
            include: {
                assignees: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                subtasks: { include: { assignees: { select: { id: true, name: true, avatarUrl: true } } } },
                parentTask: { select: { id: true, title: true } },
                tags: { select: tagSelect },
                _count: { select: { attachments: true } }
            },
            orderBy: { createdAt: 'desc' }
        });

        res.json({ lists, unlistedTasks });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/spaces/:spaceId/stats - Statistiques des tâches de l'espace
router.get('/:orgId/spaces/:spaceId/stats', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const parsed = statsQuerySchema.safeParse(req.query);
        if (!parsed.success) return res.status(400).json({ error: 'Paramètres invalides.' });
        const result = await getSpaceTaskStats(req.user!.sub, String(req.params.orgId), String(req.params.spaceId), parsed.data);
        if (!result.ok) return res.status(result.status).json({ error: result.error });
        res.json(result.data);
    } catch (error) {
        console.error('[tasks/stats]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

// GET /:orgId/archived/me - Tâches archivées visibles par l'utilisateur (hors espace)
router.get('/:orgId/archived/me', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId } = req.params;
        const userId = req.user!.sub;

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const archivedTasks = await prisma.task.findMany({
            where: {
                organizationId: orgId,
                archived: true,
                OR: [
                    { assignees: { some: { id: userId } } },
                    { creatorId: userId, spaceId: null }
                ]
            },
            include: {
                assignees: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                space: { select: { id: true, name: true } },
                todoList: { select: { id: true, title: true } },
                parentTask: { select: { id: true, title: true } },
                tags: { select: tagSelect }
            },
            orderBy: { archivedAt: 'desc' }
        });

        res.json({ archivedTasks });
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

        const perm = await canAccessTaskScope(userId, orgId, spaceId);
        if (!perm) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        const archivedTasks = await prisma.task.findMany({
            where: {
                organizationId: orgId,
                spaceId: spaceId,
                archived: true
            },
            include: {
                assignees: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                todoList: { select: { id: true, title: true } },
                parentTask: { select: { id: true, title: true } },
                tags: { select: tagSelect }
            },
            orderBy: { archivedAt: 'desc' }
        });

        res.json({ archivedTasks });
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

        const member = await prisma.orgMember.findFirst({ where: { organizationId: orgId, userId } });
        if (!member) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const validCount = await prisma.task.count({ where: { id: { in: orderedTaskIds }, organizationId: orgId } });
        if (validCount !== orderedTaskIds.length) {
            return res.status(400).json({ error: 'Une ou plusieurs tâches sont invalides.' });
        }

        await prisma.$transaction(
            orderedTaskIds.map((taskId, index) =>
                prisma.taskOrder.upsert({
                    where: { userId_taskId: { userId, taskId } },
                    create: { userId, taskId, position: index },
                    update: { position: index }
                })
            )
        );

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

        const perm = await canAccessTaskScope(userId, orgId, validated.spaceId);
        if (!perm) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        const validAssigneeIds = validated.assigneeId ? await filterOrgMemberIds(orgId, [validated.assigneeId]) : [];
        const assigneeId = validAssigneeIds[0] ?? null;

        const list = await prisma.todoList.create({
            data: {
                ...validated,
                assigneeId,
                creatorId: userId,
                organizationId: orgId
            },
            include: {
                assignee: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                tasks: true
            }
        });

        if (assigneeId && assigneeId !== userId) {
            const notification = await createAndSendNotification({
                userId: assigneeId,
                senderId: userId,
                type: 'TASK_ASSIGNED',
                title: 'Nouvelle liste de tâches',
                body: `Une liste de tâches vous a été assignée : ${list.title}`,
                data: {
                    listId: list.id,
                    spaceId: list.spaceId || undefined,
                    orgId: orgId,
                    route: list.spaceId ? `/${orgId}/${list.spaceId}/tasks` : `/${orgId}/tasks`
                }
            });
            io.to(`user:${assigneeId}`).emit('notification:push', notification);
        }

        res.status(201).json(list);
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

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const existingList = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
        if (!existingList) return res.status(404).json({ error: 'List not found' });
        if (!(await canAccessTaskScope(userId, orgId, existingList.spaceId))) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        if (!(await canEditTodoList(userId, orgId, existingList, 'update'))) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de modifier cette liste." });
        }

        const list = await prisma.todoList.update({
            where: { id: listId },
            data: validated,
            include: {
                assignee: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } }
            }
        });
        res.json(list);
    } catch (error) {
        res.status(500).json({ error: 'Server error' });
    }
});

// DELETE /:orgId/lists/:listId
router.delete('/:orgId/lists/:listId', checkTodoEnabled, async (req: Request | any, res: Response | any) => {
    try {
        const { orgId, listId } = req.params;
        const userId = req.user!.sub;

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const existingList = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
        if (!existingList) return res.status(404).json({ error: 'List not found' });
        if (!(await canAccessTaskScope(userId, orgId, existingList.spaceId))) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        if (!(await canEditTodoList(userId, orgId, existingList, 'delete'))) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de supprimer cette liste." });
        }

        await prisma.todoList.delete({ where: { id: listId } });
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

        const membership = await canAccessTaskScope(userId, orgId, validated.spaceId);
        if (!membership) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        const list = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
        if (!list) return res.status(404).json({ error: 'List not found' });
        // La liste peut appartenir à un autre espace que celui déclaré.
        if (!(await canAccessTaskScope(userId, orgId, list.spaceId))) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        // Même règle que createTask() : TASK_CREATE, résolu sur le space visé.
        const createPerm = await getPermission(userId, { orgId, spaceId: validated.spaceId ?? undefined });
        if (!validated.parentTaskId && !createPerm?.isOwner && !createPerm?.permissions['TASK_CREATE']) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de créer une tâche." });
        }

        const { assigneeIds, tagIds, parentTaskId, ...taskData } = validated;

        if (parentTaskId) {
            const parentTask = await prisma.task.findFirst({ where: { id: parentTaskId, organizationId: orgId } });
            if (!parentTask) return res.status(404).json({ error: 'Parent task not found' });

            const isCreator = await actsAsTaskCreator(userId, parentTask);
            const perm = await getPermission(userId, { orgId, spaceId: parentTask.spaceId ?? undefined });

            if (!isCreator && !perm?.isOwner) {
                if (!perm?.permissions['TASK_SUBTASK_ALL']) {
                    if (perm?.permissions['TASK_SUBTASK_LOWER']) {
                        const myPosition = await getUserMaxRolePosition(orgId, userId);
                        const creatorPosition = await getUserMaxRolePosition(orgId, parentTask.creatorId);
                        if (myPosition <= creatorPosition) {
                            return res.status(403).json({ error: 'Vous ne pouvez créer des sous-tâches que sur les tâches de rôles inférieurs.' });
                        }
                    } else {
                        return res.status(403).json({ error: 'Vous n\'avez pas la permission de créer une sous-tâche.' });
                    }
                }
            }
        }

        const validAssigneeIds = assigneeIds ? await filterOrgMemberIds(orgId, assigneeIds) : undefined;
        const validTagIds = tagIds ? await filterOrgTagIds(orgId, tagIds) : undefined;

        const task = await prisma.task.create({
            data: {
                ...taskData,
                parentTaskId,
                todoListId: listId,
                creatorId: userId,
                organizationId: orgId,
                assignees: validAssigneeIds ? { connect: validAssigneeIds.map(id => ({ id })) } : undefined,
                tags: validTagIds ? { connect: validTagIds.map(id => ({ id })) } : undefined
            },
            include: {
                assignees: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                subtasks: true,
                parentTask: { select: { id: true, title: true } },
                tags: { select: tagSelect }
            }
        });

        await recordTaskEvents(task, userId, creationEvents(task.status, validAssigneeIds ?? []));

        if (validAssigneeIds && validAssigneeIds.length > 0) {
            await notifyTaskAssignment(task, validAssigneeIds, userId);
        }

        emitTaskEvent('todo-added', task, { task });

        res.status(201).json(task);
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

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const tags = await prisma.tag.findMany({
            where: { organizationId: orgId },
            select: tagSelect,
            orderBy: { name: 'asc' }
        });

        res.json(tags);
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

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const tag = await prisma.tag.create({
            data: {
                name: validated.name.trim(),
                color: validated.color || '#6366f1',
                organizationId: orgId,
                creatorId: userId
            },
            select: tagSelect
        });

        res.status(201).json(tag);
    } catch (error: any) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: (error as any).errors });
        } else if (error?.code === 'P2002') {
            res.status(409).json({ error: 'Un tag avec ce nom existe déjà.' });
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

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const existingTag = await prisma.tag.findFirst({ where: { id: tagId, organizationId: orgId } });
        if (!existingTag) return res.status(404).json({ error: 'Tag not found' });

        if (existingTag.creatorId !== userId && !perm.isOwner && !perm.permissions['TASK_UPDATE_ALL']) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de modifier ce tag." });
        }

        const tag = await prisma.tag.update({
            where: { id: tagId },
            data: {
                ...(validated.name ? { name: validated.name.trim() } : {}),
                ...(validated.color ? { color: validated.color } : {})
            },
            select: tagSelect
        });

        res.json(tag);
    } catch (error: any) {
        if (error instanceof z.ZodError) {
            res.status(400).json({ error: 'Invalid data', details: (error as any).errors });
        } else if (error?.code === 'P2002') {
            res.status(409).json({ error: 'Un tag avec ce nom existe déjà.' });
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

        const perm = await getPermission(userId, { orgId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const existingTag = await prisma.tag.findFirst({ where: { id: tagId, organizationId: orgId } });
        if (!existingTag) return res.status(404).json({ error: 'Tag not found' });

        if (existingTag.creatorId !== userId && !perm.isOwner && !perm.permissions['TASK_UPDATE_ALL']) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de supprimer ce tag." });
        }

        await prisma.tag.delete({ where: { id: tagId } });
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

        const task = await prisma.task.findFirst({ where: { id: taskId, organizationId: orgId } });
        if (!task) return res.status(404).json({ error: 'Task not found' });

        const file = await prisma.storedFile.findFirst({ where: { id: fileId, orgId }, select: linkedFileSelect });
        if (!file) return res.status(404).json({ error: 'File not found' });

        // Lier un fichier ne demande qu'un accès en lecture à la tâche et au
        // fichier — contrairement à unlink (voir DELETE ci-dessous), qui
        // suit la même règle que la modification de la tâche.
        // Accès à l'espace de la tâche ET au fichier lui-même : lier une
        // pièce jointe de DM ou un fichier d'un autre espace l'exposait à
        // tous les lecteurs de la tâche (audits QA8 / QI5).
        if (!(await canAccessTaskScope(userId, orgId, task.spaceId))) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });
        const scope = await prisma.storedFile.findUnique({
            where: { id: fileId },
            select: { id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, taskId: true, folderId: true },
        });
        if (!scope || !(await canAccessStoredFile(userId, scope, 'READ'))) return res.status(403).json({ error: 'Accès refusé à ce fichier.' });

        const link = await prisma.taskFileLink.upsert({
            where: { taskId_fileId: { taskId, fileId } },
            create: { taskId, fileId, addedById: userId },
            update: {}
        });

        res.status(201).json({ id: link.id, taskId, fileId, file: { ...file, size: Number(file.size) } });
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

        const task = await prisma.task.findFirst({ where: { id: taskId, organizationId: orgId } });
        if (!task) return res.status(404).json({ error: 'Task not found' });
        if (!(await canAccessTaskScope(userId, orgId, task.spaceId))) return res.status(403).json({ error: "Vous n'avez pas accès à cet espace." });

        if (!(await canEditTask(userId, orgId, task))) {
            return res.status(403).json({ error: "Vous n'avez pas la permission de modifier cette tâche." });
        }

        await prisma.taskFileLink.deleteMany({ where: { taskId, fileId } });
        res.status(204).send();
    } catch (error) {
        console.error('[DELETE /tasks/:taskId/files/:fileId]', error);
        res.status(500).json({ error: 'Server error' });
    }
});

export default router;

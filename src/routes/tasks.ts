import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import authMiddleware from '../middleware/authMiddleware.js';
import { checkTodoEnabled } from '../middleware/todoModule.js';
import { io } from '../websocket/ws.js';
import { createAndSendNotification } from '../services/notificationService.js';
import { getUserMaxRolePosition, createTask, updateTask, deleteTask, getTask, listMyTasks } from '../services/tasksService.js';

const router = Router();
router.use(authMiddleware);

import getPermission from '../utils/getPermission.js';
import { filterOrgMemberIds } from '../utils/orgMembership.js';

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
    spaceId: z.string().optional().nullable(),
    parentTaskId: z.string().optional().nullable()
});

const updateTaskSchema = z.object({
    title: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional().nullable(),
    status: z.enum(['TODO', 'IN_PROGRESS', 'DONE']).optional(),
    dueDate: z.string().datetime().optional().nullable(),
    assigneeIds: z.array(z.string()).max(200).optional(),
    todoListId: z.string().optional().nullable(), // For moving tasks between lists
    archived: z.boolean().optional()
});

const taskOrderSchema = z.object({
    orderedTaskIds: z.array(z.string()).min(1).max(1000)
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

        const perm = await getPermission(userId, { orgId, spaceId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const lists = await prisma.todoList.findMany({
            where: {
                organizationId: orgId,
                spaceId: spaceId
            },
            include: {
                assignee: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                tasks: {
                    where: { archived: false },
                    include: {
                        assignees: { select: { id: true, name: true, avatarUrl: true } },
                        creator: { select: { id: true, name: true, avatarUrl: true } },
                        subtasks: { include: { assignees: { select: { id: true, name: true, avatarUrl: true } } } },
                        parentTask: { select: { id: true, title: true } }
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
                parentTask: { select: { id: true, title: true } }
            },
            orderBy: { createdAt: 'desc' }
        });

        res.json({ lists, unlistedTasks });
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
                parentTask: { select: { id: true, title: true } }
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

        const perm = await getPermission(userId, { orgId, spaceId });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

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
                parentTask: { select: { id: true, title: true } }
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

        const perm = await getPermission(userId, { orgId, spaceId: validated.spaceId || undefined });
        if (!perm) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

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
            await prisma.notification.create({
                data: {
                    userId: assigneeId,
                    senderId: userId,
                    type: 'CUSTOM',
                    title: 'Nouvelle liste de tâches',
                    body: `Une liste de tâches vous a été assignée : ${list.title}`
                }
            });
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

        const result = await prisma.todoList.deleteMany({ where: { id: listId, organizationId: orgId } });
        if (result.count === 0) return res.status(404).json({ error: 'List not found' });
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

        const membership = await getPermission(userId, { orgId, spaceId: validated.spaceId || undefined });
        if (!membership) return res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });

        const list = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
        if (!list) return res.status(404).json({ error: 'List not found' });

        const { assigneeIds, parentTaskId, ...taskData } = validated;

        if (parentTaskId) {
            const parentTask = await prisma.task.findFirst({ where: { id: parentTaskId, organizationId: orgId } });
            if (!parentTask) return res.status(404).json({ error: 'Parent task not found' });

            const isCreator = parentTask.creatorId === userId;
            const perm = await getPermission(userId, { orgId });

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

        const task = await prisma.task.create({
            data: {
                ...taskData,
                parentTaskId,
                todoListId: listId,
                creatorId: userId,
                organizationId: orgId,
                assignees: validAssigneeIds ? { connect: validAssigneeIds.map(id => ({ id })) } : undefined
            },
            include: {
                assignees: { select: { id: true, name: true, avatarUrl: true } },
                creator: { select: { id: true, name: true, avatarUrl: true } },
                subtasks: true,
                parentTask: { select: { id: true, title: true } }
            }
        });

        if (validAssigneeIds && validAssigneeIds.length > 0) {
            for (const assigneeId of validAssigneeIds) {
                if (assigneeId !== userId) {
                    await createAndSendNotification({
                        userId: assigneeId,
                        senderId: userId,
                        type: 'CUSTOM',
                        title: 'Nouvelle tâche',
                        body: `Une tâche vous a été assignée : ${task.title}`,
                        data: { type: 'TASK_UPDATE' }
                    });
                    // Only emit specific user event if needed, but emitting to org is better
                }
            }
        }
        
        // Broadcast to org
        io.to(`org:${orgId}`).emit('todo-added', { task });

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

export default router;

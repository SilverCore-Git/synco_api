import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { filterOrgMemberIds } from '@/utils/orgMembership.js';
import { io } from '@/websocket/ws.js';
import { createAndSendNotification } from './notificationService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

const userSelect = { id: true, name: true, avatarUrl: true } as const;

/**
 * Notifie chaque assigné (in-app persistée + push FCM/APNS via
 * createAndSendNotification, + événement socket temps réel pour les
 * utilisateurs déjà connectés) — point d'entrée unique partagé par la
 * création, la mise à jour et la route de création de tâche dans une liste.
 */
export async function notifyTaskAssignment(
    task: { id: string; title: string; spaceId?: string | null; organizationId: string },
    assigneeIds: string[],
    actorId: string
): Promise<void> {
    const route = task.spaceId ? `/${task.organizationId}/${task.spaceId}/tasks` : `/${task.organizationId}/tasks`;

    for (const assigneeId of assigneeIds) {
        if (assigneeId === actorId) continue;

        const notification = await createAndSendNotification({
            userId: assigneeId,
            senderId: actorId,
            type: 'TASK_ASSIGNED',
            title: 'Nouvelle tâche',
            body: `Une tâche vous a été assignée : ${task.title}`,
            data: {
                taskId: task.id,
                spaceId: task.spaceId || undefined,
                orgId: task.organizationId,
                route
            }
        });

        io.to(`user:${assigneeId}`).emit('notification:push', notification);
    }
}

const taskInclude = {
    assignees: { select: userSelect },
    creator: { select: userSelect },
    subtasks: true,
    parentTask: { select: { id: true, title: true } },
} as const;

/** Position hiérarchique maximale d'un utilisateur dans l'org (owner = 9999, sinon max des rôles). */
export async function getUserMaxRolePosition(orgId: string, userId: string): Promise<number> {
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { ownerId: true } });
    if (org?.ownerId === userId) return 9999;

    const member = await prisma.orgMember.findFirst({
        where: { organizationId: orgId, userId },
        include: {
            memberRoles: {
                include: { role: { select: { position: true } } }
            }
        }
    });
    if (!member) return -1;
    if (member.memberRoles.length === 0) {
        const sysRole = await prisma.role.findFirst({ where: { orgId, name: 'MEMBER', isSystem: true } });
        return sysRole ? sysRole.position : 10;
    }
    return Math.max(...member.memberRoles.map(mr => mr.role.position));
}

export interface CreateTaskInput {
    title: string;
    description?: string | null;
    status?: 'TODO' | 'IN_PROGRESS' | 'DONE';
    dueDate?: string | null;
    assigneeIds?: string[];
    spaceId?: string | null;
    parentTaskId?: string | null;
}

export async function createTask(userId: string, orgId: string, input: CreateTaskInput): Promise<ServiceResult<any>> {
    const { assigneeIds, parentTaskId, ...taskData } = input;

    const membership = await getPermission(userId, { orgId, spaceId: input.spaceId || undefined });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    if (parentTaskId) {
        const parentTask = await prisma.task.findFirst({ where: { id: parentTaskId, organizationId: orgId } });
        if (!parentTask) return fail(404, 'Parent task not found');

        const isCreator = parentTask.creatorId === userId;
        const perm = await getPermission(userId, { orgId });

        if (!isCreator && !perm?.isOwner) {
            if (!perm?.permissions['TASK_SUBTASK_ALL']) {
                if (perm?.permissions['TASK_SUBTASK_LOWER']) {
                    const myPosition = await getUserMaxRolePosition(orgId, userId);
                    const creatorPosition = await getUserMaxRolePosition(orgId, parentTask.creatorId);
                    if (myPosition <= creatorPosition) {
                        return fail(403, 'Vous ne pouvez créer des sous-tâches que sur les tâches de rôles inférieurs.');
                    }
                } else {
                    return fail(403, "Vous n'avez pas la permission de créer une sous-tâche.");
                }
            }
        }
    }

    const validAssigneeIds = assigneeIds ? await filterOrgMemberIds(orgId, assigneeIds) : undefined;

    const task = await prisma.task.create({
        data: {
            ...taskData,
            parentTaskId,
            creatorId: userId,
            organizationId: orgId,
            assignees: validAssigneeIds ? { connect: validAssigneeIds.map(id => ({ id })) } : undefined
        },
        include: taskInclude
    });

    if (validAssigneeIds && validAssigneeIds.length > 0) {
        await notifyTaskAssignment(task, validAssigneeIds, userId);
    }

    io.to(`org:${orgId}`).emit('todo-added', { task });

    return ok(task);
}

export interface UpdateTaskInput {
    title?: string;
    description?: string | null;
    status?: 'TODO' | 'IN_PROGRESS' | 'DONE';
    dueDate?: string | null;
    assigneeIds?: string[];
    todoListId?: string | null;
    archived?: boolean;
}

export async function updateTask(userId: string, orgId: string, taskId: string, input: UpdateTaskInput): Promise<ServiceResult<any>> {
    const existingTask = await prisma.task.findFirst({
        where: { id: taskId, organizationId: orgId },
        include: { assignees: { select: { id: true } } }
    });
    if (!existingTask) return fail(404, 'Task not found');

    const isCreator = existingTask.creatorId === userId;
    const perm = await getPermission(userId, { orgId });

    if (!isCreator && !perm?.isOwner) {
        const { assigneeIds, ...taskData } = input;
        const statusLikeKeys = ['status', 'archived'];
        const onlyStatusUpdate = Object.keys(taskData).length > 0 && Object.keys(taskData).every(k => statusLikeKeys.includes(k)) && !assigneeIds;

        if (onlyStatusUpdate) {
            if (!perm?.permissions['TASK_STATUS_ALL']) {
                if (perm?.permissions['TASK_STATUS_LOWER']) {
                    const myPosition = await getUserMaxRolePosition(orgId, userId);
                    const creatorPosition = await getUserMaxRolePosition(orgId, existingTask.creatorId);
                    if (myPosition <= creatorPosition) return fail(403, 'Vous ne pouvez modifier le statut que des tâches de rôles inférieurs.');
                } else {
                    return fail(403, "Vous n'avez pas la permission de modifier le statut de cette tâche.");
                }
            }
        } else {
            if (!perm?.permissions['TASK_UPDATE_ALL']) {
                if (perm?.permissions['TASK_UPDATE_LOWER']) {
                    const myPosition = await getUserMaxRolePosition(orgId, userId);
                    const creatorPosition = await getUserMaxRolePosition(orgId, existingTask.creatorId);
                    if (myPosition <= creatorPosition) return fail(403, 'Vous ne pouvez modifier que les tâches de rôles inférieurs.');
                } else {
                    return fail(403, "Vous n'avez pas la permission de modifier cette tâche.");
                }
            }
        }
    }

    const { assigneeIds, ...taskData } = input;
    const statusChanged = 'status' in taskData && taskData.status !== existingTask.status;
    const archivedChanged = 'archived' in taskData && taskData.archived !== existingTask.archived;
    const validAssigneeIds = assigneeIds ? await filterOrgMemberIds(orgId, assigneeIds) : undefined;

    const task = await prisma.task.update({
        where: { id: taskId },
        data: {
            ...taskData,
            ...(statusChanged ? { statusChangedAt: new Date() } : {}),
            ...(archivedChanged ? { archivedAt: taskData.archived ? new Date() : null } : {}),
            assignees: validAssigneeIds ? { set: validAssigneeIds.map(id => ({ id })) } : undefined
        },
        include: {
            assignees: { select: userSelect },
            creator: { select: userSelect },
            subtasks: true,
            todoList: { select: { id: true, title: true } }
        }
    });

    io.to(`org:${orgId}`).emit('todo-updated', { task });

    if (validAssigneeIds) {
        const previousAssigneeIds = new Set(existingTask.assignees.map(a => a.id));
        const newlyAssigned = validAssigneeIds.filter(id => !previousAssigneeIds.has(id));
        if (newlyAssigned.length > 0) {
            await notifyTaskAssignment(task, newlyAssigned, userId);
        }
    }

    return ok(task);
}

export async function deleteTask(userId: string, orgId: string, taskId: string): Promise<ServiceResult<{ taskId: string }>> {
    const existingTask = await prisma.task.findFirst({ where: { id: taskId, organizationId: orgId } });
    if (!existingTask) return fail(404, 'Task not found');

    const isCreator = existingTask.creatorId === userId;
    const perm = await getPermission(userId, { orgId });

    if (!isCreator && !perm?.isOwner) {
        if (!perm?.permissions['TASK_DELETE_ALL']) {
            if (perm?.permissions['TASK_DELETE_LOWER']) {
                const myPosition = await getUserMaxRolePosition(orgId, userId);
                const creatorPosition = await getUserMaxRolePosition(orgId, existingTask.creatorId);
                if (myPosition <= creatorPosition) return fail(403, 'Vous ne pouvez supprimer que les tâches de rôles inférieurs.');
            } else {
                return fail(403, "Vous n'avez pas la permission de supprimer cette tâche.");
            }
        }
    }

    const subtasks = await prisma.task.findMany({ where: { parentTaskId: taskId, organizationId: orgId } });

    await prisma.task.delete({ where: { id: taskId } });

    io.to(`org:${orgId}`).emit('todo-deleted', { taskId });
    for (const subtask of subtasks) {
        io.to(`org:${orgId}`).emit('todo-deleted', { taskId: subtask.id });
    }

    return ok({ taskId });
}

export async function getTask(userId: string, orgId: string, taskId: string): Promise<ServiceResult<any>> {
    const task = await prisma.task.findUnique({
        where: { id: taskId, organizationId: orgId },
        include: {
            assignees: { select: userSelect },
            creator: { select: userSelect },
            space: { select: { id: true, name: true } },
            subtasks: { include: { assignees: { select: userSelect } } },
            parentTask: { select: { id: true, title: true } }
        }
    });

    if (!task) return fail(404, 'Task not found');

    const membership = await getPermission(userId, { orgId, spaceId: task.spaceId || undefined });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    return ok(task);
}

export async function listMyTasks(userId: string, orgId: string): Promise<ServiceResult<any>> {
    const lists = await prisma.todoList.findMany({
        where: {
            organizationId: orgId,
            OR: [
                { assigneeId: userId },
                { creatorId: userId },
                { tasks: { some: { assignees: { some: { id: userId } } } } }
            ]
        },
        include: {
            assignee: { select: userSelect },
            creator: { select: userSelect },
            space: { select: { id: true, name: true } },
            tasks: {
                where: { archived: false },
                include: {
                    assignees: { select: userSelect },
                    creator: { select: userSelect },
                    subtasks: { include: { assignees: { select: userSelect } } },
                    parentTask: { select: { id: true, title: true } }
                },
                orderBy: { createdAt: 'desc' }
            }
        },
        orderBy: { createdAt: 'desc' }
    });

    const unlistedTasks = await prisma.task.findMany({
        where: {
            organizationId: orgId,
            todoListId: null,
            archived: false,
            OR: [
                { assignees: { some: { id: userId } } },
                { creatorId: userId }
            ]
        },
        include: {
            assignees: { select: userSelect },
            creator: { select: userSelect },
            space: { select: { id: true, name: true } },
            subtasks: { include: { assignees: { select: userSelect } } },
            parentTask: { select: { id: true, title: true } }
        },
        orderBy: { createdAt: 'desc' }
    });

    return ok({ lists, unlistedTasks });
}

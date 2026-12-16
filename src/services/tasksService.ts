import { prisma } from '@/lib/prisma.js';
import { getMemberRank } from './roleService.js';
import getPermission from '@/utils/getPermission.js';
import { filterOrgMemberIds } from '@/utils/orgMembership.js';
import { io } from '@/websocket/ws.js';
import { fileManager } from '@/cdn/FileManager.js';
import { emitFolderDeleted } from '@/cdn/fileEvents.js';
import { canAccessTaskScope } from '@/utils/access.js';
import { canAccessStoredFile } from '@/cdn/fileAccess.js';
import { createAndSendNotification } from './notificationService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { validateReferences, replaceReferences, notifyMentionedUsers, type RawReference } from './referencesService.js';
import { recordTaskEvents, creationEvents, updateEvents } from './taskEvents.js';

const userSelect = { id: true, name: true, avatarUrl: true } as const;
const tagSelect = { id: true, name: true, color: true } as const;
// Métadonnées légères seulement : les champs E2EE (encryptedFileKey, iv...)
// sont récupérés à la demande via GET /api/cdn/meta/:id, comme le fait déjà
// FileCard.vue — pas de duplication dans la charge utile de la tâche.
const attachmentSelect = { id: true, originalName: true, mimeType: true, size: true, createdAt: true } as const;
const linkedFileSelect = { id: true, originalName: true, mimeType: true, size: true, folderId: true } as const;

/**
 * Notifie chaque assigné (in-app persistée + push FCM/APNS via
 * createAndSendNotification, + événement socket temps réel pour les
 * utilisateurs déjà connectés) — point d'entrée unique partagé par la
 * création, la mise à jour et la route de création de tâche dans une liste.
 */
export async function notifyTaskAssignment(
    task: {
        id: string;
        title: string;
        spaceId?: string | null;
        organizationId: string;
        // Repris dans l'e-mail « tâche assignée » (échéance + liste d'origine).
        // Optionnels : tous les appelants n'incluent pas la relation todoList.
        dueDate?: Date | null;
        todoList?: { title: string } | null;
    },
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
            },
            metadata: {
                taskTitle: task.title,
                dueDate: task.dueDate ? task.dueDate.toISOString() : undefined,
                listName: task.todoList?.title,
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
    tags: { select: tagSelect },
    _count: { select: { attachments: true } },
} as const;

/** Réduit une liste d'ids de tags aux seuls tags appartenant réellement à l'organisation (même logique que filterOrgMemberIds pour assigneeIds). */
export async function filterOrgTagIds(orgId: string, tagIds: string[]): Promise<string[]> {
    const uniqueIds = Array.from(new Set(tagIds));
    if (uniqueIds.length === 0) return [];

    const tags = await prisma.tag.findMany({
        where: { organizationId: orgId, id: { in: uniqueIds } },
        select: { id: true }
    });

    return tags.map(t => t.id);
}

/**
 * Assignés valides : membres de l'organisation et, pour une tâche ou une liste d'espace, membres de cet
 * espace (sinon l'assigné serait notifié d'un contenu qu'il ne peut pas lire).
 */
export async function filterAssigneeIds(orgId: string, spaceId: string | null | undefined, userIds: string[]): Promise<string[]> {
    const orgMembers = await filterOrgMemberIds(orgId, userIds);
    if (!spaceId || orgMembers.length === 0) return orgMembers;
    const space = await prisma.workSpace.findFirst({ where: { id: spaceId, orgId }, select: { membersId: true } });
    if (!space) return [];
    return orgMembers.filter(id => space.membersId.includes(id));
}

/** Position hiérarchique maximale d'un utilisateur dans l'org (owner = 9999, sinon max des rôles). */
export async function getUserMaxRolePosition(orgId: string, userId: string): Promise<number> {
    return getMemberRank(orgId, userId);
}

/** Même règle que la branche "edit" de updateTask — réutilisée par les routes de liaison de fichiers (unlink). */
export { canAccessTaskScope };

/**
 * Diffusion d'un événement de tâche : room de l'espace pour une tâche
 * d'espace, sinon les seuls créateur et assignés. Tout partait sur la room de
 * l'org, titre, description et assignés compris (audit QA8).
 */
export function emitTaskEvent(
    event: 'todo-added' | 'todo-updated' | 'todo-deleted',
    task: { spaceId?: string | null; creatorId: string; assignees?: { id: string }[] },
    payload: Record<string, unknown>,
): void {
    if (task.spaceId) {
        io.to(`space:${task.spaceId}`).emit(event, payload);
        return;
    }
    const rooms = [...new Set([task.creatorId, ...(task.assignees ?? []).map(a => a.id)])].map(id => `user:${id}`);
    io.to(rooms).emit(event, payload);
}

/**
 * Créateur ou assigné : une personne à qui la tâche est confiée a les mêmes
 * droits dessus que si elle l'avait créée (modifier, statut, sous-tâches,
 * suppression). Les assignés sont relus en base s'ils ne sont pas fournis.
 */
export async function actsAsTaskCreator(
    userId: string,
    task: { id: string; creatorId: string; assignees?: { id: string }[] }
): Promise<boolean> {
    if (task.creatorId === userId) return true;
    if (task.assignees) return task.assignees.some(a => a.id === userId);
    const assigned = await prisma.task.count({ where: { id: task.id, assignees: { some: { id: userId } } } });
    return assigned > 0;
}

export async function canEditTask(userId: string, orgId: string, task: { id: string; creatorId: string; spaceId?: string | null; assignees?: { id: string }[] }): Promise<boolean> {
    if (await actsAsTaskCreator(userId, task)) return true;
    const perm = await getPermission(userId, { orgId, spaceId: task.spaceId ?? undefined });
    if (perm?.isOwner) return true;
    if (perm?.permissions['TASK_UPDATE_ALL']) return true;
    if (perm?.permissions['TASK_UPDATE_LOWER']) {
        const myPosition = await getUserMaxRolePosition(orgId, userId);
        const creatorPosition = await getUserMaxRolePosition(orgId, task.creatorId);
        return myPosition > creatorPosition;
    }
    return false;
}

/**
 * Même matrice de décision que canEditTask() pour les LISTES : créateur,
 * owner d'org, ou permission globale correspondante. Sans ça, tout membre de
 * l'organisation renommait, réassignait ou supprimait n'importe quelle liste
 * — et, par cascade, les tâches qu'elle contient (audit P20, reliquat de N1).
 */
export async function canEditTodoList(
    userId: string,
    orgId: string,
    list: { creatorId: string },
    action: 'update' | 'delete'
): Promise<boolean> {
    if (list.creatorId === userId) return true;
    const perm = await getPermission(userId, { orgId });
    if (perm?.isOwner) return true;
    return !!perm?.permissions[action === 'delete' ? 'TASK_DELETE_ALL' : 'TASK_UPDATE_ALL'];
}

export interface CreateTaskInput {
    title: string;
    description?: string | null;
    status?: 'TODO' | 'IN_PROGRESS' | 'DONE';
    dueDate?: string | null;
    assigneeIds?: string[];
    tagIds?: string[];
    spaceId?: string | null;
    parentTaskId?: string | null;
    /** Liste de destination (déjà contrôlée par `createTaskInList`). */
    todoListId?: string | null;
    references?: RawReference[];
}

export async function createTask(userId: string, orgId: string, input: CreateTaskInput): Promise<ServiceResult<any>> {
    const { assigneeIds, tagIds, parentTaskId, references, ...rest } = input;

    // Une sous-tâche vit dans l'espace de sa tâche parente : sans cela, elle partirait hors espace
    // (permission résolue au niveau de l'org, lisible par toute l'org).
    let spaceId = input.spaceId ?? null;
    let parentTask: Awaited<ReturnType<typeof prisma.task.findFirst>> = null;
    if (parentTaskId) {
        parentTask = await prisma.task.findFirst({ where: { id: parentTaskId, organizationId: orgId } });
        if (!parentTask) return fail(404, 'Parent task not found');
        if (input.spaceId !== undefined && (input.spaceId ?? null) !== parentTask.spaceId) {
            return fail(400, "Une sous-tâche reste dans l'espace de sa tâche parente.");
        }
        spaceId = parentTask.spaceId;
    }
    const taskData = { ...rest, spaceId };

    const membership = await canAccessTaskScope(userId, orgId, spaceId);
    if (!membership) return fail(403, "Vous n'avez pas accès à cet espace.");

    // Résolu sur le space de la tâche : ses surcharges comptent.
    const scopePerm = await getPermission(userId, { orgId, spaceId: spaceId ?? undefined });
    if (!parentTaskId && !scopePerm?.isOwner && !scopePerm?.permissions['TASK_CREATE']) {
        return fail(403, "Vous n'avez pas la permission de créer une tâche.");
    }

    if (parentTask) {
        const isCreator = await actsAsTaskCreator(userId, parentTask);
        const perm = await getPermission(userId, { orgId, spaceId: parentTask.spaceId ?? undefined });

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

    const validAssigneeIds = assigneeIds ? await filterAssigneeIds(orgId, spaceId, assigneeIds) : undefined;
    const validTagIds = tagIds ? await filterOrgTagIds(orgId, tagIds) : undefined;

    const task = await prisma.task.create({
        data: {
            ...taskData,
            parentTaskId,
            creatorId: userId,
            organizationId: orgId,
            assignees: validAssigneeIds ? { connect: validAssigneeIds.map(id => ({ id })) } : undefined,
            tags: validTagIds ? { connect: validTagIds.map(id => ({ id })) } : undefined
        },
        include: taskInclude
    });

    await recordTaskEvents(task, userId, creationEvents(task.status, validAssigneeIds ?? []));

    if (validAssigneeIds && validAssigneeIds.length > 0) {
        await notifyTaskAssignment(task, validAssigneeIds, userId);
    }

    if (references?.length) {
        const validatedRefs = await validateReferences(userId, { orgId, spaceId: task.spaceId || undefined }, references);
        const { added } = await replaceReferences({ taskId: task.id }, validatedRefs);
        if (added.some(r => r.type === 'user')) {
            notifyMentionedUsers({
                senderId: userId,
                scope: { orgId, spaceId: task.spaceId || undefined },
                references: added,
                notify: {
                    title: 'Vous avez été mentionné dans une tâche',
                    body: `${task.title}`,
                    route: task.spaceId ? `/${orgId}/${task.spaceId}/tasks?select=${task.id}` : `/${orgId}/tasks?select=${task.id}`,
                },
            }).catch(err => console.error('[tasksService] Error notifying mentions', err));
        }
    }

    emitTaskEvent('todo-added', task, { task });

    return ok(task);
}

export interface UpdateTaskInput {
    title?: string;
    description?: string | null;
    status?: 'TODO' | 'IN_PROGRESS' | 'DONE';
    dueDate?: string | null;
    assigneeIds?: string[];
    tagIds?: string[];
    todoListId?: string | null;
    archived?: boolean;
    stackId?: string | null;
    /** Déplacer la tâche : id d'un space, ou null pour « Général ». */
    spaceId?: string | null;
    references?: RawReference[];
}

export async function updateTask(userId: string, orgId: string, taskId: string, input: UpdateTaskInput): Promise<ServiceResult<any>> {
    const existingTask = await prisma.task.findFirst({
        where: { id: taskId, organizationId: orgId },
        include: { assignees: { select: { id: true } } }
    });
    if (!existingTask) return fail(404, 'Task not found');
    if (!(await canAccessTaskScope(userId, orgId, existingTask.spaceId))) return fail(403, "Vous n'avez pas accès à cet espace.");

    // L'assigné a les droits du créateur (actsAsTaskCreator).
    const isCreator = await actsAsTaskCreator(userId, existingTask);
    const perm = await getPermission(userId, { orgId, spaceId: existingTask.spaceId ?? undefined });

    if (!isCreator && !perm?.isOwner) {
        const { assigneeIds, ...taskData } = input;
        const statusLikeKeys = ['status', 'archived', 'stackId'];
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

    const { assigneeIds, tagIds, references, spaceId: requestedSpaceId, ...taskData } = input;

    // ── Déplacement vers un autre space (ou vers Général) ─────────────────
    // Les droits d'édition viennent d'être vérifiés ci-dessus (un champ
    // autre que le statut est modifié) ; on vérifie en plus qu'on pourrait
    // CRÉER la tâche là où on l'envoie.
    const targetSpaceId = requestedSpaceId === undefined ? existingTask.spaceId : requestedSpaceId;
    const moving = targetSpaceId !== existingTask.spaceId;
    if (moving) {
        if (existingTask.parentTaskId) return fail(400, 'Une sous-tâche suit sa tâche parente : déplacez la tâche parente.');
        if (!(await canAccessTaskScope(userId, orgId, targetSpaceId))) return fail(403, "Vous n'avez pas accès à ce space.");
        const targetPerm = await getPermission(userId, { orgId, spaceId: targetSpaceId ?? undefined });
        if (!targetPerm?.isOwner && !targetPerm?.permissions['TASK_CREATE']) {
            return fail(403, "Vous ne pouvez pas créer de tâche dans ce space.");
        }
        // Les images jointes sont chiffrées avec la clé du space d'origine :
        // ailleurs, plus personne ne pourrait les lire.
        const attachments = await prisma.storedFile.count({ where: { taskId } });
        if (attachments > 0) return fail(400, 'Les images jointes sont chiffrées avec la clé de ce space : retirez-les avant de déplacer la tâche.');
        // Un assigné doit pouvoir voir la tâche là où elle va.
        if (targetSpaceId) {
            const space = await prisma.workSpace.findFirst({ where: { id: targetSpaceId, orgId }, select: { membersId: true } });
            const finalAssignees = assigneeIds ?? existingTask.assignees.map(a => a.id);
            const outside = finalAssignees.filter(id => !space?.membersId.includes(id));
            if (outside.length > 0) return fail(400, 'Certains assignés ne font pas partie de ce space.');
        }
    }

    const statusChanged = 'status' in taskData && taskData.status !== existingTask.status;
    const archivedChanged = 'archived' in taskData && taskData.archived !== existingTask.archived;
    const validAssigneeIds = assigneeIds ? await filterAssigneeIds(orgId, targetSpaceId, assigneeIds) : undefined;
    const validTagIds = tagIds ? await filterOrgTagIds(orgId, tagIds) : undefined;

    if (taskData.todoListId) {
        // La liste cible doit appartenir à la même organisation (et au même
        // espace) que la tâche — comme assigneeIds/tagIds ci-dessus, sinon
        // une tâche peut être rattachée à la liste d'un autre tenant (audit QA15).
        const list = await prisma.todoList.findFirst({
            where: { id: taskData.todoListId, organizationId: orgId, spaceId: targetSpaceId },
            select: { id: true },
        });
        if (!list) return fail(400, 'Liste invalide pour cette tâche.');
    }

    if (taskData.stackId) {
        // Une pile ne peut regrouper que des tâches de la même organisation :
        // sans ça, un stackId réutilisé depuis un autre tenant rattacherait la
        // tâche à une pile étrangère. (Entre espaces d'une même org c'est voulu :
        // « Mes tâches » mélange tous les espaces.)
        const foreign = await prisma.task.findFirst({
            where: { stackId: taskData.stackId, organizationId: { not: orgId } },
            select: { id: true },
        });
        if (foreign) return fail(400, 'Pile invalide pour cette tâche.');
    }

    const task = await prisma.task.update({
        where: { id: taskId },
        data: {
            ...taskData,
            ...(statusChanged ? { statusChangedAt: new Date() } : {}),
            ...(archivedChanged ? { archivedAt: taskData.archived ? new Date() : null } : {}),
            // Une tâche archivée quitte sa pile (sinon elle y reviendrait à la restauration).
            ...(archivedChanged && taskData.archived ? { stackId: null } : {}),
            // Les listes appartiennent à un space : la tâche quitte la sienne.
            ...(moving ? { spaceId: targetSpaceId, ...(taskData.todoListId === undefined ? { todoListId: null } : {}) } : {}),
            assignees: validAssigneeIds ? { set: validAssigneeIds.map(id => ({ id })) } : undefined,
            tags: validTagIds ? { set: validTagIds.map(id => ({ id })) } : undefined
        },
        include: {
            assignees: { select: userSelect },
            creator: { select: userSelect },
            subtasks: true,
            todoList: { select: { id: true, title: true } },
            space: { select: { id: true, name: true } },
            tags: { select: tagSelect },
            _count: { select: { attachments: true } }
        }
    });

    await recordTaskEvents(task, userId, updateEvents(
        { status: existingTask.status, archived: existingTask.archived, assigneeIds: existingTask.assignees.map(a => a.id) },
        { status: task.status, archived: task.archived, assigneeIds: validAssigneeIds },
    ));

    if (moving) {
        // Les sous-tâches suivent leur tâche parente.
        const subtasks = await prisma.task.findMany({ where: { parentTaskId: taskId, organizationId: orgId }, select: { id: true } });
        if (subtasks.length) {
            await prisma.task.updateMany({ where: { parentTaskId: taskId, organizationId: orgId }, data: { spaceId: targetSpaceId, todoListId: null } });
        }
        // Retirée de là où elle était (space d'origine ou « Général » de ses assignés).
        emitTaskEvent('todo-deleted', existingTask, { taskId });
        for (const sub of subtasks) emitTaskEvent('todo-deleted', existingTask, { taskId: sub.id });
    }

    // Les anciens assignés d'une tâche hors espace apprennent aussi le changement.
    emitTaskEvent('todo-updated', { ...task, assignees: [...task.assignees, ...existingTask.assignees] }, { task });

    if (validAssigneeIds) {
        const previousAssigneeIds = new Set(existingTask.assignees.map(a => a.id));
        const newlyAssigned = validAssigneeIds.filter(id => !previousAssigneeIds.has(id));
        if (newlyAssigned.length > 0) {
            await notifyTaskAssignment(task, newlyAssigned, userId);
        }
    }

    if (references) {
        const validatedRefs = await validateReferences(userId, { orgId, spaceId: task.spaceId || undefined }, references);
        const { added } = await replaceReferences({ taskId: task.id }, validatedRefs);
        if (added.some(r => r.type === 'user')) {
            notifyMentionedUsers({
                senderId: userId,
                scope: { orgId, spaceId: task.spaceId || undefined },
                references: added,
                notify: {
                    title: 'Vous avez été mentionné dans une tâche',
                    body: `${task.title}`,
                    route: task.spaceId ? `/${orgId}/${task.spaceId}/tasks?select=${task.id}` : `/${orgId}/tasks?select=${task.id}`,
                },
            }).catch(err => console.error('[tasksService] Error notifying mentions', err));
        }
    }

    return ok(task);
}

export async function deleteTask(userId: string, orgId: string, taskId: string): Promise<ServiceResult<{ taskId: string }>> {
    const existingTask = await prisma.task.findFirst({
        where: { id: taskId, organizationId: orgId },
        include: { assignees: { select: { id: true } } },
    });
    if (!existingTask) return fail(404, 'Task not found');
    if (!(await canAccessTaskScope(userId, orgId, existingTask.spaceId))) return fail(403, "Vous n'avez pas accès à cet espace.");

    // L'assigné a les droits du créateur (actsAsTaskCreator).
    const isCreator = await actsAsTaskCreator(userId, existingTask);
    const perm = await getPermission(userId, { orgId, spaceId: existingTask.spaceId ?? undefined });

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
    const affectedTaskIds = [taskId, ...subtasks.map(t => t.id)];

    // Deleting the task cascades the StoredFile *rows* away (Task -> StoredFile
    // is onDelete: Cascade), but never touches the encrypted blobs on disk —
    // fileManager.deleteFile() is what removes those, so it has to run first
    // while the rows (and thus the file ids) still exist.
    const attachments = await prisma.storedFile.findMany({
        where: { taskId: { in: affectedTaskIds } },
        select: { id: true }
    });
    for (const file of attachments) {
        await fileManager.deleteFile(file.id).catch(err => console.error('[deleteTask] Failed to delete attachment file', file.id, err));
    }

    await prisma.task.delete({ where: { id: taskId } });

    // Each affected task's attachments folder is now empty (its files were
    // deleted above); remove the folders themselves so a deleted task doesn't
    // leave a stale named folder behind in the file manager.
    const affectedFolderIds = [existingTask, ...subtasks]
        .map(t => t.attachmentsFolderId)
        .filter((id): id is string => !!id);
    for (const folderId of affectedFolderIds) {
        await prisma.folder.delete({ where: { id: folderId } }).catch(() => {});
        emitFolderDeleted(folderId, existingTask.spaceId);
    }

    emitTaskEvent('todo-deleted', existingTask, { taskId });
    for (const subtask of subtasks) {
        emitTaskEvent('todo-deleted', existingTask, { taskId: subtask.id });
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
            parentTask: { select: { id: true, title: true } },
            tags: { select: tagSelect },
            attachments: { select: attachmentSelect, orderBy: { createdAt: 'desc' } },
            linkedFiles: {
                include: { file: { select: linkedFileSelect } },
                orderBy: { createdAt: 'desc' }
            }
        }
    });

    if (!task) return fail(404, 'Task not found');

    const membership = await canAccessTaskScope(userId, orgId, task.spaceId);
    if (!membership) return fail(403, "Vous n'avez pas accès à cet espace.");

    return ok({
        ...task,
        attachments: task.attachments.map(a => ({ ...a, size: Number(a.size) })),
        linkedFiles: task.linkedFiles.map(l => ({ ...l, file: { ...l.file, size: Number(l.file.size) } }))
    });
}

/** `take` borne chaque collection (listes, tâches de liste, tâches hors liste) : outils de l'agent seulement. */
export async function listMyTasks(userId: string, orgId: string, take?: number): Promise<ServiceResult<any>> {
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
                // Défense en profondeur : une tâche ne devrait jamais pointer
                // vers une liste d'une autre org (cf. le contrôle d'écriture
                // ajouté dans updateTask), mais le vérifier ici aussi coûte
                // une colonne indexée et ferme la classe pour de bon (audit QA15).
                where: { archived: false, organizationId: orgId },
                include: {
                    assignees: { select: userSelect },
                    creator: { select: userSelect },
                    subtasks: { include: { assignees: { select: userSelect } } },
                    parentTask: { select: { id: true, title: true } },
                    tags: { select: tagSelect },
                    _count: { select: { attachments: true } }
                },
                orderBy: { createdAt: 'desc' },
        take
            }
        },
        orderBy: { createdAt: 'desc' },
        take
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
            parentTask: { select: { id: true, title: true } },
            tags: { select: tagSelect },
            _count: { select: { attachments: true } }
        },
        orderBy: { createdAt: 'desc' },
        take
    });

    return ok({ lists, unlistedTasks });
}


// ── Module Tâches (même contrôle que le middleware checkTodoEnabled) ──────────

/** Les outils de l'agent n'ont pas le middleware de la route : même refus, même message. */
export async function checkTodoModule(orgId: string): Promise<ServiceResult<null>> {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organisation non trouvée.');
    const features = (org.features as string[]) || [];
    if (!features.includes('todo')) return fail(403, "Le module Tâches a été désactivé par l'administrateur pour cette organisation.");
    const activeModules = (org.activeModules as Record<string, unknown> | null) || {};
    if (!activeModules.todo) return fail(403, "Le module Tâches n'est pas activé pour cette organisation.");
    return ok(null);
}

// ── Listes ────────────────────────────────────────────────────────────────────

const memberSelect = { id: true, name: true, avatarUrl: true } as const;
const orgTagSelect = { id: true, name: true, color: true, creatorId: true } as const;
const NOT_MEMBER = "Vous n'êtes pas membre de cette organisation.";
const NO_SPACE_ACCESS = "Vous n'avez pas accès à cet espace.";

export async function listSpaceTodoLists(userId: string, orgId: string, spaceId: string, take?: number): Promise<ServiceResult<any>> {
    // Membre de l'espace, pas seulement de l'org (audit QA8).
    const perm = await canAccessTaskScope(userId, orgId, spaceId);
    if (!perm) return fail(403, NO_SPACE_ACCESS);

    const taskInclude2 = {
        assignees: { select: memberSelect },
        creator: { select: memberSelect },
        subtasks: { include: { assignees: { select: memberSelect } } },
        parentTask: { select: { id: true, title: true } },
        tags: { select: orgTagSelect },
        _count: { select: { attachments: true } }
    } as const;

    const lists = await prisma.todoList.findMany({
        where: { organizationId: orgId, spaceId },
        include: {
            assignee: { select: memberSelect },
            creator: { select: memberSelect },
            // Défense en profondeur, même raison que listMyTasks (audit QA15).
            tasks: { where: { archived: false, organizationId: orgId }, include: taskInclude2, orderBy: { createdAt: 'desc' }, take }
        },
        orderBy: { createdAt: 'asc' },
        take
    });

    const unlistedTasks = await prisma.task.findMany({
        where: { organizationId: orgId, spaceId, todoListId: null, archived: false },
        include: taskInclude2,
        orderBy: { createdAt: 'desc' },
        take
    });

    return ok({ lists, unlistedTasks });
}

/**
 * Listes de tâches (id, titre, espace) que l'utilisateur peut viser : celles d'un espace dont il est membre ou,
 * sans espace précisé, les siennes (comme `listMyTasks`) et celles de tous ses espaces. Sert à l'agent pour
 * retrouver une liste par son titre.
 */
export async function listTodoListRefs(userId: string, orgId: string, spaceId?: string): Promise<ServiceResult<Array<{ id: string; title: string; spaceId: string | null }>>> {
    const select = { id: true, title: true, spaceId: true } as const;
    if (spaceId) {
        if (!(await canAccessTaskScope(userId, orgId, spaceId))) return fail(403, NO_SPACE_ACCESS);
        return ok(await prisma.todoList.findMany({ where: { organizationId: orgId, spaceId }, select, orderBy: { createdAt: 'asc' }, take: 500 }));
    }
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);
    return ok(await prisma.todoList.findMany({
        where: {
            organizationId: orgId,
            OR: [
                { assigneeId: userId },
                { creatorId: userId },
                { tasks: { some: { assignees: { some: { id: userId } } } } },
                // Même règle que isSpaceMember : le propriétaire voit tous les espaces.
                { space: perm.isOwner ? { orgId } : { orgId, membersId: { has: userId } } }
            ]
        },
        select,
        orderBy: { createdAt: 'asc' },
        take: 500
    }));
}

export interface CreateTodoListInput {
    title: string;
    description?: string | null;
    spaceId?: string | null;
    assigneeId?: string | null;
}

export async function createTodoList(userId: string, orgId: string, input: CreateTodoListInput): Promise<ServiceResult<any>> {
    const perm = await canAccessTaskScope(userId, orgId, input.spaceId);
    if (!perm) return fail(403, NO_SPACE_ACCESS);

    const validAssigneeIds = input.assigneeId ? await filterAssigneeIds(orgId, input.spaceId, [input.assigneeId]) : [];
    const assigneeId = validAssigneeIds[0] ?? null;

    const list = await prisma.todoList.create({
        data: { ...input, assigneeId, creatorId: userId, organizationId: orgId },
        include: {
            assignee: { select: memberSelect },
            creator: { select: memberSelect },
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
                orgId,
                route: list.spaceId ? `/${orgId}/${list.spaceId}/tasks` : `/${orgId}/tasks`
            }
        });
        io.to(`user:${assigneeId}`).emit('notification:push', notification);
    }

    return ok(list);
}

export interface UpdateTodoListInput {
    title?: string;
    description?: string | null;
    assigneeId?: string | null;
}

export async function updateTodoList(userId: string, orgId: string, listId: string, input: UpdateTodoListInput): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    const existingList = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
    if (!existingList) return fail(404, 'List not found');
    if (!(await canAccessTaskScope(userId, orgId, existingList.spaceId))) return fail(403, NO_SPACE_ACCESS);

    if (!(await canEditTodoList(userId, orgId, existingList, 'update'))) {
        return fail(403, "Vous n'avez pas la permission de modifier cette liste.");
    }

    // Même filtre qu'à la création : membre de l'org et de l'espace de la liste, sinon pas d'assigné.
    const data = { ...input };
    if (input.assigneeId) {
        data.assigneeId = (await filterAssigneeIds(orgId, existingList.spaceId, [input.assigneeId]))[0] ?? null;
    }

    const list = await prisma.todoList.update({
        where: { id: listId },
        data,
        include: {
            assignee: { select: memberSelect },
            creator: { select: memberSelect }
        }
    });
    return ok(list);
}

export async function deleteTodoList(userId: string, orgId: string, listId: string): Promise<ServiceResult<{ listId: string }>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    const existingList = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
    if (!existingList) return fail(404, 'List not found');
    if (!(await canAccessTaskScope(userId, orgId, existingList.spaceId))) return fail(403, NO_SPACE_ACCESS);

    if (!(await canEditTodoList(userId, orgId, existingList, 'delete'))) {
        return fail(403, "Vous n'avez pas la permission de supprimer cette liste.");
    }

    await prisma.todoList.delete({ where: { id: listId } });
    return ok({ listId });
}

/** Création d'une tâche dans une liste : contrôles de la liste, puis les règles de `createTask` (permission, sous-tâche). */
export async function createTaskInList(userId: string, orgId: string, listId: string, input: CreateTaskInput): Promise<ServiceResult<any>> {
    const membership = await canAccessTaskScope(userId, orgId, input.spaceId);
    if (!membership) return fail(403, NO_SPACE_ACCESS);

    const list = await prisma.todoList.findFirst({ where: { id: listId, organizationId: orgId } });
    if (!list) return fail(404, 'List not found');
    // La liste peut appartenir à un autre espace que celui déclaré.
    if (!(await canAccessTaskScope(userId, orgId, list.spaceId))) return fail(403, NO_SPACE_ACCESS);

    // La tâche prend l'espace de sa liste : la permission et la lisibilité en dépendent.
    return createTask(userId, orgId, { ...input, spaceId: list.spaceId, todoListId: listId });
}

// ── Tâches archivées ──────────────────────────────────────────────────────────

const archivedInclude = {
    assignees: { select: memberSelect },
    creator: { select: memberSelect },
    todoList: { select: { id: true, title: true } },
    parentTask: { select: { id: true, title: true } },
    tags: { select: orgTagSelect },
    // Même carte que le Kanban (TaskCard) : avancement des sous-tâches et nombre de pièces jointes.
    subtasks: { select: { id: true, status: true } },
    _count: { select: { attachments: true } }
} as const;

/** Tâches archivées visibles par l'utilisateur, hors espace. `take` borne la lecture (outils de l'agent). */
export async function listMyArchivedTasks(userId: string, orgId: string, take?: number): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    const archivedTasks = await prisma.task.findMany({
        where: {
            organizationId: orgId,
            archived: true,
            OR: [
                { assignees: { some: { id: userId } } },
                { creatorId: userId, spaceId: null }
            ]
        },
        include: { ...archivedInclude, space: { select: { id: true, name: true } } },
        orderBy: { archivedAt: 'desc' },
        take
    });
    return ok({ archivedTasks });
}

export async function listSpaceArchivedTasks(userId: string, orgId: string, spaceId: string, take?: number): Promise<ServiceResult<any>> {
    const perm = await canAccessTaskScope(userId, orgId, spaceId);
    if (!perm) return fail(403, NO_SPACE_ACCESS);

    const archivedTasks = await prisma.task.findMany({
        where: { organizationId: orgId, spaceId, archived: true },
        include: archivedInclude,
        orderBy: { archivedAt: 'desc' },
        take
    });
    return ok({ archivedTasks });
}

// ── Ordre personnel ───────────────────────────────────────────────────────────

export async function reorderMyTasks(userId: string, orgId: string, orderedTaskIds: string[]): Promise<ServiceResult<null>> {
    const member = await prisma.orgMember.findFirst({ where: { organizationId: orgId, userId } });
    if (!member) return fail(403, NOT_MEMBER);

    // Seulement des tâches que l'utilisateur voit : espace dont il est membre, ou tâche hors espace
    // dont il est créateur ou assigné (sinon l'ordre sert à tester l'existence d'identifiants).
    const ids = Array.from(new Set(orderedTaskIds));
    const [tasks, mySpaces, perm] = await Promise.all([
        prisma.task.findMany({
            where: { id: { in: ids }, organizationId: orgId },
            select: { id: true, spaceId: true, creatorId: true, assignees: { where: { id: userId }, select: { id: true } } },
        }),
        prisma.workSpace.findMany({ where: { orgId, membersId: { has: userId } }, select: { id: true } }),
        getPermission(userId, { orgId }),
    ]);
    const spaceIds = new Set(mySpaces.map(sp => sp.id));
    const visible = tasks.filter(t => (t.spaceId ? (perm?.isOwner || spaceIds.has(t.spaceId)) : (t.creatorId === userId || t.assignees.length > 0)));
    if (ids.length !== orderedTaskIds.length || visible.length !== ids.length) return fail(400, 'Une ou plusieurs tâches sont invalides.');

    await prisma.$transaction(
        orderedTaskIds.map((taskId, index) =>
            prisma.taskOrder.upsert({
                where: { userId_taskId: { userId, taskId } },
                create: { userId, taskId, position: index },
                update: { position: index }
            })
        )
    );
    return ok(null);
}

// ── Étiquettes ────────────────────────────────────────────────────────────────
// Tags à l'échelle de l'organisation : n'importe quel membre en crée, seul le créateur ou un admin
// renomme / supprime un tag partagé.

export async function listTags(userId: string, orgId: string, take?: number): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    const tags = await prisma.tag.findMany({
        where: { organizationId: orgId },
        select: orgTagSelect,
        orderBy: { name: 'asc' },
        take
    });
    return ok(tags);
}

function isUniqueViolation(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

export async function createTag(userId: string, orgId: string, input: { name: string; color?: string }): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    try {
        const tag = await prisma.tag.create({
            data: { name: input.name.trim(), color: input.color || '#6366f1', organizationId: orgId, creatorId: userId },
            select: orgTagSelect
        });
        return ok(tag);
    } catch (error) {
        if (isUniqueViolation(error)) return fail(409, 'Un tag avec ce nom existe déjà.');
        throw error;
    }
}

export async function updateTag(userId: string, orgId: string, tagId: string, input: { name?: string; color?: string }): Promise<ServiceResult<any>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    const existingTag = await prisma.tag.findFirst({ where: { id: tagId, organizationId: orgId } });
    if (!existingTag) return fail(404, 'Tag not found');

    if (existingTag.creatorId !== userId && !perm.isOwner && !perm.permissions['TASK_UPDATE_ALL']) {
        return fail(403, "Vous n'avez pas la permission de modifier ce tag.");
    }

    try {
        const tag = await prisma.tag.update({
            where: { id: tagId },
            data: {
                ...(input.name ? { name: input.name.trim() } : {}),
                ...(input.color ? { color: input.color } : {})
            },
            select: orgTagSelect
        });
        return ok(tag);
    } catch (error) {
        if (isUniqueViolation(error)) return fail(409, 'Un tag avec ce nom existe déjà.');
        throw error;
    }
}

export async function deleteTag(userId: string, orgId: string, tagId: string): Promise<ServiceResult<{ tagId: string }>> {
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, NOT_MEMBER);

    const existingTag = await prisma.tag.findFirst({ where: { id: tagId, organizationId: orgId } });
    if (!existingTag) return fail(404, 'Tag not found');

    if (existingTag.creatorId !== userId && !perm.isOwner && !perm.permissions['TASK_UPDATE_ALL']) {
        return fail(403, "Vous n'avez pas la permission de supprimer ce tag.");
    }

    await prisma.tag.delete({ where: { id: tagId } });
    return ok({ tagId });
}

// ── Fichiers liés (référence vers le gestionnaire de fichiers) ────────────────
// Le lien ne possède pas le fichier : le supprimer ne supprime jamais le fichier réel.

export async function linkFileToTask(userId: string, orgId: string, taskId: string, fileId: string): Promise<ServiceResult<any>> {
    const task = await prisma.task.findFirst({ where: { id: taskId, organizationId: orgId } });
    if (!task) return fail(404, 'Task not found');

    const file = await prisma.storedFile.findFirst({ where: { id: fileId, orgId }, select: linkedFileSelect });
    if (!file) return fail(404, 'File not found');

    // Lier un fichier ne demande qu'un accès en lecture à la tâche et au fichier, contrairement à
    // unlink, qui suit la règle de modification de la tâche. Accès à l'espace de la tâche ET au
    // fichier lui-même (audits QA8 / QI5).
    if (!(await canAccessTaskScope(userId, orgId, task.spaceId))) return fail(403, NO_SPACE_ACCESS);
    const scope = await prisma.storedFile.findUnique({
        where: { id: fileId },
        select: { id: true, ownerId: true, orgId: true, workspaceId: true, messageId: true, dmMessageId: true, threadId: true, taskId: true, folderId: true },
    });
    if (!scope || !(await canAccessStoredFile(userId, scope, 'READ'))) return fail(403, 'Accès refusé à ce fichier.');

    const link = await prisma.taskFileLink.upsert({
        where: { taskId_fileId: { taskId, fileId } },
        create: { taskId, fileId, addedById: userId },
        update: {}
    });

    return ok({ id: link.id, taskId, fileId, file: { ...file, size: Number(file.size) } });
}

export async function unlinkFileFromTask(userId: string, orgId: string, taskId: string, fileId: string): Promise<ServiceResult<{ taskId: string; fileId: string }>> {
    const task = await prisma.task.findFirst({ where: { id: taskId, organizationId: orgId } });
    if (!task) return fail(404, 'Task not found');
    if (!(await canAccessTaskScope(userId, orgId, task.spaceId))) return fail(403, NO_SPACE_ACCESS);

    if (!(await canEditTask(userId, orgId, task))) {
        return fail(403, "Vous n'avez pas la permission de modifier cette tâche.");
    }

    await prisma.taskFileLink.deleteMany({ where: { taskId, fileId } });
    return ok({ taskId, fileId });
}

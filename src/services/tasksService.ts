import { prisma } from '@/lib/prisma.js';
import { getMemberRank } from './roleService.js';
import getPermission from '@/utils/getPermission.js';
import { filterOrgMemberIds } from '@/utils/orgMembership.js';
import { io } from '@/websocket/ws.js';
import { fileManager } from '@/cdn/FileManager.js';
import { emitFolderDeleted } from '@/cdn/fileEvents.js';
import { canAccessTaskScope } from '@/utils/access.js';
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
    references?: RawReference[];
}

export async function createTask(userId: string, orgId: string, input: CreateTaskInput): Promise<ServiceResult<any>> {
    const { assigneeIds, tagIds, parentTaskId, references, ...taskData } = input;

    const membership = await canAccessTaskScope(userId, orgId, input.spaceId);
    if (!membership) return fail(403, "Vous n'avez pas accès à cet espace.");

    // Résolu sur le space de la tâche : ses surcharges comptent.
    const scopePerm = await getPermission(userId, { orgId, spaceId: input.spaceId ?? undefined });
    if (!parentTaskId && !scopePerm?.isOwner && !scopePerm?.permissions['TASK_CREATE']) {
        return fail(403, "Vous n'avez pas la permission de créer une tâche.");
    }

    if (parentTaskId) {
        const parentTask = await prisma.task.findFirst({ where: { id: parentTaskId, organizationId: orgId } });
        if (!parentTask) return fail(404, 'Parent task not found');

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

    const validAssigneeIds = assigneeIds ? await filterOrgMemberIds(orgId, assigneeIds) : undefined;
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
    const validAssigneeIds = assigneeIds ? await filterOrgMemberIds(orgId, assigneeIds) : undefined;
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
            parentTask: { select: { id: true, title: true } },
            tags: { select: tagSelect },
            _count: { select: { attachments: true } }
        },
        orderBy: { createdAt: 'desc' }
    });

    return ok({ lists, unlistedTasks });
}

import { prisma } from '../../lib/prisma.js';
import getPermission, { type PermissionResult } from '../../utils/getPermission.js';
import { isSpaceMember } from '../../utils/access.js';
import { storageUsed } from '../../cdn/storageQuota.js';
import { filterVisibleFileTree } from '../../utils/resolvePermission.js';
import { ok, fail, type ServiceResult } from '../ai/serviceResult.js';
import { parseIdList, resolvePeriod, type StatsQuery } from './period.js';
import { computeTaskStats, type TaskRow } from './tasksStats.js';
import { computeFileStats } from './filesStats.js';
import type { FileStatsResponse, StatsTag, StatsUser, TaskStatsResponse } from './types.js';

/**
 * Statistiques d'un espace (tâches, fichiers). Tout membre de l'espace voit
 * les chiffres globaux ; le détail par membre demande STATS_MEMBERS, sans
 * quoi chacun ne voit que sa propre ligne et ne peut filtrer que sur soi.
 */

interface SpaceAccess {
    space: { id: string; orgId: string; ownerId: string; membersId: string[] };
    perm: PermissionResult;
    canSeeMembers: boolean;
}

async function resolveAccess(userId: string, spaceId: string, orgId?: string): Promise<ServiceResult<SpaceAccess>> {
    const space = await prisma.workSpace.findFirst({
        where: { id: spaceId, ...(orgId ? { orgId } : {}) },
        select: { id: true, orgId: true, ownerId: true, membersId: true },
    });
    if (!space) return fail(404, 'Espace introuvable.');

    const perm = await getPermission(userId, { orgId: space.orgId, spaceId });
    if (!perm || !(await isSpaceMember(userId, spaceId, perm))) return fail(403, "Vous n'avez pas accès à cet espace.");
    if (!perm.isOwner && !perm.permissions['VIEW']) return fail(403, "Vous n'avez pas accès à cet espace.");

    return ok({ space, perm, canSeeMembers: perm.isOwner || !!perm.permissions['STATS_MEMBERS'] });
}

/** Filtre par membre : sur soi seulement, sauf avec STATS_MEMBERS. */
function memberFilter(access: SpaceAccess, userId: string, raw: string | undefined): ServiceResult<string[]> {
    const ids = parseIdList(raw);
    if (!access.canSeeMembers && ids.some(id => id !== userId)) {
        return fail(403, "Vous n'avez pas la permission de voir les statistiques des autres membres.");
    }
    return ok(ids);
}

function spaceMemberIds(space: SpaceAccess['space']): string[] {
    return [...new Set([space.ownerId, ...space.membersId])];
}

async function loadUsers(ids: Iterable<string>): Promise<StatsUser[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const users = await prisma.user.findMany({
        where: { id: { in: unique } },
        select: { id: true, name: true, avatarUrl: true },
    });
    return users.map(u => ({ id: u.id, name: u.name, avatarUrl: u.avatarUrl ?? null }));
}

async function loadTags(orgId: string, ids: Iterable<string>): Promise<StatsTag[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    return prisma.tag.findMany({
        where: { organizationId: orgId, id: { in: unique } },
        select: { id: true, name: true, color: true },
    });
}

async function loadQuota(orgId: string): Promise<{ orgUsed: number; orgMax: number }> {
    const [org, used] = await Promise.all([
        prisma.organization.findUnique({ where: { id: orgId }, select: { maxStorage: true } }),
        storageUsed(orgId),
    ]);
    return { orgUsed: Number(used), orgMax: Number(org?.maxStorage ?? 0) };
}

export async function getSpaceTaskStats(userId: string, orgId: string, spaceId: string, query: StatsQuery): Promise<ServiceResult<TaskStatsResponse>> {
    const accessResult = await resolveAccess(userId, spaceId, orgId);
    if (!accessResult.ok) return accessResult;
    const access = accessResult.data;

    const membersResult = memberFilter(access, userId, query.members);
    if (!membersResult.ok) return membersResult;
    const memberIds = membersResult.data;
    const tagIds = parseIdList(query.tags);

    const now = new Date();
    const period = resolvePeriod(query, now);

    const [rows, lists, firstEvent] = await Promise.all([
        prisma.task.findMany({
            where: {
                organizationId: orgId,
                spaceId,
                ...(memberIds.length ? { assignees: { some: { id: { in: memberIds } } } } : {}),
                ...(tagIds.length ? { tags: { some: { id: { in: tagIds } } } } : {}),
            },
            select: {
                id: true, title: true, status: true, statusChangedAt: true, createdAt: true, dueDate: true,
                archived: true, archivedAt: true, creatorId: true, parentTaskId: true, todoListId: true,
                assignees: { select: { id: true } },
                tags: { select: { id: true } },
                _count: { select: { attachments: true, linkedFiles: true } },
            },
        }),
        prisma.todoList.findMany({
            where: { organizationId: orgId, spaceId },
            select: { id: true, title: true },
            orderBy: { createdAt: 'asc' },
        }),
        prisma.taskEvent.findFirst({ where: { spaceId }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    ]);

    const tasks: TaskRow[] = rows.map(t => ({
        id: t.id, title: t.title, status: t.status, statusChangedAt: t.statusChangedAt, createdAt: t.createdAt,
        dueDate: t.dueDate, archived: t.archived, archivedAt: t.archivedAt, creatorId: t.creatorId,
        parentTaskId: t.parentTaskId, todoListId: t.todoListId,
        assigneeIds: t.assignees.map(a => a.id),
        tagIds: t.tags.map(g => g.id),
        hasFiles: t._count.attachments + t._count.linkedFiles > 0,
    }));

    const statusEvents = firstEvent
        ? await prisma.taskEvent.findMany({
            // Seuls servent les passages « en cours » (temps de cycle) et les
            // sorties de DONE dans la période (réouvertures).
            where: {
                spaceId,
                type: { in: ['CREATED', 'STATUS_CHANGED'] },
                createdAt: { lte: period.to },
                OR: [{ toStatus: 'IN_PROGRESS' }, { fromStatus: 'DONE', createdAt: { gte: period.from } }],
            },
            select: { taskId: true, fromStatus: true, toStatus: true, createdAt: true },
            orderBy: { createdAt: 'asc' },
        })
        : [];

    const computed = computeTaskStats({
        period,
        now,
        tasks,
        statusEvents,
        lists,
        memberIds: memberIds.length ? memberIds : spaceMemberIds(access.space),
        historySince: firstEvent?.createdAt ?? null,
    });

    if (!access.canSeeMembers) {
        computed.members = computed.members.filter(m => m.userId === userId);
    }

    const userIds = new Set<string>(computed.members.map(m => m.userId));
    for (const t of [...computed.stuck, ...computed.overdueTasks]) t.assigneeIds.forEach(id => userIds.add(id));

    const [users, tagsMeta] = await Promise.all([
        loadUsers(userIds),
        loadTags(orgId, computed.tags.flatMap(t => (t.tagId ? [t.tagId] : []))),
    ]);

    return ok({ ...computed, canSeeMembers: access.canSeeMembers, users, tagsMeta });
}

export async function getSpaceFileStats(userId: string, spaceId: string, query: StatsQuery): Promise<ServiceResult<FileStatsResponse>> {
    const accessResult = await resolveAccess(userId, spaceId);
    if (!accessResult.ok) return accessResult;
    const access = accessResult.data;
    const orgId = access.space.orgId;

    const membersResult = memberFilter(access, userId, query.members);
    if (!membersResult.ok) return membersResult;
    const memberIds = membersResult.data;
    const tagIds = parseIdList(query.tags);

    const now = new Date();
    const period = resolvePeriod(query, now);

    const canSeeQuota = access.perm.isOwner || !!access.perm.permissions['ORG_STORAGE'];

    const [taskRows, folders, quota] = await Promise.all([
        prisma.task.findMany({
            where: { organizationId: orgId, spaceId },
            select: {
                id: true,
                tags: { select: { id: true } },
                attachments: { select: { id: true } },
                linkedFiles: { select: { fileId: true } },
            },
        }),
        prisma.folder.findMany({
            where: { workspaceId: spaceId },
            select: { id: true, name: true, color: true, parentId: true, ownerId: true },
        }),
        canSeeQuota ? loadQuota(orgId) : null,
    ]);

    const allFiles = await prisma.storedFile.findMany({
        where: { workspaceId: spaceId },
        select: {
            id: true, originalName: true, mimeType: true, size: true, ownerId: true, folderId: true,
            messageId: true, taskId: true, createdAt: true, updatedAt: true,
        },
    });

    // Même visibilité que le gestionnaire de fichiers : un dossier ou fichier
    // en « aucun accès » ne compte pas, sinon les stats le révéleraient.
    const visible = await filterVisibleFileTree(userId, orgId, access.perm, folders, allFiles);

    const tasks = taskRows.map(t => ({
        id: t.id,
        tagIds: t.tags.map(g => g.id),
        fileIds: [...t.attachments.map(a => a.id), ...t.linkedFiles.map(l => l.fileId)],
    }));

    // Filtre par tag : les fichiers n'ont pas de tag, ils héritent de ceux des tâches liées.
    const taggedFileIds = tagIds.length
        ? new Set(tasks.filter(t => t.tagIds.some(id => tagIds.includes(id))).flatMap(t => t.fileIds))
        : null;

    const fileRows = visible.files.filter(f =>
        (!memberIds.length || memberIds.includes(f.ownerId)) && (!taggedFileIds || taggedFileIds.has(f.id)));

    const computed = computeFileStats({
        period,
        now,
        files: fileRows.map(f => ({
            id: f.id, name: f.originalName, mimeType: f.mimeType, size: Number(f.size), ownerId: f.ownerId,
            folderId: f.folderId, messageId: f.messageId, taskId: f.taskId, createdAt: f.createdAt, updatedAt: f.updatedAt,
        })),
        folders: visible.folders,
        tasks,
        memberIds: memberIds.length ? memberIds : spaceMemberIds(access.space),
        quota,
    });

    if (!access.canSeeMembers) {
        computed.members = computed.members.filter(m => m.userId === userId);
    }

    const userIds = new Set<string>(computed.members.map(m => m.userId));
    computed.largest.forEach(f => userIds.add(f.ownerId));

    const [users, tagsMeta] = await Promise.all([
        loadUsers(userIds),
        loadTags(orgId, computed.tags.map(t => t.tagId)),
    ]);

    return ok({ ...computed, canSeeMembers: access.canSeeMembers, users, tagsMeta });
}

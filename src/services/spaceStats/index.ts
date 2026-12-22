import { prisma } from '../../lib/prisma.js';
import getPermission, { type PermissionResult } from '../../utils/getPermission.js';
import { isSpaceMember } from '../../utils/access.js';
import { storageUsed } from '../../cdn/storageQuota.js';
import { canAccessStoredFile } from '../../cdn/fileAccess.js';
import { filterVisibleFileTree } from '../../utils/resolvePermission.js';
import { ok, fail, type ServiceResult } from '../ai/serviceResult.js';
import { parseIdList, resolvePeriod, type StatsQuery } from './period.js';
import { computeTaskStats, type TaskRow } from './tasksStats.js';
import { computeFileStats, type FileRow } from './filesStats.js';
import type { FileStatsResponse, StatsScopesResponse, StatsSpaceRef, StatsTag, StatsUser, TaskStatsResponse } from './types.js';

/**
 * Statistiques des tâches et des fichiers (Paramètres > Statistiques), sur
 * deux portées :
 *  - organisation : ORG_STATS. Tous les chiffres de l'organisation, détail
 *    par space et par membre compris. Les titres de tâches et noms de
 *    fichiers n'apparaissent que si l'utilisateur pourrait déjà les ouvrir.
 *  - space : SPACE_STATS + membre du space. Le détail des autres membres
 *    demande STATS_MEMBERS (ou ORG_STATS) ; sans, chacun ne voit que sa ligne.
 * Le quota de l'organisation demande ORG_STORAGE.
 */

export type StatsScope = { kind: 'org' } | { kind: 'space'; spaceId: string };

export interface StatsAccess {
    orgId: string;
    scope: StatsScope;
    perm: PermissionResult;
    canSeeMembers: boolean;
    canSeeQuota: boolean;
    /** Membres listés même sans activité. */
    memberIds: string[];
    /** Spaces dont le contenu (titres, noms) est lisible ; null = tous. */
    readableSpaceIds: Set<string> | null;
}

/** `?space=<id>` → portée space, sinon organisation. */
export function scopeFromQuery(space: string | undefined): StatsScope {
    return space ? { kind: 'space', spaceId: space } : { kind: 'org' };
}

async function readableSpaces(userId: string, orgId: string, perm: PermissionResult): Promise<Set<string> | null> {
    if (perm.isOwner) return null;
    const spaces = await prisma.workSpace.findMany({
        where: { orgId, membersId: { has: userId } },
        select: { id: true },
    });
    return new Set(spaces.map(s => s.id));
}

export async function resolveAccess(userId: string, orgId: string, scope: StatsScope): Promise<ServiceResult<StatsAccess>> {
    if (scope.kind === 'org') {
        const perm = await getPermission(userId, { orgId });
        if (!perm || (!perm.isOwner && !perm.permissions['ORG_STATS'])) {
            return fail(403, "Vous n'avez pas la permission de voir les statistiques de l'organisation.");
        }
        const members = await prisma.orgMember.findMany({ where: { organizationId: orgId }, select: { userId: true } });
        return ok({
            orgId, scope, perm,
            canSeeMembers: true,
            canSeeQuota: perm.isOwner || !!perm.permissions['ORG_STORAGE'],
            memberIds: members.map(m => m.userId),
            readableSpaceIds: await readableSpaces(userId, orgId, perm),
        });
    }

    const space = await prisma.workSpace.findFirst({
        where: { id: scope.spaceId, orgId },
        select: { id: true, ownerId: true, membersId: true },
    });
    if (!space) return fail(404, 'Espace introuvable.');

    const perm = await getPermission(userId, { orgId, spaceId: space.id });
    if (!perm || !(await isSpaceMember(userId, space.id, perm))) return fail(403, "Vous n'avez pas accès à cet espace.");
    if (!perm.isOwner && !perm.permissions['SPACE_STATS']) {
        return fail(403, "Vous n'avez pas la permission de voir les statistiques de cet espace.");
    }

    return ok({
        orgId, scope, perm,
        canSeeMembers: perm.isOwner || !!perm.permissions['STATS_MEMBERS'] || !!perm.permissions['ORG_STATS'],
        canSeeQuota: perm.isOwner || !!perm.permissions['ORG_STORAGE'],
        memberIds: [...new Set([space.ownerId, ...space.membersId])],
        readableSpaceIds: null,
    });
}

/** Portées consultables : l'organisation (ORG_STATS) et les spaces (SPACE_STATS). */
export async function listStatsScopes(userId: string, orgId: string): Promise<ServiceResult<StatsScopesResponse>> {
    const orgPerm = await getPermission(userId, { orgId });
    if (!orgPerm) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const spaces = await prisma.workSpace.findMany({
        where: { orgId, ...(orgPerm.isOwner ? {} : { membersId: { has: userId } }) },
        select: { id: true, name: true, logo: true },
        orderBy: { createdAt: 'asc' },
    });

    const allowed: StatsSpaceRef[] = [];
    for (const s of spaces) {
        const perm = await getPermission(userId, { orgId, spaceId: s.id });
        if (perm && (perm.isOwner || perm.permissions['SPACE_STATS'])) allowed.push({ id: s.id, name: s.name, logo: s.logo ?? null });
    }

    return ok({ org: orgPerm.isOwner || !!orgPerm.permissions['ORG_STATS'], spaces: allowed });
}

/** Filtre par membre : sur soi seulement, sauf avec le détail par membre. */
export function memberFilter(access: StatsAccess, userId: string, raw: string | undefined): ServiceResult<string[]> {
    const ids = parseIdList(raw);
    if (!access.canSeeMembers && ids.some(id => id !== userId)) {
        return fail(403, "Vous n'avez pas la permission de voir les statistiques des autres membres.");
    }
    return ok(ids);
}

const spaceWhere = (access: StatsAccess) => (access.scope.kind === 'space' ? { spaceId: access.scope.spaceId } : {});

export async function loadUsers(ids: Iterable<string>): Promise<StatsUser[]> {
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

export async function loadSpaces(orgId: string, ids: Iterable<string | null>): Promise<StatsSpaceRef[]> {
    const unique = [...new Set(ids)].filter((id): id is string => !!id);
    if (unique.length === 0) return [];
    const spaces = await prisma.workSpace.findMany({
        where: { orgId, id: { in: unique } },
        select: { id: true, name: true, logo: true },
    });
    return spaces.map(s => ({ id: s.id, name: s.name, logo: s.logo ?? null }));
}

async function loadQuota(orgId: string): Promise<{ orgUsed: number; orgMax: number }> {
    const [org, used] = await Promise.all([
        prisma.organization.findUnique({ where: { id: orgId }, select: { maxStorage: true } }),
        storageUsed(orgId),
    ]);
    return { orgUsed: Number(used), orgMax: Number(org?.maxStorage ?? 0) };
}

export async function getTaskStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery): Promise<ServiceResult<TaskStatsResponse>> {
    const accessResult = await resolveAccess(userId, orgId, scope);
    if (!accessResult.ok) return accessResult;
    const access = accessResult.data;

    const membersResult = memberFilter(access, userId, query.members);
    if (!membersResult.ok) return membersResult;
    const memberIds = membersResult.data;
    const tagIds = parseIdList(query.tags);

    const now = new Date();
    const period = resolvePeriod(query, now);
    const eventScope = scope.kind === 'space' ? { spaceId: scope.spaceId } : { organizationId: orgId };

    const [rows, lists, firstEvent] = await Promise.all([
        prisma.task.findMany({
            where: {
                organizationId: orgId,
                ...spaceWhere(access),
                ...(memberIds.length ? { assignees: { some: { id: { in: memberIds } } } } : {}),
                ...(tagIds.length ? { tags: { some: { id: { in: tagIds } } } } : {}),
            },
            select: {
                id: true, title: true, status: true, statusChangedAt: true, createdAt: true, dueDate: true,
                archived: true, archivedAt: true, creatorId: true, parentTaskId: true, todoListId: true, spaceId: true,
                assignees: { select: { id: true } },
                tags: { select: { id: true } },
                _count: { select: { attachments: true, linkedFiles: true } },
            },
        }),
        prisma.todoList.findMany({
            where: { organizationId: orgId, ...spaceWhere(access) },
            select: { id: true, title: true, spaceId: true, creatorId: true, assigneeId: true },
            orderBy: { createdAt: 'asc' },
        }),
        prisma.taskEvent.findFirst({ where: eventScope, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    ]);

    const tasks: TaskRow[] = rows.map(t => ({
        id: t.id, title: t.title, status: t.status, statusChangedAt: t.statusChangedAt, createdAt: t.createdAt,
        dueDate: t.dueDate, archived: t.archived, archivedAt: t.archivedAt, creatorId: t.creatorId,
        parentTaskId: t.parentTaskId, todoListId: t.todoListId, spaceId: t.spaceId,
        assigneeIds: t.assignees.map(a => a.id),
        tagIds: t.tags.map(g => g.id),
        hasFiles: t._count.attachments + t._count.linkedFiles > 0,
    }));

    // Titres : seulement ce que l'utilisateur pourrait déjà ouvrir (son space,
    // ou une tâche hors space dont il est créateur ou assigné).
    const readable = access.readableSpaceIds;
    const canRead = (spaceId: string | null, people: Array<string | null>) =>
        spaceId ? (!readable || readable.has(spaceId)) : people.includes(userId);
    const listableTaskIds = scope.kind === 'org'
        ? new Set(tasks.filter(t => canRead(t.spaceId, [t.creatorId, ...t.assigneeIds])).map(t => t.id))
        : null;
    const visibleLists = scope.kind === 'org'
        ? lists.filter(l => canRead(l.spaceId, [l.creatorId, l.assigneeId]))
        : lists;

    const statusEvents = firstEvent
        ? await prisma.taskEvent.findMany({
            // Seuls servent les passages « en cours » (temps de cycle) et les
            // sorties de DONE dans la période (réouvertures).
            where: {
                ...eventScope,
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
        lists: visibleLists.map(l => ({ id: l.id, title: l.title })),
        memberIds: memberIds.length ? memberIds : access.memberIds,
        historySince: firstEvent?.createdAt ?? null,
        bySpace: scope.kind === 'org',
        listableTaskIds,
    });

    if (!access.canSeeMembers) {
        computed.members = computed.members.filter(m => m.userId === userId);
    }

    const userIds = new Set<string>(computed.members.map(m => m.userId));
    for (const t of [...computed.stuck, ...computed.overdueTasks]) t.assigneeIds.forEach(id => userIds.add(id));

    const [users, tagsMeta, spacesMeta] = await Promise.all([
        loadUsers(userIds),
        loadTags(orgId, computed.tags.flatMap(t => (t.tagId ? [t.tagId] : []))),
        loadSpaces(orgId, computed.spaces.map(s => s.spaceId)),
    ]);

    return ok({ ...computed, scope: scope.kind, canSeeMembers: access.canSeeMembers, users, tagsMeta, spacesMeta });
}

/** Nombre de candidats examinés pour « Plus gros fichiers » en portée organisation. */
const LARGEST_CANDIDATES = 60;
const LARGEST_LIMIT = 8;

export async function getFileStats(userId: string, orgId: string, scope: StatsScope, query: StatsQuery): Promise<ServiceResult<FileStatsResponse>> {
    const accessResult = await resolveAccess(userId, orgId, scope);
    if (!accessResult.ok) return accessResult;
    const access = accessResult.data;

    const membersResult = memberFilter(access, userId, query.members);
    if (!membersResult.ok) return membersResult;
    const memberIds = membersResult.data;
    const tagIds = parseIdList(query.tags);

    const now = new Date();
    const period = resolvePeriod(query, now);
    const fileScope = scope.kind === 'space' ? { workspaceId: scope.spaceId } : { orgId };

    const [taskRows, folders, quota, allFiles] = await Promise.all([
        prisma.task.findMany({
            where: { organizationId: orgId, ...spaceWhere(access) },
            select: {
                id: true,
                tags: { select: { id: true } },
                attachments: { select: { id: true } },
                linkedFiles: { select: { fileId: true } },
            },
        }),
        scope.kind === 'space'
            ? prisma.folder.findMany({
                where: { workspaceId: scope.spaceId },
                select: { id: true, name: true, color: true, parentId: true, ownerId: true },
            })
            : prisma.folder.count({ where: { orgId } }),
        access.canSeeQuota ? loadQuota(orgId) : null,
        prisma.storedFile.findMany({
            where: fileScope,
            select: {
                id: true, originalName: true, mimeType: true, size: true, ownerId: true, folderId: true,
                messageId: true, dmMessageId: true, taskId: true, workspaceId: true, orgId: true,
                createdAt: true, updatedAt: true,
            },
        }),
    ]);

    // Portée space : même visibilité que le gestionnaire de fichiers (un
    // dossier / fichier en « aucun accès » ne compte pas). Portée organisation :
    // tout compte (ORG_STATS), mais seuls les fichiers lisibles sont nommés.
    let visibleFiles = allFiles;
    let visibleFolders: Array<{ id: string; name: string; color: string | null; parentId: string | null }> = [];
    let folderCount = typeof folders === 'number' ? folders : 0;
    if (Array.isArray(folders)) {
        const visible = await filterVisibleFileTree(userId, orgId, access.perm, folders, allFiles);
        visibleFiles = visible.files;
        visibleFolders = visible.folders;
        folderCount = visible.folders.length;
    }

    const tasks = taskRows.map(t => ({
        id: t.id,
        tagIds: t.tags.map(g => g.id),
        fileIds: [...t.attachments.map(a => a.id), ...t.linkedFiles.map(l => l.fileId)],
    }));

    // Filtre par tag : les fichiers n'ont pas de tag, ils héritent de ceux des tâches liées.
    const taggedFileIds = tagIds.length
        ? new Set(tasks.filter(t => t.tagIds.some(id => tagIds.includes(id))).flatMap(t => t.fileIds))
        : null;

    const fileRows = visibleFiles.filter(f =>
        (!memberIds.length || memberIds.includes(f.ownerId)) && (!taggedFileIds || taggedFileIds.has(f.id)));

    let listableFileIds: Set<string> | null = null;
    if (scope.kind === 'org') {
        listableFileIds = new Set();
        const candidates = [...fileRows].sort((a, b) => Number(b.size - a.size)).slice(0, LARGEST_CANDIDATES);
        for (const f of candidates) {
            if (listableFileIds.size >= LARGEST_LIMIT) break;
            if (await canAccessStoredFile(userId, f, 'READ')) listableFileIds.add(f.id);
        }
    }

    const files: FileRow[] = fileRows.map(f => ({
        id: f.id, name: f.originalName, mimeType: f.mimeType, size: Number(f.size), ownerId: f.ownerId,
        folderId: f.folderId, messageId: f.messageId, dmMessageId: f.dmMessageId, taskId: f.taskId,
        spaceId: f.workspaceId, createdAt: f.createdAt, updatedAt: f.updatedAt,
    }));

    const computed = computeFileStats({
        period,
        now,
        files,
        folders: visibleFolders,
        tasks,
        memberIds: memberIds.length ? memberIds : access.memberIds,
        quota,
        bySpace: scope.kind === 'org',
        listableFileIds,
    });
    computed.kpis.folders = folderCount;

    if (!access.canSeeMembers) {
        computed.members = computed.members.filter(m => m.userId === userId);
    }

    const userIds = new Set<string>(computed.members.map(m => m.userId));
    computed.largest.forEach(f => userIds.add(f.ownerId));

    const [users, tagsMeta, spacesMeta] = await Promise.all([
        loadUsers(userIds),
        loadTags(orgId, computed.tags.map(t => t.tagId)),
        loadSpaces(orgId, computed.spaces.map(s => s.spaceId)),
    ]);

    return ok({ ...computed, scope: scope.kind, canSeeMembers: access.canSeeMembers, users, tagsMeta, spacesMeta });
}

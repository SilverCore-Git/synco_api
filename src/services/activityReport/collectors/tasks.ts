/**
 * Collecteurs des sections « tâches ».
 *
 * Task.title est `/// @encrypted` (chiffrement au repos réversible par
 * l'API), pas E2EE : le titre réel peut donc figurer dans l'e-mail — à la
 * différence du contenu des messages.
 *
 * Chaque requête est bornée à la portée du rapport, puis chaque résultat
 * repasse par SpaceAccessGate : la portée dit ce que l'utilisateur veut voir,
 * la permission dit ce qu'il a le droit de voir.
 */

import { prisma } from '@/lib/prisma.js';
import { SpaceAccessGate } from '../permissionGate.js';
import { emptySection, type CollectContext, type SectionItem, type SectionResult } from '../types.js';

/** Marge de sécurité : on lit plus que `itemLimit` pour que le filtrage par
 *  permission ne vide pas une page entière, sans charger toute la base. */
const FETCH_MULTIPLIER = 5;
const MAX_FETCH = 500;

function fetchSize(itemLimit: number): number {
    return Math.min(MAX_FETCH, Math.max(itemLimit, 1) * FETCH_MULTIPLIER);
}

interface TaskFilters {
    /** 'me' (défaut) : seulement les tâches de l'utilisateur. 'anyone' : toutes celles visibles. */
    assignee?: 'me' | 'anyone';
    /** Restreint à ces tags (ids). Vide = pas de restriction. */
    tagIds?: string[];
    /** Restreint à ces listes de tâches (ids). */
    todoListIds?: string[];
    /** TASKS_DUE_SOON : horizon en jours. */
    withinDays?: number;
}

function readFilters(raw: Record<string, unknown>): TaskFilters {
    return {
        assignee: raw.assignee === 'anyone' ? 'anyone' : 'me',
        tagIds: Array.isArray(raw.tagIds) ? (raw.tagIds as string[]) : [],
        todoListIds: Array.isArray(raw.todoListIds) ? (raw.todoListIds as string[]) : [],
        withinDays: typeof raw.withinDays === 'number' ? raw.withinDays : 7,
    };
}

/** Clauses communes : portée du rapport, filtres utilisateur, hors archivées. */
function baseWhere(ctx: CollectContext, filters: TaskFilters) {
    return {
        organizationId: ctx.scope.orgId,
        ...(ctx.scope.spaceId ? { spaceId: ctx.scope.spaceId } : {}),
        archived: false,
        ...(filters.assignee === 'me' ? { assignees: { some: { id: ctx.userId } } } : {}),
        ...(filters.tagIds && filters.tagIds.length > 0
            ? { tags: { some: { id: { in: filters.tagIds } } } }
            : {}),
        ...(filters.todoListIds && filters.todoListIds.length > 0
            ? { todoListId: { in: filters.todoListIds } }
            : {}),
    };
}

const taskSelect = {
    id: true,
    title: true,
    spaceId: true,
    organizationId: true,
    dueDate: true,
    status: true,
    todoList: { select: { title: true } },
} as const;

type TaskRow = {
    id: string;
    title: string;
    spaceId: string | null;
    organizationId: string;
    dueDate: Date | null;
    status: string;
    todoList: { title: string } | null;
};

function routeFor(task: TaskRow): string {
    return task.spaceId
        ? `/${task.organizationId}/${task.spaceId}/tasks?select=${task.id}`
        : `/${task.organizationId}/tasks?select=${task.id}`;
}

const dateFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' });

function dueMeta(dueDate: Date | null, now: Date): string | undefined {
    if (!dueDate) return undefined;
    const days = Math.round((dueDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
    if (days < 0) return `en retard de ${Math.abs(days)} jour${Math.abs(days) > 1 ? 's' : ''}`;
    if (days === 0) return "échéance aujourd'hui";
    if (days === 1) return 'échéance demain';
    return `échéance le ${dateFmt.format(dueDate)}`;
}

/** Applique le garde-fou de permission, puis la limite d'affichage. */
async function toResult(ctx: CollectContext, rows: TaskRow[], now: Date): Promise<SectionResult> {
    const gate = new SpaceAccessGate(ctx.userId, ctx.scope.orgId);
    const allowed = await gate.filter(rows, t => t.spaceId);

    const items: SectionItem[] = allowed.slice(0, ctx.itemLimit).map(task => ({
        label: task.title,
        meta: [dueMeta(task.dueDate, now), task.todoList?.title].filter(Boolean).join(' · ') || undefined,
        route: routeFor(task),
    }));

    return { items, counts: [], total: allowed.length };
}

export async function collectTasksAssigned(ctx: CollectContext): Promise<SectionResult> {
    const filters = readFilters(ctx.filters);
    const rows = await prisma.task.findMany({
        where: {
            ...baseWhere(ctx, filters),
            createdAt: { gt: ctx.window.start, lte: ctx.window.end },
            // Une tâche qu'on s'est assignée soi-même n'est pas une nouvelle.
            creatorId: { not: ctx.userId },
        },
        select: taskSelect,
        orderBy: { createdAt: 'desc' },
        take: fetchSize(ctx.itemLimit),
    });
    return toResult(ctx, rows, ctx.window.end);
}

export async function collectTasksCompleted(ctx: CollectContext): Promise<SectionResult> {
    const filters = readFilters(ctx.filters);
    const rows = await prisma.task.findMany({
        where: {
            ...baseWhere(ctx, filters),
            status: 'DONE',
            statusChangedAt: { gt: ctx.window.start, lte: ctx.window.end },
        },
        select: taskSelect,
        orderBy: { statusChangedAt: 'desc' },
        take: fetchSize(ctx.itemLimit),
    });
    return toResult(ctx, rows, ctx.window.end);
}

/**
 * Section d'état : ne dépend pas de la fenêtre, décrit la situation au moment
 * de l'envoi. Un rapport qui n'en contient que de ce genre n'est jamais vide.
 */
export async function collectTasksOverdue(ctx: CollectContext): Promise<SectionResult> {
    const filters = readFilters(ctx.filters);
    const rows = await prisma.task.findMany({
        where: {
            ...baseWhere(ctx, filters),
            status: { not: 'DONE' },
            dueDate: { lt: ctx.window.end },
        },
        select: taskSelect,
        orderBy: { dueDate: 'asc' },
        take: fetchSize(ctx.itemLimit),
    });
    return toResult(ctx, rows, ctx.window.end);
}

/** Section d'état également : les échéances des N prochains jours. */
export async function collectTasksDueSoon(ctx: CollectContext): Promise<SectionResult> {
    const filters = readFilters(ctx.filters);
    const horizon = new Date(
        ctx.window.end.getTime() + Math.max(1, filters.withinDays ?? 7) * 24 * 60 * 60 * 1000
    );

    const rows = await prisma.task.findMany({
        where: {
            ...baseWhere(ctx, filters),
            status: { not: 'DONE' },
            dueDate: { gte: ctx.window.end, lte: horizon },
        },
        select: taskSelect,
        orderBy: { dueDate: 'asc' },
        take: fetchSize(ctx.itemLimit),
    });
    return toResult(ctx, rows, ctx.window.end);
}

export async function collectTasksStatusChanged(ctx: CollectContext): Promise<SectionResult> {
    const filters = readFilters(ctx.filters);
    const rows = await prisma.task.findMany({
        where: {
            ...baseWhere(ctx, filters),
            statusChangedAt: { gt: ctx.window.start, lte: ctx.window.end },
            status: { not: 'DONE' }, // les terminées ont leur propre section
        },
        select: taskSelect,
        orderBy: { statusChangedAt: 'desc' },
        take: fetchSize(ctx.itemLimit),
    });

    const gate = new SpaceAccessGate(ctx.userId, ctx.scope.orgId);
    const allowed = await gate.filter(rows, t => t.spaceId);

    const statusLabel: Record<string, string> = {
        TODO: 'à faire',
        IN_PROGRESS: 'en cours',
        DONE: 'terminée',
    };

    return {
        items: allowed.slice(0, ctx.itemLimit).map(task => ({
            label: task.title,
            meta: `passée à « ${statusLabel[task.status] ?? task.status} »`,
            route: routeFor(task),
        })),
        counts: [],
        total: allowed.length,
    };
}

export const EMPTY = emptySection;

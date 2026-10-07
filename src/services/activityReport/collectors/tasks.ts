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
import type { Tone } from '../../emailLayout.js';
import {
    emptySection,
    type CollectContext, type ItemBadge, type ItemLeading,
    type SectionItem, type SectionResult,
} from '../types.js';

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
        // Une tâche hors espace n'est visible que de son créateur et de ses
        // assignés (cf. listMyTasks) : « anyone » ne l'étend qu'aux espaces,
        // que le garde-fou de permission filtre ensuite (audit QA8).
        AND: [{ OR: [{ spaceId: { not: null } }, { creatorId: ctx.userId }, { assignees: { some: { id: ctx.userId } } }] }],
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
    tags: { select: { name: true } },
} as const;

type TaskRow = {
    id: string;
    title: string;
    spaceId: string | null;
    organizationId: string;
    dueDate: Date | null;
    status: string;
    todoList: { title: string } | null;
    tags: { name: string }[];
};

function routeFor(task: TaskRow): string {
    return task.spaceId
        ? `/${task.organizationId}/${task.spaceId}/tasks?select=${task.id}`
        : `/${task.organizationId}/tasks?select=${task.id}`;
}

const dayFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric' });
const monthFmt = new Intl.DateTimeFormat('fr-FR', { month: 'short' });
const dateFmt = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long' });

/** Écart en jours pleins : c'est lui qui décide du ton, pas l'heure exacte. */
function daysUntil(due: Date, now: Date): number {
    return Math.round((due.getTime() - now.getTime()) / (24 * 60 * 60 * 1000));
}

/** Puce d'échéance — la couleur porte l'urgence, le texte porte la date. */
function dueBadge(dueDate: Date | null, now: Date): ItemBadge | null {
    if (!dueDate) return null;
    const days = daysUntil(dueDate, now);

    if (days < 0) {
        const late = Math.abs(days);
        return { text: `En retard de ${late} jour${late > 1 ? 's' : ''}`, tone: 'danger' };
    }
    if (days === 0) return { text: "Aujourd'hui", tone: 'warning' };
    if (days === 1) return { text: 'Demain', tone: 'warning' };
    return { text: dateFmt.format(dueDate), tone: 'muted' };
}

/** Bloc de gauche : le quantième, pour situer une échéance d'un coup d'œil. */
function dueLeading(dueDate: Date | null, now: Date): ItemLeading | undefined {
    if (!dueDate) return undefined;
    const days = daysUntil(dueDate, now);
    return {
        kind: 'date',
        primary: dayFmt.format(dueDate),
        // 'oct.' -> 'oct' : le point fait doublon avec les capitales de la pastille.
        secondary: monthFmt.format(dueDate).replace('.', ''),
        tone: days < 0 ? 'danger' : days <= 1 ? 'warning' : 'muted',
    };
}

const STATUS_LABEL: Record<string, string> = {
    TODO: 'À faire',
    IN_PROGRESS: 'En cours',
    DONE: 'Terminée',
};

const STATUS_TONE: Record<string, Tone> = {
    TODO: 'muted',
    IN_PROGRESS: 'warning',
    DONE: 'success',
};

interface CardOptions {
    /** Faux quand l'échéance n'apporte rien (une tâche terminée, par exemple). */
    showDue?: boolean;
    showStatus?: boolean;
    /** Force le liseré ; sinon rouge si en retard, vert sinon. */
    accent?: Tone;
}

/** Applique le garde-fou de permission, puis la limite d'affichage. */
async function toResult(
    ctx: CollectContext,
    rows: TaskRow[],
    now: Date,
    opts: CardOptions = {}
): Promise<SectionResult> {
    const gate = new SpaceAccessGate(ctx.userId, ctx.scope.orgId);
    const allowed = await gate.filter(rows, t => t.spaceId);

    const items: SectionItem[] = allowed.slice(0, ctx.itemLimit).map(task => {
        const badges: ItemBadge[] = [];

        if (opts.showStatus) {
            badges.push({
                text: STATUS_LABEL[task.status] ?? task.status,
                tone: STATUS_TONE[task.status] ?? 'muted',
            });
        }
        if (opts.showDue !== false) {
            const due = dueBadge(task.dueDate, now);
            if (due) badges.push(due);
        }
        if (task.todoList?.title) {
            badges.push({ text: task.todoList.title, tone: 'muted' });
        }
        // Un seul tag affiché : au-delà, les puces mangent la ligne et le titre
        // de la tâche cesse d'être ce qu'on lit en premier.
        if (task.tags.length > 0 && task.tags[0]) {
            badges.push({ text: task.tags[0].name, tone: 'default' });
        }

        const overdue = task.dueDate != null && daysUntil(task.dueDate, now) < 0;

        return {
            label: task.title,
            // Conservé pour la version texte brut, où les puces n'existent pas.
            meta: badges.map(b => b.text).join(' · ') || undefined,
            badges,
            leading: opts.showDue !== false ? dueLeading(task.dueDate, now) : undefined,
            accent: opts.accent ?? (overdue ? 'danger' : 'default'),
            route: routeFor(task),
        };
    });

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
    // L'échéance d'une tâche terminée n'apprend plus rien : le liseré vert suffit.
    return toResult(ctx, rows, ctx.window.end, { showDue: false, accent: 'success' });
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
    return toResult(ctx, rows, ctx.window.end, { accent: 'danger' });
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
    return toResult(ctx, rows, ctx.window.end, { showStatus: true, showDue: false, accent: 'warning' });
}

export const EMPTY = emptySection;

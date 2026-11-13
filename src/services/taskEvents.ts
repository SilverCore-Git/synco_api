import type { TaskEventType } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

interface TaskScope {
    id: string;
    organizationId: string;
    spaceId?: string | null;
}

interface TaskEventInput {
    type: TaskEventType;
    fromStatus?: string | null;
    toStatus?: string | null;
    targetUserId?: string | null;
}

/**
 * Historique des tâches (TaskEvent) : n'écrit que ce qui a réellement changé.
 * Un échec d'écriture est journalisé sans faire échouer l'action de
 * l'utilisateur : l'historique sert aux statistiques, pas au métier.
 */
export async function recordTaskEvents(task: TaskScope, actorId: string | null, events: TaskEventInput[]): Promise<void> {
    if (events.length === 0) return;
    try {
        await prisma.taskEvent.createMany({
            data: events.map(e => ({
                taskId: task.id,
                organizationId: task.organizationId,
                spaceId: task.spaceId ?? null,
                actorId,
                type: e.type,
                fromStatus: e.fromStatus ?? null,
                toStatus: e.toStatus ?? null,
                targetUserId: e.targetUserId ?? null,
            })),
        });
    } catch (error) {
        console.error('[taskEvents] écriture de l\'historique impossible', error);
    }
}

/** Évènements d'une création : la tâche, puis chaque assignation initiale. */
export function creationEvents(status: string, assigneeIds: readonly string[]): TaskEventInput[] {
    return [
        { type: 'CREATED', toStatus: status },
        ...assigneeIds.map(id => ({ type: 'ASSIGNED' as const, targetUserId: id })),
    ];
}

/** Différence entre l'état avant et après une mise à jour. */
export function updateEvents(
    before: { status: string; archived: boolean; assigneeIds: readonly string[] },
    after: { status: string; archived: boolean; assigneeIds?: readonly string[] },
): TaskEventInput[] {
    const events: TaskEventInput[] = [];
    if (after.status !== before.status) {
        events.push({ type: 'STATUS_CHANGED', fromStatus: before.status, toStatus: after.status });
    }
    if (after.archived !== before.archived) {
        events.push({ type: after.archived ? 'ARCHIVED' : 'UNARCHIVED' });
    }
    if (after.assigneeIds) {
        const prev = new Set(before.assigneeIds);
        const next = new Set(after.assigneeIds);
        for (const id of next) if (!prev.has(id)) events.push({ type: 'ASSIGNED', targetUserId: id });
        for (const id of prev) if (!next.has(id)) events.push({ type: 'UNASSIGNED', targetUserId: id });
    }
    return events;
}

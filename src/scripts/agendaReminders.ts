/**
 * Poller de rappels Agenda — tourne chaque minute (`node-cron`).
 *
 * `node-cron@^4.6.0` : version 4.6.0 publiée le 2026-07-05 sur le registre
 * npm (vérifié via `GET https://registry.npmjs.org/node-cron`), soit bien
 * plus de 7 jours avant son ajout ici (12/09/2026) — règle projet "nouvelle
 * dépendance ≥ 7 jours".
 *
 * Deux familles de rappels (cf. plan Équipes/Agenda §4) :
 *  - `fireOneOffReminders` : événements ponctuels, `remindAt` déjà calculé à
 *    la création du rappel.
 *  - `fireRecurringReminders` : rappels posés sur la racine d'une série
 *    récurrente (`remindAt` toujours null pour ceux-ci — cf. `addReminder`
 *    dans `agendaService.ts`) — la prochaine occurrence est recalculée à
 *    chaque passage via `computeNextOccurrenceOnOrAfter`, dédupliquée par
 *    `lastFiredOccurrenceStart`.
 */
import cron from 'node-cron';
import { prisma } from '@/lib/prisma.js';
import { createAndSendNotification } from '@/services/notificationService.js';
import { io } from '@/websocket/ws.js';
import {
    computeNextOccurrenceOnOrAfter,
    type RootEventLike,
    type ExceptionEventLike,
    type RecurrenceRule
} from '@/services/agenda/recurrence.js';

const BATCH_SIZE = 200;
// Marge de rattrapage : une occurrence dont le déclenchement était dû dans
// les dernières 24h est encore notifiée (tolère un redémarrage/downtime du
// poller), au-delà elle est simplement dépassée par la série qui avance.
const CATCH_UP_WINDOW_MS = 24 * 60 * 60 * 1000;

async function fireOneOffReminders(): Promise<void> {
    const now = new Date();

    const dueReminders = await prisma.eventReminder.findMany({
        where: { sent: false, remindAt: { lte: now } },
        include: { event: { select: { id: true, title: true, organizationId: true, startAt: true, endAt: true, allDay: true, location: true } } },
        take: BATCH_SIZE
    });

    for (const reminder of dueReminders) {
        try {
            const notification = await createAndSendNotification({
                userId: reminder.userId,
                senderId: reminder.userId,
                type: 'EVENT_REMINDER',
                title: "Rappel d'événement",
                body: `"${reminder.event.title}" commence bientôt.`,
                data: {
                    type: 'EVENT_REMINDER',
                    eventId: reminder.event.id,
                    route: `/${reminder.event.organizationId}/agenda?eventId=${reminder.event.id}`
                },
                metadata: {
                    startAt: reminder.event.startAt.toISOString(),
                    endAt: reminder.event.endAt.toISOString(),
                    allDay: reminder.event.allDay,
                    location: reminder.event.location
                }
            });
            // Sans cet emit, le centre de notifications (useNotification.ts, écoute
            // 'notification:push') ne se met à jour qu'au prochain rechargement.
            io.to(`user:${reminder.userId}`).emit('notification:push', notification);

            await prisma.eventReminder.update({
                where: { id: reminder.id },
                data: { sent: true, sentAt: new Date() }
            });
        } catch (error) {
            console.error('[agendaReminders] fireOneOffReminders error for reminder', reminder.id, error);
        }
    }
}

async function fireRecurringReminders(): Promise<void> {
    const now = new Date();
    const searchFrom = new Date(now.getTime() - CATCH_UP_WINDOW_MS);

    // `remindAt` n'est jamais renseigné pour un rappel posé sur une racine
    // récurrente (cf. `addReminder`) — ce filtre suffit à les isoler sans
    // avoir à interroger le JSON `recurrenceRule` de l'événement en base.
    const recurringReminders = await prisma.eventReminder.findMany({
        where: { sent: false, remindAt: null },
        include: { event: true },
        take: BATCH_SIZE
    });

    for (const reminder of recurringReminders) {
        try {
            const root = reminder.event;
            if (!root.recurrenceRule) continue; // garde-fou défensif : ne devrait jamais arriver

            const exceptions = await prisma.calendarEvent.findMany({ where: { recurrenceParentId: root.id } });

            const rootLike: RootEventLike = {
                id: root.id,
                title: root.title,
                description: root.description,
                location: root.location,
                startAt: root.startAt,
                endAt: root.endAt,
                allDay: root.allDay,
                color: root.color,
                creatorId: root.creatorId,
                recurrenceRule: root.recurrenceRule as unknown as RecurrenceRule,
                attendees: [],
                // Sans effet ici : externalConnectionId ne sert qu'au masquage
                // client d'un calendrier externe, jamais au calcul de rappel.
                externalConnectionId: null
            };
            const exceptionLikes: ExceptionEventLike[] = exceptions.map(exc => ({
                title: exc.title,
                description: exc.description,
                location: exc.location,
                startAt: exc.startAt,
                endAt: exc.endAt,
                allDay: exc.allDay,
                color: exc.color,
                creatorId: exc.creatorId,
                originalStartAt: exc.originalStartAt as Date,
                isCancelled: exc.isCancelled,
                attendees: [],
                externalConnectionId: null
            }));

            const next = computeNextOccurrenceOnOrAfter(rootLike, exceptionLikes, searchFrom);
            if (!next) continue;

            const occurrenceStart = new Date(next.startAt);
            const fireAt = new Date(occurrenceStart.getTime() - reminder.minutesBefore * 60 * 1000);
            const alreadyFired = !!reminder.lastFiredOccurrenceStart
                && reminder.lastFiredOccurrenceStart.getTime() === occurrenceStart.getTime();

            if (alreadyFired || fireAt > now) continue;

            const notification = await createAndSendNotification({
                userId: reminder.userId,
                senderId: reminder.userId,
                type: 'EVENT_REMINDER',
                title: "Rappel d'événement",
                body: `"${next.title}" commence bientôt.`,
                data: {
                    type: 'EVENT_REMINDER',
                    eventId: root.id,
                    occurrenceStartAt: next.startAt,
                    route: `/${root.organizationId}/agenda?eventId=${root.id}`
                },
                metadata: {
                    startAt: occurrenceStart.toISOString(),
                    endAt: new Date(next.endAt).toISOString(),
                    allDay: next.allDay,
                    location: next.location
                }
            });
            io.to(`user:${reminder.userId}`).emit('notification:push', notification);

            await prisma.eventReminder.update({
                where: { id: reminder.id },
                data: { lastFiredOccurrenceStart: occurrenceStart }
            });
        } catch (error) {
            console.error('[agendaReminders] fireRecurringReminders error for reminder', reminder.id, error);
        }
    }
}

async function tick(): Promise<void> {
    await fireOneOffReminders();
    await fireRecurringReminders();
}

cron.schedule('* * * * *', () => {
    tick().catch(error => console.error('[agendaReminders] tick error', error));
});

console.log('[agendaReminders] Poller de rappels Agenda démarré (toutes les minutes).');

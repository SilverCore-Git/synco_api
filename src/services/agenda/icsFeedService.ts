import ical, { ICalEventStatus, ICalCalendarMethod, ICalEventRepeatingFreq } from 'ical-generator';
import { prisma } from '@/lib/prisma.js';
import type { RecurrenceRule, RecurrenceFreq } from './recurrence.js';

// Périmètre volontairement restreint à "mes propres événements" (créés par
// moi ou où je suis invité) — jamais les calendriers de collègues consultés
// via CalendarAccessGrant : leur propriétaire a autorisé une consultation
// dans Synco, pas une redistribution de ses données vers un lien public que
// je pourrais partager à mon tour. Élargir ce périmètre serait exactement le
// type de fuite BOLA-adjacente déjà rencontrée sur ce module (voir l'audit
// du 2026-09-14) — le partage d'un agenda tiers reste un choix qui appartient
// à SON propriétaire, jamais à qui le consulte.

const FREQ_MAP: Record<RecurrenceFreq, ICalEventRepeatingFreq> = {
    DAILY: ICalEventRepeatingFreq.DAILY,
    WEEKLY: ICalEventRepeatingFreq.WEEKLY,
    MONTHLY: ICalEventRepeatingFreq.MONTHLY,
    YEARLY: ICalEventRepeatingFreq.YEARLY
};

function toIcalRepeating(rule: RecurrenceRule) {
    return {
        freq: FREQ_MAP[rule.freq],
        interval: rule.interval,
        count: rule.count,
        until: rule.until ? new Date(rule.until) : undefined
    };
}

export async function buildAgendaIcsFeed(userId: string, orgId: string, calendarName: string): Promise<string> {
    const roots = await prisma.calendarEvent.findMany({
        where: {
            organizationId: orgId,
            recurrenceParentId: null,
            OR: [
                { creatorId: userId },
                { attendees: { some: { userId } } }
            ]
        }
    });

    const rootIds = roots.map(r => r.id);
    const exceptions = rootIds.length > 0
        ? await prisma.calendarEvent.findMany({ where: { recurrenceParentId: { in: rootIds } } })
        : [];

    const calendar = ical({
        name: calendarName,
        prodId: '//SilverCore//Synco Agenda//FR',
        method: ICalCalendarMethod.PUBLISH,
        // Suggestion de fréquence de rafraîchissement (secondes) aux clients
        // qui la respectent (Apple/Outlook) — n'empêche pas un "sync now"
        // manuel côté client, c'est juste un indice.
        ttl: 60 * 60
    });

    for (const root of roots) {
        calendar.createEvent({
            id: root.id,
            start: root.startAt,
            end: root.endAt,
            allDay: root.allDay,
            timezone: root.allDay ? undefined : root.timezone,
            summary: root.title,
            description: root.description || undefined,
            location: root.location || undefined,
            repeating: root.recurrenceRule ? toIcalRepeating(root.recurrenceRule as unknown as RecurrenceRule) : undefined,
            lastModified: root.updatedAt
        });
    }

    for (const exc of exceptions) {
        calendar.createEvent({
            // Même UID que le maître : c'est le RECURRENCE-ID (pas l'UID) qui
            // distingue cette occurrence-là dans un flux RFC 5545.
            id: exc.recurrenceParentId!,
            recurrenceId: exc.originalStartAt!,
            start: exc.startAt,
            end: exc.endAt,
            allDay: exc.allDay,
            timezone: exc.allDay ? undefined : exc.timezone,
            summary: exc.title,
            description: exc.description || undefined,
            location: exc.location || undefined,
            status: exc.isCancelled ? ICalEventStatus.CANCELLED : undefined,
            lastModified: exc.updatedAt
        });
    }

    return calendar.toString();
}

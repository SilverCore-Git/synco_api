import type { calendar_v3 } from '@googleapis/calendar';
import { mapSyncoRecurrenceToGoogle } from '../agenda/googleRRuleMapper.js';
import type { RecurrenceRule } from '../agenda/recurrence.js';

export interface SyncoEventLike {
    title: string;
    description: string | null;
    location: string | null;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    timezone: string;
    recurrenceRule?: RecurrenceRule | null;
}

export function toGoogleEventBody(event: SyncoEventLike): calendar_v3.Schema$Event {
    const body: calendar_v3.Schema$Event = {
        summary: event.title,
        description: event.description ?? undefined,
        location: event.location ?? undefined,
        start: event.allDay
            ? { date: event.startAt.toISOString().slice(0, 10) }
            : { dateTime: event.startAt.toISOString(), timeZone: event.timezone }
    };

    body.end = event.allDay
        ? { date: event.endAt.toISOString().slice(0, 10) }
        : { dateTime: event.endAt.toISOString(), timeZone: event.timezone };

    if (event.recurrenceRule !== undefined) {
        body.recurrence = mapSyncoRecurrenceToGoogle(event.recurrenceRule ?? null);
    }

    return body;
}

export interface MappedGoogleEvent {
    title: string;
    description: string | null;
    location: string | null;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
}

export function fromGoogleEvent(event: calendar_v3.Schema$Event): MappedGoogleEvent | null {
    const start = event.start;
    const end = event.end;
    if (!start || !end) return null;

    const allDay = !!start.date && !start.dateTime;
    const startAt = allDay ? new Date(`${start.date}T00:00:00.000Z`) : new Date(start.dateTime!);
    const endAt = allDay ? new Date(`${end.date}T00:00:00.000Z`) : new Date(end.dateTime!);
    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) return null;

    return {
        title: event.summary?.slice(0, 200) || '(Sans titre)',
        description: event.description ? event.description.slice(0, 5000) : null,
        location: event.location ? event.location.slice(0, 500) : null,
        startAt,
        endAt,
        allDay
    };
}

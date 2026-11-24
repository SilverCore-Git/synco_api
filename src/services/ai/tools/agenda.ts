import { z } from 'zod';
import {
    checkAgendaModule, listEvents, createEvent, getEvent, updateEvent, deleteEvent, updateOccurrence,
    cancelOccurrence, addAttendees, removeAttendee, respondToInvite, addReminder, removeReminder, listMyReminders,
    type CreateEventInput, type UpdateEventInput,
} from '../../agendaService.js';
import {
    requestAccess, inviteAccess, respondToGrant, revokeGrant, listMyGrants, setGrantColor,
} from '../../calendarAccessService.js';
import {
    listConnections, addIcsUrlConnection, updateIcsUrlConnection, triggerManualSync, disconnectConnection,
} from '../../externalCalendarService.js';
import type { OccurrenceInstance } from '../../agenda/recurrence.js';
import { fail, ok, type ServiceResult } from '../serviceResult.js';
import type { ToolExecutionContext, ToolSpec } from '../toolSpec.js';

/** Bornes des résultats (orgs de 1000 membres et plus : jamais une liste sans plafond dans le contexte du modèle). */
export const MAX_EVENT_OCCURRENCES = 200;
export const MAX_REMINDERS = 100;
export const MAX_GRANTS_PER_SIDE = 100;
export const MAX_CONNECTIONS = 50;
const MAX_RANGE_DAYS = 92;

const id = z.string().min(1).max(100);
const isoDate = z.string().datetime();
const levelEnum = z.enum(['READ', 'WRITE']);
const recurrence = z.object({
    freq: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']),
    interval: z.number().int().positive().max(1000),
    until: isoDate.optional(),
    count: z.number().int().positive().max(1000).optional(),
});

/** Plafonne une liste et dit combien d'éléments ont été omis. */
export function bound<T>(items: readonly T[], max: number): { items: T[]; total: number; truncated: boolean } {
    return { items: items.slice(0, max), total: items.length, truncated: items.length > max };
}

/**
 * Exécution d'un outil d'agenda : arguments validés par le schéma de l'outil, puis module Agenda contrôlé
 * comme le fait le middleware `checkAgendaEnabled` des routes, puis le service que la route appelle aussi.
 */
function run<S extends z.ZodTypeAny>(
    schema: S,
    fn: (ctx: { orgId: string; userId: string }, args: z.infer<S>) => Promise<ServiceResult<unknown>>,
): (ctx: ToolExecutionContext) => Promise<ServiceResult<unknown>> {
    return async ({ orgId, userId, args }) => {
        const parsed = schema.safeParse(args);
        if (!parsed.success) return fail(400, 'Paramètres invalides.');
        const module = await checkAgendaModule(orgId);
        if (!module.ok) return module;
        return fn({ orgId, userId }, parsed.data);
    };
}

const noParams = z.object({});
const listEventsParams = z.object({ from: isoDate, to: isoDate, calendars: z.array(id).max(20).optional() });
const eventIdParams = z.object({ eventId: id });
const eventFields = {
    title: z.string().min(1).max(200),
    start: isoDate,
    end: isoDate,
    allDay: z.boolean(),
    location: z.string().max(500).nullable(),
    description: z.string().max(5000).nullable(),
    attendeeIds: z.array(id).max(200),
    recurrence: recurrence.nullable(),
};
const createEventParams = z.object({
    title: eventFields.title,
    start: eventFields.start,
    end: eventFields.end,
    allDay: eventFields.allDay.optional(),
    location: eventFields.location.optional(),
    description: eventFields.description.optional(),
    attendeeIds: eventFields.attendeeIds.optional(),
    recurrence: eventFields.recurrence.optional(),
});
const updateEventParams = z.object({
    eventId: id,
    title: eventFields.title.optional(),
    start: eventFields.start.optional(),
    end: eventFields.end.optional(),
    allDay: eventFields.allDay.optional(),
    location: eventFields.location.optional(),
    description: eventFields.description.optional(),
    attendeeIds: eventFields.attendeeIds.optional(),
    recurrence: eventFields.recurrence.optional(),
});
const updateOccurrenceParams = z.object({
    eventId: id,
    occurrenceStartAt: isoDate,
    title: eventFields.title.optional(),
    start: eventFields.start.optional(),
    end: eventFields.end.optional(),
    allDay: eventFields.allDay.optional(),
    location: eventFields.location.optional(),
    description: eventFields.description.optional(),
});
const occurrenceParams = z.object({ eventId: id, occurrenceStartAt: isoDate });
const addAttendeesParams = z.object({ eventId: id, userIds: z.array(id).min(1).max(200) });
const removeAttendeeParams = z.object({ eventId: id, userId: id });
const respondEventParams = z.object({ eventId: id, response: z.enum(['accepted', 'declined', 'tentative']) });
const addReminderParams = z.object({ eventId: id, minutesBefore: z.number().int().min(0).max(40320) });
const deleteReminderParams = z.object({ eventId: id, reminderId: id });
const accessLevelParams = z.object({ userId: id, level: levelEnum });
const respondAccessParams = z.object({ grantId: id, accept: z.boolean() });
const colorParams = z.object({ grantId: id, color: z.string().regex(/^#[0-9a-fA-F]{6}$/) });
const grantParams = z.object({ grantId: id });
const addIcsParams = z.object({ url: z.string().url().max(2000), name: z.string().trim().min(1).max(200).optional() });
const updateIcsParams = z.object({ connectionId: id, url: z.string().url().max(2000) });
const connectionParams = z.object({ connectionId: id });

const RSVP_STATUS = { accepted: 'ACCEPTED', declined: 'DECLINED', tentative: 'TENTATIVE' } as const;

/** Un évènement dont la fin précède le début n'a pas de sens ; les routes ne le contrôlent pas, l'outil si. */
function endsBeforeStart(start: string | undefined, end: string | undefined): boolean {
    return start !== undefined && end !== undefined && new Date(end).getTime() < new Date(start).getTime();
}

/** Champs d'un outil (start/end/recurrence) vers l'entrée du service (startAt/endAt/recurrenceRule). */
function toServiceFields(a: {
    title?: string; start?: string; end?: string; allDay?: boolean; location?: string | null;
    description?: string | null; attendeeIds?: string[]; recurrence?: z.infer<typeof recurrence> | null;
}): UpdateEventInput {
    return {
        title: a.title,
        description: a.description,
        location: a.location,
        startAt: a.start,
        endAt: a.end,
        allDay: a.allDay,
        recurrenceRule: a.recurrence,
        attendeeIds: a.attendeeIds,
    };
}

async function listEventsTool(userId: string, orgId: string, a: z.infer<typeof listEventsParams>): Promise<ServiceResult<unknown>> {
    const from = new Date(a.from);
    const to = new Date(a.to);
    if (to.getTime() < from.getTime()) return fail(400, 'La fin de la période précède son début.');
    if ((to.getTime() - from.getTime()) / 86_400_000 > MAX_RANGE_DAYS) return fail(400, `La période ne peut pas dépasser ${MAX_RANGE_DAYS} jours.`);
    const targets = Array.from(new Set(a.calendars?.length ? a.calendars : [userId]));
    const all: OccurrenceInstance[] = [];
    for (const target of targets) {
        const result = await listEvents(userId, orgId, target, from, to);
        if (!result.ok) return result;
        all.push(...result.data);
    }
    all.sort((x, y) => new Date(x.startAt).getTime() - new Date(y.startAt).getTime());
    const { items, total, truncated } = bound(all, MAX_EVENT_OCCURRENCES);
    return ok({ occurrences: items, total, truncated });
}

export const agendaTools: ToolSpec[] = [
    {
        name: 'list_events',
        thirdPartyText: true,
        untrusted: 'event',
        domain: 'agenda',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['agenda', 'évènements', 'calendrier', 'planning', 'rendez-vous', 'réunion', 'calendar', 'events'],
        core: true,
        runtime: 'yes',
        description: "Lister les évènements d'une période (au plus 92 jours) de mon agenda et, avec calendars (identifiants d'utilisateurs, 20 au plus), de ceux qui ont partagé le leur avec moi. Résultat plafonné à 200 occurrences, triées par date.",
        parameters: listEventsParams,
        category: 'server',
        mutating: false,
        execute: run(listEventsParams, ({ orgId, userId }, a) => listEventsTool(userId, orgId, a)),
    },
    {
        name: 'get_event',
        thirdPartyText: true,
        untrusted: 'event',
        domain: 'agenda',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['évènement', 'détail', 'invités', 'lieu', 'event'],
        core: false,
        runtime: 'yes',
        description: "Lire un évènement de l'agenda (titre, description, lieu, horaires, invités, mes rappels) à partir de son identifiant.",
        parameters: eventIdParams,
        category: 'server',
        mutating: false,
        execute: run(eventIdParams, ({ orgId, userId }, a) => getEvent(userId, orgId, a.eventId)),
    },
    {
        name: 'list_my_reminders',
        thirdPartyText: true,
        untrusted: 'event',
        domain: 'agenda',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['rappels', 'rappel', 'alertes', 'reminders'],
        core: false,
        runtime: 'yes',
        description: 'Lister mes rappels à venir (au plus 100, avec le titre et le début de chaque évènement).',
        parameters: noParams,
        category: 'server',
        mutating: false,
        execute: run(noParams, async ({ orgId, userId }) => {
            const result = await listMyReminders(userId, orgId);
            if (!result.ok) return result;
            const { items, total, truncated } = bound(result.data as unknown[], MAX_REMINDERS);
            return ok({ reminders: items, total, truncated });
        }),
    },
    {
        name: 'create_event',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['agenda', 'créer', 'ajouter', 'évènement', 'réunion', 'rendez-vous', 'inviter', 'récurrence', 'event'],
        core: true,
        runtime: 'yes',
        description: "Créer un évènement dans mon agenda (début start et fin end au format ISO), avec des invités (attendeeIds, 200 au plus) et une récurrence (freq, interval, until ou count). Les invités sont prévenus.",
        parameters: createEventParams,
        category: 'server',
        mutating: true,
        execute: run(createEventParams, ({ orgId, userId }, a) => {
            if (endsBeforeStart(a.start, a.end)) return Promise.resolve(fail(400, "La fin de l'évènement précède son début."));
            const input: CreateEventInput = { ...toServiceFields(a), title: a.title, startAt: a.start, endAt: a.end };
            return createEvent(userId, orgId, input);
        }),
    },
    {
        name: 'update_event',
        thirdPartyText: true,
        untrusted: 'event',
        domain: 'agenda',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['évènement', 'modifier', 'déplacer', 'reporter', 'titre', 'lieu', 'horaire', 'série'],
        core: false,
        runtime: 'yes',
        description: "Modifier un évènement (toute la série s'il est récurrent) : titre, horaires, lieu, description, invités, récurrence.",
        parameters: updateEventParams,
        category: 'server',
        mutating: true,
        execute: run(updateEventParams, ({ orgId, userId }, a) => {
            if (endsBeforeStart(a.start, a.end)) return Promise.resolve(fail(400, "La fin de l'évènement précède son début."));
            return updateEvent(userId, orgId, a.eventId, toServiceFields(a));
        }),
    },
    {
        name: 'update_event_occurrence',
        thirdPartyText: true,
        untrusted: 'event',
        domain: 'agenda',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['occurrence', 'évènement', 'modifier', 'récurrent', 'une seule fois', 'déplacer'],
        core: false,
        runtime: 'yes',
        description: "Modifier une seule occurrence d'un évènement récurrent (occurrenceStartAt : début d'origine de l'occurrence).",
        parameters: updateOccurrenceParams,
        category: 'server',
        mutating: true,
        execute: run(updateOccurrenceParams, ({ orgId, userId }, a) => {
            if (endsBeforeStart(a.start, a.end)) return Promise.resolve(fail(400, "La fin de l'évènement précède son début."));
            const fields = toServiceFields(a);
            return updateOccurrence(userId, orgId, a.eventId, new Date(a.occurrenceStartAt), {
                title: fields.title, description: fields.description, location: fields.location,
                startAt: fields.startAt, endAt: fields.endAt, allDay: fields.allDay,
            });
        }),
    },
    {
        name: 'delete_event',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['évènement', 'supprimer', 'annuler', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: 'Supprimer un évènement (toute la série) ; les invités sont prévenus. Geste sensible, confirmé un par un.',
        parameters: eventIdParams,
        category: 'server',
        mutating: true,
        execute: run(eventIdParams, ({ orgId, userId }, a) => deleteEvent(userId, orgId, a.eventId)),
    },
    {
        name: 'delete_event_occurrence',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['occurrence', 'supprimer', 'annuler', 'récurrent', 'une seule fois'],
        core: false,
        runtime: 'yes',
        description: "Supprimer une seule occurrence d'un évènement récurrent (occurrenceStartAt : début d'origine de l'occurrence). Geste sensible.",
        parameters: occurrenceParams,
        category: 'server',
        mutating: true,
        execute: run(occurrenceParams, ({ orgId, userId }, a) => cancelOccurrence(userId, orgId, a.eventId, new Date(a.occurrenceStartAt))),
    },
    {
        name: 'add_event_attendees',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['inviter', 'invités', 'participants', 'évènement', 'ajouter'],
        core: false,
        runtime: 'yes',
        description: 'Inviter des membres de l\'organisation à un évènement (200 au plus) ; ils reçoivent une notification.',
        parameters: addAttendeesParams,
        category: 'server',
        mutating: true,
        execute: run(addAttendeesParams, ({ orgId, userId }, a) => addAttendees(userId, orgId, a.eventId, a.userIds)),
    },
    {
        name: 'remove_event_attendee',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['retirer', 'invité', 'participant', 'évènement', 'désinviter'],
        core: false,
        runtime: 'yes',
        description: 'Retirer un invité d\'un évènement. Geste sensible.',
        parameters: removeAttendeeParams,
        category: 'server',
        mutating: true,
        execute: run(removeAttendeeParams, ({ orgId, userId }, a) => removeAttendee(userId, orgId, a.eventId, a.userId)),
    },
    {
        name: 'respond_to_event',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['invitation', 'répondre', 'accepter', 'refuser', 'peut-être', 'rsvp'],
        core: false,
        runtime: 'yes',
        description: "Répondre à une invitation à un évènement : accepted, declined ou tentative. L'organisateur est prévenu.",
        parameters: respondEventParams,
        category: 'server',
        mutating: true,
        execute: run(respondEventParams, ({ orgId, userId }, a) => respondToInvite(userId, orgId, a.eventId, RSVP_STATUS[a.response])),
    },
    {
        name: 'add_event_reminder',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['rappel', 'alerte', 'prévenir', 'évènement', 'reminder'],
        core: false,
        runtime: 'yes',
        description: "Ajouter un rappel personnel avant un évènement (minutesBefore : de 0 à 40320, soit 28 jours). N'affecte que moi.",
        parameters: addReminderParams,
        category: 'server',
        mutating: true,
        execute: run(addReminderParams, ({ orgId, userId }, a) => addReminder(userId, orgId, a.eventId, a.minutesBefore)),
    },
    {
        name: 'delete_event_reminder',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['rappel', 'retirer', 'supprimer', 'évènement', 'reminder'],
        core: false,
        runtime: 'yes',
        description: "Retirer l'un de mes rappels personnels d'un évènement.",
        parameters: deleteReminderParams,
        category: 'server',
        mutating: true,
        execute: run(deleteReminderParams, ({ userId }, a) => removeReminder(userId, a.eventId, a.reminderId)),
    },
    {
        name: 'list_calendar_access',
        thirdPartyText: true,
        untrusted: 'calendar_access',
        domain: 'agenda',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['agenda', 'partage', 'accès', 'partagé', 'collègues', 'calendar access'],
        core: false,
        runtime: 'yes',
        description: "Voir qui partage son agenda avec moi et avec qui je partage le mien (au plus 100 de chaque côté, avec l'état de chaque partage).",
        parameters: noParams,
        category: 'server',
        mutating: false,
        execute: run(noParams, async ({ orgId, userId }) => {
            const result = await listMyGrants(userId, orgId);
            if (!result.ok) return result;
            const owner = bound(result.data.asOwner, MAX_GRANTS_PER_SIDE);
            const grantee = bound(result.data.asGrantee, MAX_GRANTS_PER_SIDE);
            return ok({
                asOwner: owner.items, totalAsOwner: owner.total,
                asGrantee: grantee.items, totalAsGrantee: grantee.total,
                truncated: owner.truncated || grantee.truncated,
            });
        }),
    },
    {
        name: 'request_calendar_access',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['agenda', 'demander', 'accès', 'partage', 'consulter'],
        core: false,
        runtime: 'yes',
        description: "Demander à un membre l'accès à son agenda (READ ou WRITE) ; il reçoit une notification. Geste sensible.",
        parameters: accessLevelParams,
        category: 'server',
        mutating: true,
        execute: run(accessLevelParams, ({ orgId, userId }, a) => requestAccess(userId, orgId, a.userId, a.level)),
    },
    {
        name: 'share_my_calendar',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['agenda', 'partager', 'accès', 'donner', 'inviter'],
        core: false,
        runtime: 'yes',
        description: 'Partager mon agenda avec un membre, en lecture (READ) ou en modification (WRITE). Geste de droits, sensible.',
        parameters: accessLevelParams,
        category: 'server',
        mutating: true,
        execute: run(accessLevelParams, ({ orgId, userId }, a) => inviteAccess(userId, orgId, a.userId, a.level)),
    },
    {
        name: 'respond_calendar_access',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['agenda', 'accepter', 'refuser', 'demande', 'partage', 'accès'],
        core: false,
        runtime: 'yes',
        description: "Accepter (accept: true) ou refuser (accept: false) une demande ou une invitation de partage d'agenda. Geste de droits, sensible.",
        parameters: respondAccessParams,
        category: 'server',
        mutating: true,
        execute: run(respondAccessParams, ({ orgId, userId }, a) => respondToGrant(userId, orgId, a.grantId, a.accept ? 'ACCEPT' : 'DECLINE')),
    },
    {
        name: 'set_calendar_color',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['agenda', 'couleur', 'partagé', 'affichage'],
        core: false,
        runtime: 'yes',
        description: "Changer la couleur (#RRGGBB) sous laquelle j'affiche l'agenda partagé d'un collègue. N'affecte que moi.",
        parameters: colorParams,
        category: 'server',
        mutating: true,
        execute: run(colorParams, ({ userId }, a) => setGrantColor(userId, a.grantId, a.color)),
    },
    {
        name: 'revoke_calendar_access',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['agenda', 'retirer', 'partage', 'révoquer', 'accès', 'arrêter'],
        core: false,
        runtime: 'yes',
        description: "Retirer un partage d'agenda (que je donne ou que je reçois). Geste sensible.",
        parameters: grantParams,
        category: 'server',
        mutating: true,
        execute: run(grantParams, ({ userId }, a) => revokeGrant(userId, a.grantId)),
    },
    {
        name: 'list_external_calendars',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['agenda externe', 'google', 'ics', 'abonnement', 'calendriers connectés'],
        core: false,
        runtime: 'yes',
        description: 'Lister mes agendas externes connectés (Google, lien ICS, fichier ICS) avec leur état de synchronisation.',
        parameters: noParams,
        category: 'server',
        mutating: false,
        execute: run(noParams, async ({ orgId, userId }) => {
            const result = await listConnections(userId, orgId);
            if (!result.ok) return result;
            const { items, total, truncated } = bound(result.data, MAX_CONNECTIONS);
            return ok({ connections: items, total, truncated });
        }),
    },
    {
        name: 'add_ics_calendar',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['agenda externe', 'ics', 'webcal', 'abonner', 'lien', 'calendrier'],
        core: false,
        runtime: 'yes',
        description: "Abonner mon agenda à une URL ICS publique (le serveur la télécharge, avec la garde anti-SSRF existante). Geste sensible.",
        parameters: addIcsParams,
        category: 'server',
        mutating: true,
        execute: run(addIcsParams, ({ orgId, userId }, a) => addIcsUrlConnection(userId, orgId, a.url, a.name ?? null, null)),
    },
    {
        name: 'update_ics_calendar_url',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['agenda externe', 'ics', 'changer', 'lien', 'url', 'calendrier'],
        core: false,
        runtime: 'yes',
        description: "Changer l'URL suivie par un de mes agendas ICS (le serveur la télécharge, avec la garde anti-SSRF existante). Geste sensible.",
        parameters: updateIcsParams,
        category: 'server',
        mutating: true,
        execute: run(updateIcsParams, ({ orgId, userId }, a) => updateIcsUrlConnection(userId, orgId, a.connectionId, a.url, undefined, undefined)),
    },
    {
        name: 'sync_external_calendar',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R2p',
        defaultPolicy: 'auto',
        keywords: ['agenda externe', 'synchroniser', 'resynchroniser', 'actualiser', 'google', 'ics'],
        core: false,
        runtime: 'yes',
        description: "Resynchroniser l'un de mes agendas externes (Google ou lien ICS).",
        parameters: connectionParams,
        category: 'server',
        mutating: true,
        execute: run(connectionParams, ({ orgId, userId }, a) => triggerManualSync(userId, orgId, a.connectionId)),
    },
    {
        name: 'remove_external_calendar',
        thirdPartyText: false,
        domain: 'agenda',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['agenda externe', 'déconnecter', 'supprimer', 'retirer', 'google', 'ics'],
        core: false,
        runtime: 'yes',
        description: 'Déconnecter un de mes agendas externes ; les évènements importés sont supprimés. Geste sensible.',
        parameters: connectionParams,
        category: 'server',
        mutating: true,
        execute: run(connectionParams, ({ orgId, userId }, a) => disconnectConnection(userId, orgId, a.connectionId)),
    },
];

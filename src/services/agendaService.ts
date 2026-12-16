import { prisma } from '@/lib/prisma.js';
import { Prisma } from '@prisma/client';
import getPermission from '@/utils/getPermission.js';
import { filterOrgMemberIds } from '@/utils/orgMembership.js';
import { requireThreadAccess } from '@/utils/access.js';
import { io } from '@/websocket/ws.js';
import { createAndSendNotification } from './notificationService.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';
import { pushEventChangeToConnections, pushDeletedEventToConnections } from './googleCalendar/syncService.js';
import {
    expandOccurrences,
    type RootEventLike,
    type ExceptionEventLike,
    type OccurrenceInstance,
    type RecurrenceRule
} from './agenda/recurrence.js';

/**
 * Champs repris par l'e-mail d'invitation (date, lieu) — voir
 * notificationService.emailContent(). Sans eux, l'e-mail se contente du titre
 * de l'événement et l'invité doit ouvrir l'app pour savoir quand ça a lieu.
 */
function eventEmailMetadata(event: { title: string; startAt: Date; endAt: Date; allDay: boolean; timezone: string | null; location: string | null }) {
    return {
        eventTitle: event.title,
        startAt: event.startAt.toISOString(),
        endAt: event.endAt.toISOString(),
        allDay: event.allDay,
        timezone: event.timezone || 'Europe/Paris',
        location: event.location || undefined,
    };
}

/** Verbe affiché dans la notification EVENT_RSVP — le statut brut (ACCEPTED/
 *  DECLINED/TENTATIVE) ne doit jamais atteindre l'utilisateur tel quel. */
const RSVP_VERB: Record<'ACCEPTED' | 'DECLINED' | 'TENTATIVE', string> = {
    ACCEPTED: "A accepté l'invitation à",
    DECLINED: "A décliné l'invitation à",
    TENTATIVE: 'A répondu « Peut-être » à',
};

// Accès "propriétaire de l'agenda" — self, org owner, ou un accès explicite
// accordé via CalendarAccessGrant (voir calendarAccessService.ts). Une ligne
// de grant ne compte que si elle est ACCEPTED : PENDING/DECLINED/REVOKED
// n'accordent rien.
async function findAcceptedGrant(orgId: string, ownerUserId: string, granteeUserId: string) {
    return prisma.calendarAccessGrant.findUnique({
        where: { organizationId_ownerId_granteeId: { organizationId: orgId, ownerId: ownerUserId, granteeId: granteeUserId } }
    }).then(g => g?.status === 'ACCEPTED' ? g : null);
}

async function assertCanView(userId: string, orgId: string, ownerUserId: string): Promise<ServiceResult<never> | null> {
    if (userId === ownerUserId) return null;

    // Un grant ne vaut que tant que le demandeur est membre de l'org : il
    // survivait à l'expulsion (audit QA2).
    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    if (perm.isOwner) return null;

    const grant = await findAcceptedGrant(orgId, ownerUserId, userId);
    if (grant) return null; // READ ou WRITE suffisent pour consulter

    return fail(403, "Vous n'avez pas la permission de consulter cet agenda.");
}

async function assertCanWrite(userId: string, orgId: string, ownerUserId: string): Promise<ServiceResult<never> | null> {
    if (userId === ownerUserId) return null;

    const perm = await getPermission(userId, { orgId });
    if (!perm) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    if (perm.isOwner) return null;

    const grant = await findAcceptedGrant(orgId, ownerUserId, userId);
    if (grant?.level === 'WRITE') return null;

    return fail(403, "Vous n'avez pas la permission de modifier cet agenda.");
}

async function assertCanViewEvent(userId: string, orgId: string, event: { creatorId: string; attendees: { userId: string }[] }): Promise<ServiceResult<never> | null> {
    if (event.creatorId === userId) return null;
    if (event.attendees.some(a => a.userId === userId)) return null;
    return assertCanView(userId, orgId, event.creatorId);
}

/**
 * Module Agenda activé pour l'org : mêmes contrôles et mêmes messages que le middleware `checkAgendaEnabled`
 * des routes, pour que les outils de l'agent échouent comme elles quand le module est coupé.
 */
export async function checkAgendaModule(orgId: string): Promise<ServiceResult<null>> {
    const org = await prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) return fail(404, 'Organisation non trouvée.');
    const features = (org.features as string[]) || [];
    if (!features.includes('agenda')) return fail(403, "Le module Agenda a été désactivé par l'administrateur pour cette organisation.");
    const activeModules = (org.activeModules as Record<string, unknown> | null) || {};
    if (!activeModules.agenda) return fail(403, "Le module Agenda n'est pas activé pour cette organisation.");
    return ok(null);
}

// ─── Salon de l'événement ───────────────────────────────────────────────────

/**
 * Salon où se tient un événement, tel que le voit UN lecteur. Un invité qui
 * n'a pas accès au salon (salon privé, espace dont il n'est pas membre) sait
 * seulement que l'événement a lieu dans un salon : ni son nom ni son espace.
 */
export type EventThreadRef =
    | { id: string; accessible: true; name: string; type: 'text' | 'vocal'; spaceId: string | null }
    | { id: string; accessible: false };

/** Résout les salons d'une liste d'événements pour `userId` (une lecture par salon distinct). */
async function resolveThreadRefs(userId: string, threadIds: (string | null | undefined)[]): Promise<Map<string, EventThreadRef>> {
    const ids = [...new Set(threadIds.filter((id): id is string => !!id))];
    const refs = new Map<string, EventThreadRef>();
    if (ids.length === 0) return refs;

    const threads = await prisma.thread.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, type: true, workspaceId: true }
    });
    await Promise.all(threads.map(async t => {
        const access = await requireThreadAccess(userId, t.id);
        refs.set(t.id, access.ok
            ? { id: t.id, accessible: true, name: t.name, type: t.type === 'vocal' ? 'vocal' : 'text', spaceId: t.workspaceId }
            : { id: t.id, accessible: false });
    }));
    return refs;
}

async function threadRefFor(userId: string, threadId: string | null): Promise<EventThreadRef | null> {
    if (!threadId) return null;
    return (await resolveThreadRefs(userId, [threadId])).get(threadId) ?? null;
}

/**
 * Lier un événement à un salon : le salon doit appartenir à l'org et celui
 * qui fait le lien doit y avoir accès — sinon on pourrait sonder l'existence
 * d'un salon privé par son id. Même message dans les deux cas.
 */
async function assertCanLinkThread(userId: string, orgId: string, threadId: string): Promise<ServiceResult<never> | null> {
    const thread = await prisma.thread.findFirst({
        where: { id: threadId, OR: [{ organizationId: orgId }, { workspace: { orgId } }] },
        select: { id: true }
    });
    const access = thread ? await requireThreadAccess(userId, threadId) : null;
    if (!access?.ok) return fail(403, "Ce salon est introuvable ou vous n'y avez pas accès.");
    return null;
}

// ─── Lecture des occurrences ────────────────────────────────────────────────

/** Occurrence telle que renvoyée au client : le salon est un attribut de la série, résolu pour le lecteur. */
export type EventOccurrence = OccurrenceInstance & { thread: EventThreadRef | null };

export async function listEvents(userId: string, orgId: string, targetUserId: string, from: Date, to: Date): Promise<ServiceResult<EventOccurrence[]>> {
    if (targetUserId !== userId) {
        const denied = await assertCanView(userId, orgId, targetUserId);
        if (denied) return denied;
    } else {
        const membership = await getPermission(userId, { orgId });
        if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");
    }

    const roots = await prisma.calendarEvent.findMany({
        where: {
            organizationId: orgId,
            recurrenceParentId: null,
            OR: [
                { creatorId: targetUserId },
                { attendees: { some: { userId: targetUserId } } }
            ]
        },
        include: {
            attendees: { select: { userId: true, status: true } },
            // select connectionId seul : un NATIF mirroré vers Google porte
            // aussi une ligne ici (voir pushEventChangeToConnections), d'où le
            // garde `source !== 'NATIVE'` plus bas avant de l'exposer.
            externalMappings: { select: { connectionId: true, connection: { select: { color: true } } } }
        }
    });

    if (roots.length === 0) return ok([]);

    const rootIds = roots.map(r => r.id);
    const allExceptions = await prisma.calendarEvent.findMany({
        where: { recurrenceParentId: { in: rootIds } },
        include: { externalMappings: { select: { connectionId: true, connection: { select: { color: true } } } } }
    });

    const exceptionsByParent = new Map<string, typeof allExceptions>();
    for (const exc of allExceptions) {
        const list = exceptionsByParent.get(exc.recurrenceParentId as string) || [];
        list.push(exc);
        exceptionsByParent.set(exc.recurrenceParentId as string, list);
    }

    // Un event importé d'un calendrier externe prend la couleur choisie pour
    // ce calendrier (ExternalCalendarConnection.color) — résolue à la lecture,
    // pas recopiée à l'import, pour qu'un changement de couleur du calendrier
    // s'applique aussitôt à tous ses events. Repli sur la couleur propre de
    // l'event si le calendrier n'en a pas.
    const colorOf = (ev: { source: string; color: string | null; externalMappings: { connection: { color: string | null } }[] }) =>
        ev.source !== 'NATIVE' ? (ev.externalMappings[0]?.connection.color ?? ev.color) : ev.color;

    // Résolu pour le DEMANDEUR (userId), pas pour l'agenda consulté : un
    // collègue qui regarde mon agenda ne voit le nom d'un salon que s'il en
    // est lui-même membre.
    const threadRefs = await resolveThreadRefs(userId, roots.map(r => r.threadId));

    const results: EventOccurrence[] = [];
    for (const root of roots) {
        const rootAttendees = root.attendees.map(a => ({ userId: a.userId, status: a.status }));
        const rootLike: RootEventLike = {
            id: root.id,
            title: root.title,
            description: root.description,
            location: root.location,
            startAt: root.startAt,
            endAt: root.endAt,
            allDay: root.allDay,
            color: colorOf(root),
            creatorId: root.creatorId,
            recurrenceRule: root.recurrenceRule as RecurrenceRule | null,
            attendees: rootAttendees,
            externalConnectionId: root.source !== 'NATIVE' ? (root.externalMappings[0]?.connectionId ?? null) : null
        };

        // Les occurrences-exceptions n'ont pas leurs propres invités (v1) :
        // les invités sont toujours gérés au niveau de l'événement racine.
        const exceptions: ExceptionEventLike[] = (exceptionsByParent.get(root.id) || []).map(exc => ({
            title: exc.title,
            description: exc.description,
            location: exc.location,
            startAt: exc.startAt,
            endAt: exc.endAt,
            allDay: exc.allDay,
            color: colorOf(exc),
            creatorId: exc.creatorId,
            originalStartAt: exc.originalStartAt as Date,
            isCancelled: exc.isCancelled,
            attendees: rootAttendees,
            externalConnectionId: exc.source !== 'NATIVE' ? (exc.externalMappings[0]?.connectionId ?? null) : null
        }));

        const thread = root.threadId ? (threadRefs.get(root.threadId) ?? null) : null;
        results.push(...expandOccurrences(rootLike, exceptions, from, to).map(o => ({ ...o, thread })));
    }

    results.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
    return ok(results);
}

// ─── CRUD événement (racine / série) ────────────────────────────────────────

export interface CreateEventInput {
    title: string;
    description?: string | null;
    location?: string | null;
    threadId?: string | null;
    startAt: string;
    endAt: string;
    allDay?: boolean;
    timezone?: string;
    color?: string | null;
    recurrenceRule?: RecurrenceRule | null;
    attendeeIds?: string[];
}

export async function createEvent(userId: string, orgId: string, input: CreateEventInput, onBehalfOfUserId?: string): Promise<ServiceResult<any>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const ownerId = onBehalfOfUserId && onBehalfOfUserId !== userId ? onBehalfOfUserId : userId;
    if (ownerId !== userId) {
        const denied = await assertCanWrite(userId, orgId, ownerId);
        if (denied) return denied;
    }

    if (input.threadId) {
        const denied = await assertCanLinkThread(userId, orgId, input.threadId);
        if (denied) return denied;
    }

    const requestedAttendeeIds = Array.from(new Set((input.attendeeIds || []).filter(id => id !== ownerId)));
    const uniqueAttendeeIds = await filterOrgMemberIds(orgId, requestedAttendeeIds);

    const event = await prisma.calendarEvent.create({
        data: {
            title: input.title,
            description: input.description ?? null,
            location: input.location ?? null,
            threadId: input.threadId ?? null,
            startAt: new Date(input.startAt),
            endAt: new Date(input.endAt),
            allDay: input.allDay ?? false,
            timezone: input.timezone ?? 'Europe/Paris',
            color: input.color ?? null,
            recurrenceRule: input.recurrenceRule ?? undefined,
            creatorId: ownerId,
            createdByDelegateId: ownerId !== userId ? userId : null,
            organizationId: orgId,
            attendees: uniqueAttendeeIds.length > 0
                ? { create: uniqueAttendeeIds.map(id => ({ userId: id, status: 'PENDING' })) }
                : undefined
        }
    });

    for (const attendeeId of uniqueAttendeeIds) {
        const notification = await createAndSendNotification({
            userId: attendeeId,
            senderId: userId,
            type: 'EVENT_INVITE',
            title: 'Invitation à un événement',
            body: `Vous avez été invité(e) à "${event.title}"`,
            data: { type: 'EVENT_INVITE', eventId: event.id, route: `/${orgId}/agenda?eventId=${event.id}` },
            metadata: eventEmailMetadata(event)
        });
        // createAndSendNotification ne pousse que l'e-mail/le push mobile : sans cet
        // emit, le centre de notifications (useNotification.ts, écoute 'notification:push')
        // ne se met à jour qu'au prochain rechargement, pas en direct (audit agenda).
        io.to(`user:${attendeeId}`).emit('notification:push', notification);
    }

    for (const uid of new Set([ownerId, userId, ...uniqueAttendeeIds])) {
        io.to(`user:${uid}`).emit('agenda:event-created', { event });
    }

    schedulePushToExternalCalendars(event.id);

    return ok({ ...event, thread: await threadRefFor(userId, event.threadId) });
}

// Jamais awaité par les appelants : un calendrier Google connecté lent ou en
// erreur ne doit jamais retarder ni faire échouer une action sur l'agenda
// Synco natif (voir googleCalendar/syncService.ts).
function schedulePushToExternalCalendars(eventId: string): void {
    pushEventChangeToConnections(eventId).catch(err => {
        console.error('[agendaService] échec de la répercussion vers un calendrier externe pour', eventId, err instanceof Error ? err.message : err);
    });
}

export async function getEvent(userId: string, orgId: string, eventId: string): Promise<ServiceResult<any>> {
    const event = await prisma.calendarEvent.findFirst({
        where: { id: eventId, organizationId: orgId, recurrenceParentId: null },
        include: { attendees: true }
    });
    if (!event) return fail(404, 'Événement introuvable.');

    const denied = await assertCanViewEvent(userId, orgId, event);
    if (denied) return denied;

    const reminders = await prisma.eventReminder.findMany({ where: { eventId, userId } });

    return ok({ ...event, reminders, thread: await threadRefFor(userId, event.threadId) });
}

export interface UpdateEventInput {
    title?: string;
    description?: string | null;
    location?: string | null;
    threadId?: string | null;
    startAt?: string;
    endAt?: string;
    allDay?: boolean;
    timezone?: string;
    color?: string | null;
    recurrenceRule?: RecurrenceRule | null;
    attendeeIds?: string[];
}

export async function updateEvent(userId: string, orgId: string, eventId: string, input: UpdateEventInput): Promise<ServiceResult<any>> {
    const event = await prisma.calendarEvent.findFirst({
        where: { id: eventId, organizationId: orgId, recurrenceParentId: null },
        include: { attendees: true }
    });
    if (!event) return fail(404, 'Événement introuvable.');

    const denied = await assertCanWrite(userId, orgId, event.creatorId);
    if (denied) return denied;

    const { attendeeIds, ...data } = input;

    // Ne revalider que si le salon change : le panneau renvoie le salon à
    // chaque sauvegarde, et un éditeur qui n'a pas accès au salon choisi par
    // un autre doit pouvoir modifier le reste de l'événement.
    if (data.threadId && data.threadId !== event.threadId) {
        const deniedThread = await assertCanLinkThread(userId, orgId, data.threadId);
        if (deniedThread) return deniedThread;
    }

    const updated = await prisma.calendarEvent.update({
        where: { id: eventId },
        data: {
            ...(data.title !== undefined && { title: data.title }),
            ...(data.description !== undefined && { description: data.description }),
            ...(data.location !== undefined && { location: data.location }),
            ...(data.threadId !== undefined && { threadId: data.threadId }),
            ...(data.startAt !== undefined && { startAt: new Date(data.startAt) }),
            ...(data.endAt !== undefined && { endAt: new Date(data.endAt) }),
            ...(data.allDay !== undefined && { allDay: data.allDay }),
            ...(data.timezone !== undefined && { timezone: data.timezone }),
            ...(data.color !== undefined && { color: data.color }),
            // Un champ Json de Prisma exige `Prisma.JsonNull` (et non le littéral
            // JS `null`) pour représenter explicitement une valeur JSON nulle en base.
            ...(data.recurrenceRule !== undefined && { recurrenceRule: data.recurrenceRule === null ? Prisma.JsonNull : data.recurrenceRule })
        }
    });

    // Diff des invités plutôt qu'un remplacement complet, pour ne pas perdre
    // le statut RSVP des invités déjà présents et non touchés par la mise à jour.
    let validAttendeeIds: string[] | undefined;
    if (attendeeIds !== undefined) {
        validAttendeeIds = await filterOrgMemberIds(orgId, attendeeIds.filter(id => id !== event.creatorId));
        const desired = new Set(validAttendeeIds);
        const current = new Set(event.attendees.map(a => a.userId));
        const toAdd = [...desired].filter(id => !current.has(id));
        const toRemove = [...current].filter(id => !desired.has(id));

        if (toRemove.length > 0) {
            await prisma.eventAttendee.deleteMany({ where: { eventId, userId: { in: toRemove } } });
        }
        if (toAdd.length > 0) {
            await prisma.eventAttendee.createMany({ data: toAdd.map(id => ({ eventId, userId: id, status: 'PENDING' })) });
            for (const id of toAdd) {
                const notification = await createAndSendNotification({
                    userId: id,
                    senderId: userId,
                    type: 'EVENT_INVITE',
                    title: 'Invitation à un événement',
                    body: `Vous avez été invité(e) à "${updated.title}"`,
                    data: { type: 'EVENT_INVITE', eventId, route: `/${orgId}/agenda?eventId=${eventId}` },
                    metadata: eventEmailMetadata(updated)
                });
                io.to(`user:${id}`).emit('notification:push', notification);
            }
        }
    }

    const involvedUserIds = new Set([event.creatorId, ...event.attendees.map(a => a.userId), ...(validAttendeeIds || [])]);
    for (const uid of involvedUserIds) {
        io.to(`user:${uid}`).emit('agenda:event-updated', { event: updated });
    }

    schedulePushToExternalCalendars(updated.id);

    return ok({ ...updated, thread: await threadRefFor(userId, updated.threadId) });
}

export async function deleteEvent(userId: string, orgId: string, eventId: string): Promise<ServiceResult<{ eventId: string }>> {
    const event = await prisma.calendarEvent.findFirst({
        where: { id: eventId, organizationId: orgId, recurrenceParentId: null },
        include: { attendees: true }
    });
    if (!event) return fail(404, 'Événement introuvable.');

    const denied = await assertCanWrite(userId, orgId, event.creatorId);
    if (denied) return denied;

    const involvedUserIds = new Set([event.creatorId, ...event.attendees.map(a => a.userId)]);

    // Capturé AVANT la suppression : le delete efface en cascade les lignes
    // ExternalEventMapping de cet event, elles ne seraient plus retrouvables
    // ensuite pour répercuter la suppression vers Google (voir syncService).
    const externalMappings = await prisma.externalEventMapping.findMany({
        where: { calendarEventId: eventId },
        select: { connectionId: true, externalEventId: true }
    });

    // Suppression en cascade (DB) des exceptions, invités et rappels associés.
    await prisma.calendarEvent.delete({ where: { id: eventId } });

    for (const uid of involvedUserIds) {
        io.to(`user:${uid}`).emit('agenda:event-deleted', { eventId });
    }

    if (externalMappings.length > 0) {
        pushDeletedEventToConnections(externalMappings).catch(err => {
            console.error('[agendaService] échec de la répercussion de suppression vers un calendrier externe pour', eventId, err instanceof Error ? err.message : err);
        });
    }

    return ok({ eventId });
}

// ─── Occurrence isolée (exception) ──────────────────────────────────────────

export interface UpdateOccurrenceInput {
    title?: string;
    description?: string | null;
    location?: string | null;
    startAt?: string;
    endAt?: string;
    allDay?: boolean;
    color?: string | null;
}

export async function updateOccurrence(userId: string, orgId: string, eventId: string, occurrenceStartAt: Date, input: UpdateOccurrenceInput): Promise<ServiceResult<any>> {
    const root = await prisma.calendarEvent.findFirst({ where: { id: eventId, organizationId: orgId, recurrenceParentId: null } });
    if (!root) return fail(404, 'Événement introuvable.');

    // Le droit d'écriture avant tout détail sur l'évènement : sinon le 400 « pas récurrent » trahit à un
    // non-autorisé l'existence et la nature d'un évènement qu'il ne peut pas voir.
    const denied = await assertCanWrite(userId, orgId, root.creatorId);
    if (denied) return denied;
    if (!root.recurrenceRule) return fail(400, "Cet événement n'est pas récurrent.");

    const existingException = await prisma.calendarEvent.findFirst({
        where: { recurrenceParentId: eventId, originalStartAt: occurrenceStartAt }
    });

    const baseData = {
        title: input.title ?? existingException?.title ?? root.title,
        description: input.description !== undefined ? input.description : (existingException?.description ?? root.description),
        location: input.location !== undefined ? input.location : (existingException?.location ?? root.location),
        startAt: input.startAt ? new Date(input.startAt) : (existingException?.startAt ?? occurrenceStartAt),
        endAt: input.endAt ? new Date(input.endAt) : (existingException?.endAt ?? new Date(occurrenceStartAt.getTime() + (root.endAt.getTime() - root.startAt.getTime()))),
        allDay: input.allDay !== undefined ? input.allDay : (existingException?.allDay ?? root.allDay),
        color: input.color !== undefined ? input.color : (existingException?.color ?? root.color)
    };

    const exception = existingException
        ? await prisma.calendarEvent.update({ where: { id: existingException.id }, data: baseData })
        : await prisma.calendarEvent.create({
            data: {
                ...baseData,
                timezone: root.timezone,
                creatorId: root.creatorId,
                organizationId: orgId,
                recurrenceParentId: eventId,
                originalStartAt: occurrenceStartAt,
                isCancelled: false
            }
        });

    const attendees = await prisma.eventAttendee.findMany({ where: { eventId }, select: { userId: true } });
    for (const uid of new Set([root.creatorId, ...attendees.map(a => a.userId)])) {
        io.to(`user:${uid}`).emit('agenda:occurrence-updated', { eventId, occurrence: exception });
    }

    schedulePushToExternalCalendars(exception.id);

    return ok(exception);
}

export async function cancelOccurrence(userId: string, orgId: string, eventId: string, occurrenceStartAt: Date): Promise<ServiceResult<{ eventId: string; occurrenceStartAt: string }>> {
    const root = await prisma.calendarEvent.findFirst({ where: { id: eventId, organizationId: orgId, recurrenceParentId: null } });
    if (!root) return fail(404, 'Événement introuvable.');

    // Le droit d'écriture avant tout détail sur l'évènement : sinon le 400 « pas récurrent » trahit à un
    // non-autorisé l'existence et la nature d'un évènement qu'il ne peut pas voir.
    const denied = await assertCanWrite(userId, orgId, root.creatorId);
    if (denied) return denied;
    if (!root.recurrenceRule) return fail(400, "Cet événement n'est pas récurrent.");

    const existingException = await prisma.calendarEvent.findFirst({
        where: { recurrenceParentId: eventId, originalStartAt: occurrenceStartAt }
    });

    let cancelledOccurrenceId: string;
    if (existingException) {
        const updated = await prisma.calendarEvent.update({ where: { id: existingException.id }, data: { isCancelled: true } });
        cancelledOccurrenceId = updated.id;
    } else {
        const created = await prisma.calendarEvent.create({
            data: {
                title: root.title,
                description: root.description,
                location: root.location,
                startAt: occurrenceStartAt,
                endAt: new Date(occurrenceStartAt.getTime() + (root.endAt.getTime() - root.startAt.getTime())),
                allDay: root.allDay,
                timezone: root.timezone,
                creatorId: root.creatorId,
                organizationId: orgId,
                recurrenceParentId: eventId,
                originalStartAt: occurrenceStartAt,
                isCancelled: true
            }
        });
        cancelledOccurrenceId = created.id;
    }

    const attendees = await prisma.eventAttendee.findMany({ where: { eventId }, select: { userId: true } });
    const occurrenceStartAtIso = occurrenceStartAt.toISOString();
    for (const uid of new Set([root.creatorId, ...attendees.map(a => a.userId)])) {
        io.to(`user:${uid}`).emit('agenda:occurrence-cancelled', { eventId, occurrenceStartAt: occurrenceStartAtIso });
    }

    schedulePushToExternalCalendars(cancelledOccurrenceId);

    return ok({ eventId, occurrenceStartAt: occurrenceStartAtIso });
}

// ─── Invités / RSVP ──────────────────────────────────────────────────────────

export async function addAttendees(userId: string, orgId: string, eventId: string, userIds: string[]): Promise<ServiceResult<any>> {
    const event = await prisma.calendarEvent.findFirst({ where: { id: eventId, organizationId: orgId, recurrenceParentId: null } });
    if (!event) return fail(404, 'Événement introuvable.');

    const denied = await assertCanWrite(userId, orgId, event.creatorId);
    if (denied) return denied;

    const existing = await prisma.eventAttendee.findMany({ where: { eventId }, select: { userId: true } });
    const existingIds = new Set(existing.map(e => e.userId));
    const requestedIds = Array.from(new Set(userIds.filter(id => id !== event.creatorId && !existingIds.has(id))));
    const toAdd = await filterOrgMemberIds(orgId, requestedIds);

    if (toAdd.length === 0) return ok([]);

    await prisma.eventAttendee.createMany({ data: toAdd.map(id => ({ eventId, userId: id, status: 'PENDING' })) });
    const attendees = await prisma.eventAttendee.findMany({ where: { eventId, userId: { in: toAdd } } });

    for (const id of toAdd) {
        const notification = await createAndSendNotification({
            userId: id,
            senderId: userId,
            type: 'EVENT_INVITE',
            title: 'Invitation à un événement',
            body: `Vous avez été invité(e) à "${event.title}"`,
            data: { type: 'EVENT_INVITE', eventId, route: `/${orgId}/agenda?eventId=${eventId}` },
            metadata: eventEmailMetadata(event)
        });
        io.to(`user:${id}`).emit('notification:push', notification);
        io.to(`user:${id}`).emit('agenda:event-updated', { event });
    }
    io.to(`user:${event.creatorId}`).emit('agenda:event-updated', { event });

    return ok(attendees);
}

export async function removeAttendee(userId: string, orgId: string, eventId: string, targetUserId: string): Promise<ServiceResult<{ eventId: string; userId: string }>> {
    const event = await prisma.calendarEvent.findFirst({ where: { id: eventId, organizationId: orgId, recurrenceParentId: null } });
    if (!event) return fail(404, 'Événement introuvable.');

    // Créateur, lead (cascade), ou l'invité lui-même peuvent se retirer/être retiré.
    if (userId !== targetUserId) {
        const denied = await assertCanWrite(userId, orgId, event.creatorId);
        if (denied) return denied;
    }

    const existing = await prisma.eventAttendee.findUnique({ where: { eventId_userId: { eventId, userId: targetUserId } } });
    if (!existing) return fail(404, "Cet utilisateur n'est pas invité à cet événement.");

    await prisma.eventAttendee.delete({ where: { eventId_userId: { eventId, userId: targetUserId } } });

    io.to(`user:${targetUserId}`).emit('agenda:event-updated', { event });
    io.to(`user:${event.creatorId}`).emit('agenda:event-updated', { event });

    return ok({ eventId, userId: targetUserId });
}

export async function respondToInvite(userId: string, orgId: string, eventId: string, status: 'ACCEPTED' | 'DECLINED' | 'TENTATIVE'): Promise<ServiceResult<any>> {
    const event = await prisma.calendarEvent.findFirst({ where: { id: eventId, organizationId: orgId, recurrenceParentId: null } });
    if (!event) return fail(404, 'Événement introuvable.');

    // RSVP toujours self-service : jamais de cascade ici, même pour un lead.
    const existing = await prisma.eventAttendee.findUnique({ where: { eventId_userId: { eventId, userId } } });
    if (!existing) return fail(403, "Vous n'êtes pas invité(e) à cet événement.");

    const attendee = await prisma.eventAttendee.update({
        where: { eventId_userId: { eventId, userId } },
        data: { status, respondedAt: new Date() }
    });

    io.to(`user:${event.creatorId}`).emit('agenda:rsvp-updated', { eventId, attendee });
    io.to(`user:${userId}`).emit('agenda:rsvp-updated', { eventId, attendee });

    if (event.creatorId !== userId) {
        const notification = await createAndSendNotification({
            userId: event.creatorId,
            senderId: userId,
            type: 'EVENT_RSVP',
            title: 'Réponse à une invitation',
            body: `${RSVP_VERB[status]} "${event.title}"`,
            data: { type: 'EVENT_RSVP', eventId, route: `/${orgId}/agenda?eventId=${eventId}` }
        });
        io.to(`user:${event.creatorId}`).emit('notification:push', notification);
    }

    return ok(attendee);
}

// ─── Rappels (self-service) ─────────────────────────────────────────────────

export async function addReminder(userId: string, orgId: string, eventId: string, minutesBefore: number): Promise<ServiceResult<any>> {
    const event = await prisma.calendarEvent.findFirst({ where: { id: eventId, organizationId: orgId, recurrenceParentId: null } });
    if (!event) return fail(404, 'Événement introuvable.');

    // Un rappel n'a de sens que si l'appelant a déjà accès à cet événement
    // (créateur, invité, ou accès via cascade lead) — jamais "pour" quelqu'un
    // d'autre, même un lead configure un rappel pour lui-même.
    const isCreator = event.creatorId === userId;
    const isAttendee = !!(await prisma.eventAttendee.findUnique({ where: { eventId_userId: { eventId, userId } } }));
    if (!isCreator && !isAttendee) {
        const denied = await assertCanWrite(userId, orgId, event.creatorId);
        if (denied) return denied;
    }

    // Événement ponctuel : instant exact calculé une fois. Série récurrente :
    // null, recalculé à la volée par le poller (`agendaReminders.ts`).
    const remindAt = event.recurrenceRule ? null : new Date(event.startAt.getTime() - minutesBefore * 60 * 1000);

    const reminder = await prisma.eventReminder.create({
        data: { eventId, userId, minutesBefore, remindAt }
    });

    return ok(reminder);
}

export async function removeReminder(userId: string, orgId: string, eventId: string, reminderId: string): Promise<ServiceResult<{ reminderId: string }>> {
    // Filtré sur l'org de la requête (ou de la conversation de l'agent) : un rappel d'une autre org reste introuvable.
    const reminder = await prisma.eventReminder.findFirst({ where: { id: reminderId, eventId, userId, event: { organizationId: orgId } } });
    if (!reminder) return fail(404, 'Rappel introuvable.');

    await prisma.eventReminder.delete({ where: { id: reminderId } });
    return ok({ reminderId });
}

/** `limit` : plafond posé en base (l'outil de l'agent) ; sans lui, la route garde son comportement (tout, du plus récent créé). */
export async function listMyReminders(userId: string, orgId: string, limit?: number): Promise<ServiceResult<any>> {
    const reminders = await prisma.eventReminder.findMany({
        where: { userId, sent: false, event: { organizationId: orgId } },
        include: { event: { select: { id: true, title: true, startAt: true } } },
        orderBy: limit === undefined ? { createdAt: 'desc' } : [{ event: { startAt: 'asc' } }, { id: 'asc' }],
        ...(limit === undefined ? {} : { take: limit })
    });
    return ok(reminders);
}

import type { calendar_v3 } from '@googleapis/calendar';
import type { ExternalCalendarConnection, CalendarEvent } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { getGoogleClientForConnection, markConnectionError } from './connectionClient.js';
import { toGoogleEventBody, fromGoogleEvent } from './eventMapper.js';
import { mapGoogleRecurrenceToSynco } from '../agenda/googleRRuleMapper.js';
import type { RecurrenceRule } from '../agenda/recurrence.js';

// Le champ `recurrenceRule` de CalendarEvent est un `Json?` côté Prisma — les
// helpers de mapping attendent le type `RecurrenceRule | null` déjà validé
// par les routes en écriture ; ce cast reflète cette garantie applicative,
// jamais vérifiée par le compilateur au niveau du client Prisma.
function typedRecurrenceRule(value: unknown): RecurrenceRule | null {
    return (value as RecurrenceRule | null) ?? null;
}

const PULL_PAGE_SIZE = 250;

function is410Gone(err: unknown): boolean {
    return (err as { code?: number; response?: { status?: number } })?.code === 410
        || (err as { response?: { status?: number } })?.response?.status === 410;
}

async function fetchAllPages(
    calendar: calendar_v3.Calendar,
    calendarId: string,
    syncToken: string | null
): Promise<{ events: calendar_v3.Schema$Event[]; nextSyncToken: string | null; resetRequired: boolean }> {
    const events: calendar_v3.Schema$Event[] = [];
    let pageToken: string | undefined;
    let nextSyncToken: string | null = null;

    do {
        let page;
        try {
            page = await calendar.events.list({
                calendarId,
                maxResults: PULL_PAGE_SIZE,
                showDeleted: true,
                // singleEvents=false : les séries récurrentes reviennent comme un
                // événement maître (+ champ `recurrence`), et toute occurrence
                // individuellement modifiée/annulée revient EN PLUS comme une
                // ressource séparée avec `recurringEventId` — correspondance
                // directe avec le modèle racine/exception de Synco (voir
                // upsertGoogleEvent ci-dessous). singleEvents=true perdrait cette
                // distinction en aplatissant tout en occurrences indépendantes.
                singleEvents: false,
                pageToken,
                ...(syncToken && !pageToken ? { syncToken } : {})
            });
        } catch (err) {
            if (is410Gone(err)) return { events: [], nextSyncToken: null, resetRequired: true };
            throw err;
        }

        events.push(...(page.data.items || []));
        pageToken = page.data.nextPageToken || undefined;
        if (page.data.nextSyncToken) nextSyncToken = page.data.nextSyncToken;
    } while (pageToken);

    return { events, nextSyncToken, resetRequired: false };
}

async function upsertGoogleEvent(connection: ExternalCalendarConnection, event: calendar_v3.Schema$Event): Promise<void> {
    if (!event.id) return;

    const existingMapping = await prisma.externalEventMapping.findUnique({
        where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: event.id } }
    });

    if (event.status === 'cancelled') {
        if (existingMapping) {
            await prisma.calendarEvent.delete({ where: { id: existingMapping.calendarEventId } }).catch(() => {});
        }
        return;
    }

    // Conflit : l'événement a aussi été modifié côté Synco depuis le dernier
    // pull → on garde la modification la plus récente plutôt que d'écraser
    // silencieusement (voir décision produit : sync bidirectionnelle réelle).
    if (existingMapping) {
        const localEvent = await prisma.calendarEvent.findUnique({ where: { id: existingMapping.calendarEventId } });
        const googleUpdated = event.updated ? new Date(event.updated) : null;
        if (localEvent && googleUpdated && localEvent.updatedAt > googleUpdated) {
            // La version locale est plus récente que celle qu'on vient de lire —
            // elle sera repoussée vers Google par le mécanisme de push, on
            // n'écrase pas avec la version qu'on est en train de dépasser.
            return;
        }
    }

    const mapped = fromGoogleEvent(event);
    if (!mapped) return;

    if (event.recurringEventId) {
        // Occurrence individuellement modifiée d'une série existante.
        const parentMapping = await prisma.externalEventMapping.findUnique({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: event.recurringEventId } }
        });
        if (!parentMapping) return; // maître pas encore vu dans cette page — repris au prochain pull

        const originalStartAt = event.originalStartTime?.dateTime
            ? new Date(event.originalStartTime.dateTime)
            : event.originalStartTime?.date
                ? new Date(`${event.originalStartTime.date}T00:00:00.000Z`)
                : null;
        if (!originalStartAt) return;

        const root = await prisma.calendarEvent.findUnique({ where: { id: parentMapping.calendarEventId } });
        if (!root) return;

        const existingException = await prisma.calendarEvent.findFirst({
            where: { recurrenceParentId: root.id, originalStartAt }
        });

        const exceptionData = {
            title: mapped.title,
            description: mapped.description,
            location: mapped.location,
            startAt: mapped.startAt,
            endAt: mapped.endAt,
            allDay: mapped.allDay,
            timezone: root.timezone,
            creatorId: connection.userId,
            organizationId: connection.organizationId,
            recurrenceParentId: root.id,
            originalStartAt,
            isCancelled: false,
            source: 'EXTERNAL_GOOGLE' as const
        };

        const exception = existingException
            ? await prisma.calendarEvent.update({ where: { id: existingException.id }, data: exceptionData })
            : await prisma.calendarEvent.create({ data: exceptionData });

        await prisma.externalEventMapping.upsert({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: event.id } },
            create: { connectionId: connection.id, calendarEventId: exception.id, externalEventId: event.id, externalEtag: event.etag ?? null, lastPulledAt: new Date(), lastExternalUpdatedAt: event.updated ? new Date(event.updated) : null },
            update: { externalEtag: event.etag ?? null, lastPulledAt: new Date(), lastExternalUpdatedAt: event.updated ? new Date(event.updated) : null }
        });
        return;
    }

    // Événement maître (ponctuel ou racine d'une série).
    const recurrenceRule = mapGoogleRecurrenceToSynco(event.recurrence);
    const rootData = {
        title: mapped.title,
        description: mapped.description,
        location: mapped.location,
        startAt: mapped.startAt,
        endAt: mapped.endAt,
        allDay: mapped.allDay,
        creatorId: connection.userId,
        organizationId: connection.organizationId,
        recurrenceRule: recurrenceRule ?? undefined,
        source: 'EXTERNAL_GOOGLE' as const
    };

    const localId = existingMapping?.calendarEventId;
    const root = localId
        ? await prisma.calendarEvent.update({ where: { id: localId }, data: rootData })
        : await prisma.calendarEvent.create({ data: rootData });

    await prisma.externalEventMapping.upsert({
        where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: event.id } },
        create: { connectionId: connection.id, calendarEventId: root.id, externalEventId: event.id, externalEtag: event.etag ?? null, lastPulledAt: new Date(), lastExternalUpdatedAt: event.updated ? new Date(event.updated) : null },
        update: { externalEtag: event.etag ?? null, lastPulledAt: new Date(), lastExternalUpdatedAt: event.updated ? new Date(event.updated) : null }
    });
    // Pas d'émission ici : voir le commentaire dans pullConnection ci-dessous
    // — un pull peut toucher des centaines d'événements, émettre par ligne
    // spammerait autant de refetch complets côté client (AgendaView.vue relie
    // agenda:event-updated à un refetch() intégral, quel que soit le payload).
}

export async function pullConnection(connection: ExternalCalendarConnection): Promise<void> {
    const { calendar } = await getGoogleClientForConnection(connection);

    try {
        let { events, nextSyncToken, resetRequired } = await fetchAllPages(calendar, connection.externalCalendarId, connection.syncToken);

        if (resetRequired) {
            // syncToken invalidé côté Google (410) : on efface tout ce qu'on avait
            // importé pour repartir d'un pull complet propre plutôt que de risquer
            // un état incohérent entre les deux calendriers.
            await prisma.calendarEvent.deleteMany({
                where: { source: 'EXTERNAL_GOOGLE', externalMappings: { some: { connectionId: connection.id } } }
            });
            ({ events, nextSyncToken } = await fetchAllPages(calendar, connection.externalCalendarId, null));
        }

        // Les maîtres avant leurs instances modifiées, pour que la résolution du
        // parent dans upsertGoogleEvent trouve toujours son mapping déjà posé.
        events.sort((a, b) => (a.recurringEventId ? 1 : 0) - (b.recurringEventId ? 1 : 0));

        for (const event of events) {
            await upsertGoogleEvent(connection, event);
        }

        await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: { syncToken: nextSyncToken, lastSyncedAt: new Date(), status: 'ACTIVE', lastError: null }
        });

        // Une seule notification temps réel pour tout le pull, pas une par
        // événement traité (un premier pull peut en toucher des centaines) —
        // le front ne regarde de toute façon que le canal, jamais le contenu
        // du payload (voir AgendaView.vue, chaque agenda:event-* → refetch()).
        if (events.length > 0) {
            const sample = await prisma.calendarEvent.findFirst({
                where: { organizationId: connection.organizationId, source: 'EXTERNAL_GOOGLE', externalMappings: { some: { connectionId: connection.id } } },
                orderBy: { updatedAt: 'desc' }
            });
            if (sample) io.to(`user:${connection.userId}`).emit('agenda:event-updated', { event: sample });
        }
    } catch (err) {
        await markConnectionError(connection.id, err);
    }
}

export interface DeletedEventMapping {
    connectionId: string;
    externalEventId: string;
}

/**
 * À appeler avec les mappings capturés AVANT `prisma.calendarEvent.delete` —
 * la suppression du CalendarEvent efface en cascade ses propres lignes
 * ExternalEventMapping, donc on ne peut plus les retrouver par eventId une
 * fois l'event supprimé.
 */
export async function pushDeletedEventToConnections(mappings: DeletedEventMapping[]): Promise<void> {
    for (const m of mappings) {
        const connection = await prisma.externalCalendarConnection.findUnique({ where: { id: m.connectionId } });
        // Un event supprimé peut porter un mapping vers une connexion ICS
        // (matérialisé depuis un flux ICS, lui-même mappé) — rien à répercuter
        // là-bas, ICS n'a pas d'API d'écriture.
        if (!connection || connection.provider !== 'GOOGLE') continue;
        try {
            const { calendar } = await getGoogleClientForConnection(connection);
            await calendar.events.delete({ calendarId: connection.externalCalendarId, eventId: m.externalEventId }).catch(() => {});
        } catch (err) {
            await markConnectionError(connection.id, err);
        }
    }
}

/**
 * Répercute une création/modification d'un CalendarEvent Synco (natif OU
 * précédemment importé de Google — l'édition d'un event importé doit aussi
 * repartir vers Google, c'est le sens même de "bidirectionnel") vers tous
 * les calendriers externes connectés par son propriétaire.
 *
 * Volontairement jamais awaité par les routes appelantes (voir agendaService)
 * : un appel Google lent ou en échec ne doit jamais retarder ni faire
 * échouer la requête de l'utilisateur sur son agenda Synco.
 */
export async function pushEventChangeToConnections(eventId: string): Promise<void> {
    const event = await prisma.calendarEvent.findUnique({ where: { id: eventId } });
    if (!event) return;

    // provider: 'GOOGLE' est indispensable ici — un ICS_URL/ICS_FILE est
    // lecture seule (rien à pousser vers un flux statique) et n'a pas de
    // client Google à construire ; sans ce filtre, getGoogleClientForConnection
    // planterait dès qu'un utilisateur a aussi une connexion ICS.
    const connections = await prisma.externalCalendarConnection.findMany({
        where: { userId: event.creatorId, organizationId: event.organizationId, status: 'ACTIVE', provider: 'GOOGLE' }
    });
    if (connections.length === 0) return;

    for (const connection of connections) {
        try {
            const { calendar } = await getGoogleClientForConnection(connection);
            const existingMapping = await prisma.externalEventMapping.findUnique({
                where: { connectionId_calendarEventId: { connectionId: connection.id, calendarEventId: eventId } }
            });

            if (event.recurrenceParentId) {
                await pushExceptionOccurrence(connection, calendar, event, existingMapping?.externalEventId ?? null);
                continue;
            }

            const body = toGoogleEventBody({ ...event, recurrenceRule: typedRecurrenceRule(event.recurrenceRule) });

            if (existingMapping) {
                const updated = await calendar.events.patch({
                    calendarId: connection.externalCalendarId,
                    eventId: existingMapping.externalEventId,
                    requestBody: body
                });
                await prisma.externalEventMapping.update({
                    where: { id: existingMapping.id },
                    data: { externalEtag: updated.data.etag ?? null, lastPushedAt: new Date(), lastExternalUpdatedAt: updated.data.updated ? new Date(updated.data.updated) : null }
                });
            } else if (event.source === 'NATIVE') {
                const created = await calendar.events.insert({ calendarId: connection.externalCalendarId, requestBody: body });
                if (created.data.id) {
                    await prisma.externalEventMapping.create({
                        data: {
                            connectionId: connection.id,
                            calendarEventId: eventId,
                            externalEventId: created.data.id,
                            externalEtag: created.data.etag ?? null,
                            lastPushedAt: new Date(),
                            lastExternalUpdatedAt: created.data.updated ? new Date(created.data.updated) : null
                        }
                    });
                }
            }
            // event.source === 'EXTERNAL_GOOGLE' sans mapping : ne devrait pas
            // arriver (défensif) — on ne crée jamais un doublon côté Google.
        } catch (err) {
            await markConnectionError(connection.id, err);
        }
    }
}

async function pushExceptionOccurrence(
    connection: ExternalCalendarConnection,
    calendar: calendar_v3.Calendar,
    exception: CalendarEvent,
    knownExternalEventId: string | null
): Promise<void> {
    const parentMapping = await prisma.externalEventMapping.findUnique({
        where: { connectionId_calendarEventId: { connectionId: connection.id, calendarEventId: exception.recurrenceParentId! } }
    });
    if (!parentMapping) return; // la série elle-même n'est pas (encore) synchronisée vers ce connecteur

    let instanceId = knownExternalEventId;
    if (!instanceId) {
        // Retrouve l'instance générée par Google pour cette occurrence via son
        // originalStartTime — Google ne permet pas de patcher une instance de
        // série sans connaître son propre eventId (distinct de celui du maître).
        const instances = await calendar.events.instances({ calendarId: connection.externalCalendarId, eventId: parentMapping.externalEventId });
        const match = (instances.data.items || []).find(inst => {
            const originalIso = inst.originalStartTime?.dateTime || (inst.originalStartTime?.date ? `${inst.originalStartTime.date}T00:00:00.000Z` : null);
            return originalIso && new Date(originalIso).getTime() === exception.originalStartAt!.getTime();
        });
        if (!match?.id) return;
        instanceId = match.id;
    }

    const body = toGoogleEventBody({ ...exception, recurrenceRule: null });
    if (exception.isCancelled) {
        await calendar.events.delete({ calendarId: connection.externalCalendarId, eventId: instanceId }).catch(() => {});
    } else {
        await calendar.events.patch({ calendarId: connection.externalCalendarId, eventId: instanceId, requestBody: body });
    }

    await prisma.externalEventMapping.upsert({
        where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: instanceId } },
        create: { connectionId: connection.id, calendarEventId: exception.id, externalEventId: instanceId, lastPushedAt: new Date() },
        update: { lastPushedAt: new Date() }
    });
}

// Import (lecture seule) d'un flux/fichier ICS vers les CalendarEvent Synco
// (source EXTERNAL_ICS) — jamais de push retour, un fichier/flux ICS statique
// n'a rien à recevoir. Pas de sync token possible côté ICS (contrairement à
// Google) : chaque import refait un diff complet par UID plutôt qu'un delta.
import { sync as icalSync } from 'node-ical';
import type { CalendarResponse, VEvent } from 'node-ical';
import type { ExternalCalendarConnection } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { fromIcsEvent } from './icsEventMapper.js';
import { mapIcsRecurrenceToSynco } from '../agenda/icsRRuleMapper.js';
import { fetchIcsText } from './icsFetchService.js';

function isVEvent(component: unknown): component is VEvent {
    return !!component && typeof component === 'object' && (component as { type?: string }).type === 'VEVENT';
}

// event.recurrences est indexé deux fois par override (clé date seule ET
// horodatage ISO complet, les deux pointant le même objet — voir node-ical.d.ts)
// : dédoublonner par référence d'objet plutôt que par clé.
function uniqueOverrides(event: VEvent): VEvent[] {
    if (!event.recurrences) return [];
    return [...new Set(Object.values(event.recurrences))] as VEvent[];
}

export function parseIcs(icsText: string): CalendarResponse {
    const parsed = icalSync.parseICS(icsText);
    // Un flux/fichier vide ou illisible (fetch qui a renvoyé une page d'erreur
    // HTML, panne du serveur source...) ne doit jamais déclencher le diff
    // complet ci-dessous — ça viderait silencieusement tout ce qui avait déjà
    // été importé. Un VCALENDAR délibérément vide porte au moins la clé
    // `vcalendar` (métadonnées) ; l'absence totale de clé signale un contenu
    // qui n'a jamais été un calendrier ICS.
    if (Object.keys(parsed).length === 0) {
        throw new Error("Le contenu récupéré n'est pas un calendrier ICS valide.");
    }
    return parsed;
}

/**
 * Importe un texte ICS déjà récupéré/validé dans le calendrier de
 * `connection.userId`. Pure côté données (aucun accès réseau ici — voir
 * icsFetchService.ts) : appelée aussi bien à la création d'une connexion
 * qu'à chaque resync périodique ou remplacement de fichier.
 */
export async function importIcsText(connection: ExternalCalendarConnection, icsText: string): Promise<{ imported: number }> {
    const parsed = parseIcs(icsText);
    const masters = Object.values(parsed).filter(isVEvent);

    const freshExternalIds = new Set<string>();
    let imported = 0;

    for (const master of masters) {
        if (!master.uid) continue;

        const mapped = fromIcsEvent(master);
        if (!mapped) continue;

        const hasExdate = !!master.exdate && Object.keys(master.exdate).length > 0;
        const recurrenceRule = mapIcsRecurrenceToSynco(master.rrule, hasExdate);

        const rootData = {
            title: mapped.title,
            description: mapped.description,
            location: mapped.location,
            startAt: mapped.startAt,
            endAt: mapped.endAt,
            allDay: mapped.allDay,
            timezone: mapped.timezone,
            creatorId: connection.userId,
            organizationId: connection.organizationId,
            recurrenceRule: recurrenceRule ?? undefined,
            source: 'EXTERNAL_ICS' as const
        };

        const existingMapping = await prisma.externalEventMapping.findUnique({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: master.uid } }
        });

        const root = existingMapping
            ? await prisma.calendarEvent.update({ where: { id: existingMapping.calendarEventId }, data: rootData })
            : await prisma.calendarEvent.create({ data: rootData });

        await prisma.externalEventMapping.upsert({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: master.uid } },
            create: { connectionId: connection.id, calendarEventId: root.id, externalEventId: master.uid, lastPulledAt: new Date() },
            update: { lastPulledAt: new Date() }
        });
        freshExternalIds.add(master.uid);
        imported++;
        io.to(`user:${connection.userId}`).emit('agenda:event-updated', { event: root });

        for (const override of uniqueOverrides(master)) {
            const overrideMapped = fromIcsEvent(override);
            if (!overrideMapped || !override.recurrenceid) continue;

            const originalStartAt = new Date(override.recurrenceid);
            if (Number.isNaN(originalStartAt.getTime())) continue;

            // Une override partage l'UID de son maître (RFC 5545) : composer
            // avec son RECURRENCE-ID pour obtenir une clé unique par occurrence,
            // au même titre que Google génère un eventId distinct par instance.
            const externalEventId = `${master.uid}#${originalStartAt.toISOString()}`;

            const exceptionData = {
                title: overrideMapped.title,
                description: overrideMapped.description,
                location: overrideMapped.location,
                startAt: overrideMapped.startAt,
                endAt: overrideMapped.endAt,
                allDay: overrideMapped.allDay,
                timezone: overrideMapped.timezone,
                creatorId: connection.userId,
                organizationId: connection.organizationId,
                recurrenceParentId: root.id,
                originalStartAt,
                isCancelled: false,
                source: 'EXTERNAL_ICS' as const
            };

            const existingExceptionMapping = await prisma.externalEventMapping.findUnique({
                where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId } }
            });

            const exception = existingExceptionMapping
                ? await prisma.calendarEvent.update({ where: { id: existingExceptionMapping.calendarEventId }, data: exceptionData })
                : await prisma.calendarEvent.create({ data: exceptionData });

            await prisma.externalEventMapping.upsert({
                where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId } },
                create: { connectionId: connection.id, calendarEventId: exception.id, externalEventId, lastPulledAt: new Date() },
                update: { lastPulledAt: new Date() }
            });
            freshExternalIds.add(externalEventId);
            imported++;
        }
    }

    // Diff complet : rien d'équivalent à un syncToken côté ICS — tout ce qui a
    // disparu du flux depuis le dernier import est supprimé localement.
    const staleMappings = await prisma.externalEventMapping.findMany({
        where: { connectionId: connection.id, externalEventId: { notIn: [...freshExternalIds] } },
        select: { calendarEventId: true }
    });
    if (staleMappings.length > 0) {
        await prisma.calendarEvent.deleteMany({ where: { id: { in: staleMappings.map(m => m.calendarEventId) } } });
        for (const m of staleMappings) {
            io.to(`user:${connection.userId}`).emit('agenda:event-deleted', { eventId: m.calendarEventId });
        }
    }

    return { imported };
}

export async function markIcsConnectionError(connectionId: string, message: string): Promise<void> {
    await prisma.externalCalendarConnection.update({
        where: { id: connectionId },
        data: { status: 'ERROR', lastError: message }
    }).catch(() => {});
}

/**
 * Resync complète d'une connexion ICS_URL : refetch (SSRF-safe, revalidé à
 * chaque appel — voir icsFetchService) + réimport. Jamais appelée pour
 * ICS_FILE (pas d'URL à refetch — voir externalCalendarService.ts).
 */
export async function pullIcsConnection(connection: ExternalCalendarConnection): Promise<void> {
    if (connection.provider !== 'ICS_URL' || !connection.icsUrl) {
        await markIcsConnectionError(connection.id, 'Connexion ICS_URL invalide (URL manquante).');
        return;
    }

    const fetchResult = await fetchIcsText(connection.icsUrl);
    if (!fetchResult.ok || fetchResult.text === undefined) {
        await markIcsConnectionError(connection.id, fetchResult.error || 'Échec du téléchargement du flux ICS.');
        return;
    }

    try {
        await importIcsText(connection, fetchResult.text);
        await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: { status: 'ACTIVE', lastError: null, lastSyncedAt: new Date() }
        });
    } catch (err) {
        await markIcsConnectionError(connection.id, err instanceof Error ? err.message : "Échec de l'import du flux ICS.");
    }
}

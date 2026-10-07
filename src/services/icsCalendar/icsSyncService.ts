// Import (lecture seule) d'un flux/fichier ICS vers les CalendarEvent Synco
// (source EXTERNAL_ICS) — jamais de push retour, un fichier/flux ICS statique
// n'a rien à recevoir. Pas de sync token possible côté ICS (contrairement à
// Google) : chaque import refait un diff complet par UID plutôt qu'un delta.
//
// Traité en un petit nombre de requêtes groupées plutôt qu'un aller-retour DB
// par événement (voir la v1 de ce fichier, qui faisait 3 requêtes séquentielles
// par événement — findUnique + create/update + upsert — soit ~600 requêtes
// pour un calendrier de 200 événements) : un agenda réel (perso ou partagé)
// contient facilement des centaines d'événements, ce que le modèle par
// événement rendait impraticable. Les créations utilisent un id généré côté
// client (crypto.randomUUID()) plutôt que le cuid auto-généré par Prisma,
// précisément pour pouvoir les insérer via une seule requête `createMany` tout
// en connaissant déjà l'id de chaque ligne — `createManyAndReturn` renverrait
// bien les lignes créées, mais Prisma NE GARANTIT PAS que leur ordre
// corresponde à celui du tableau `data` fourni, donc corréler par position
// aurait pu lier silencieusement le mauvais événement au mauvais id.
import crypto from 'crypto';
import { sync as icalSync } from 'node-ical';
import type { CalendarResponse, VEvent } from 'node-ical';
import type { ExternalCalendarConnection, Prisma } from '@prisma/client';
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

// Un item à écrire : soit une racine, soit une occurrence RECURRENCE-ID.
// `calendarEventId` est toujours connu par avance (existant repris de la
// dernière sync, ou généré ici pour un nouvel import) — jamais dépendant
// d'une valeur renvoyée par la requête d'écriture elle-même.
interface PendingItem {
    externalEventId: string;
    calendarEventId: string;
    isNew: boolean;
    data: Prisma.CalendarEventCreateManyInput;
}

// Écrit un lot d'items : une seule requête `createMany` pour tous les
// nouveaux, une requête `update` par item modifié (en parallèle, pas
// séquentiel — Prisma n'a pas d'équivalent "updateMany avec des valeurs
// différentes par ligne" pour des colonnes qui varient toutes, contrairement
// au bump groupé de lastPulledAt plus bas où la valeur est identique pour
// toutes les lignes).
async function flushCalendarEvents(items: PendingItem[]): Promise<void> {
    const toCreate = items.filter(i => i.isNew);
    const toUpdate = items.filter(i => !i.isNew);

    if (toCreate.length > 0) {
        await prisma.calendarEvent.createMany({
            data: toCreate.map(i => ({ id: i.calendarEventId, ...i.data }))
        });
    }
    if (toUpdate.length > 0) {
        await Promise.all(toUpdate.map(i => prisma.calendarEvent.update({ where: { id: i.calendarEventId }, data: i.data })));
    }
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
// Un flux/fichier ICS peut contenir autant de VEVENT que son auteur le
// souhaite (un fichier de 2 Mo — limite multer — en porte déjà plusieurs
// milliers, un flux de 5 Mo — MAX_BODY_BYTES — davantage) : sans plafond,
// chaque resync horaire crée/diffe ce volume en base pour une seule
// connexion (audit QI9).
const MAX_VEVENTS_PER_IMPORT = 5000;

export async function importIcsText(connection: ExternalCalendarConnection, icsText: string): Promise<{ imported: number }> {
    const parsed = parseIcs(icsText);
    const masters = Object.values(parsed).filter(isVEvent);
    if (masters.length > MAX_VEVENTS_PER_IMPORT) {
        throw new Error(`Ce calendrier contient trop d'événements (${masters.length} > ${MAX_VEVENTS_PER_IMPORT}).`);
    }

    // Un seul aller-retour pour tout l'état déjà connu de cette connexion,
    // plutôt qu'un `findUnique` par événement.
    const existingMappings = await prisma.externalEventMapping.findMany({
        where: { connectionId: connection.id },
        select: { externalEventId: true, calendarEventId: true }
    });
    const existingByExternalId = new Map(existingMappings.map(m => [m.externalEventId, m.calendarEventId]));

    const freshExternalIds = new Set<string>();

    // ── Racines (maîtres) ──────────────────────────────────────────────
    const rootItems: PendingItem[] = [];

    for (const master of masters) {
        if (!master.uid) continue;

        const mapped = fromIcsEvent(master);
        if (!mapped) continue;

        const hasExdate = !!master.exdate && Object.keys(master.exdate).length > 0;
        const recurrenceRule = mapIcsRecurrenceToSynco(master.rrule, hasExdate);

        const data: Prisma.CalendarEventCreateManyInput = {
            title: mapped.title,
            description: mapped.description,
            location: mapped.location,
            startAt: mapped.startAt,
            endAt: mapped.endAt,
            allDay: mapped.allDay,
            timezone: mapped.timezone,
            creatorId: connection.userId,
            organizationId: connection.organizationId,
            recurrenceRule: (recurrenceRule as unknown as Prisma.InputJsonValue) ?? undefined,
            source: 'EXTERNAL_ICS'
        };

        const existingId = existingByExternalId.get(master.uid);
        rootItems.push({
            externalEventId: master.uid,
            calendarEventId: existingId ?? crypto.randomUUID(),
            isNew: !existingId,
            data
        });
        freshExternalIds.add(master.uid);
    }

    await flushCalendarEvents(rootItems);
    const rootIdByExternalId = new Map(rootItems.map(r => [r.externalEventId, r.calendarEventId]));

    // ── Occurrences RECURRENCE-ID (overrides) ──────────────────────────
    // Le parentId est résolu en mémoire depuis rootIdByExternalId — jamais
    // besoin de relire le maître en base, contrairement à la v1 séquentielle.
    const exceptionItems: PendingItem[] = [];

    for (const master of masters) {
        if (!master.uid) continue;
        const rootId = rootIdByExternalId.get(master.uid);
        if (!rootId) continue; // maître ignoré (mapping invalide) — rien à rattacher

        for (const override of uniqueOverrides(master)) {
            const overrideMapped = fromIcsEvent(override);
            if (!overrideMapped || !override.recurrenceid) continue;

            const originalStartAt = new Date(override.recurrenceid);
            if (Number.isNaN(originalStartAt.getTime())) continue;

            // Une override partage l'UID de son maître (RFC 5545) : composer
            // avec son RECURRENCE-ID pour obtenir une clé unique par occurrence,
            // au même titre que Google génère un eventId distinct par instance.
            const externalEventId = `${master.uid}#${originalStartAt.toISOString()}`;

            const data: Prisma.CalendarEventCreateManyInput = {
                title: overrideMapped.title,
                description: overrideMapped.description,
                location: overrideMapped.location,
                startAt: overrideMapped.startAt,
                endAt: overrideMapped.endAt,
                allDay: overrideMapped.allDay,
                timezone: overrideMapped.timezone,
                creatorId: connection.userId,
                organizationId: connection.organizationId,
                recurrenceParentId: rootId,
                originalStartAt,
                isCancelled: false,
                source: 'EXTERNAL_ICS'
            };

            const existingId = existingByExternalId.get(externalEventId);
            exceptionItems.push({
                externalEventId,
                calendarEventId: existingId ?? crypto.randomUUID(),
                isNew: !existingId,
                data
            });
            freshExternalIds.add(externalEventId);
        }
    }

    await flushCalendarEvents(exceptionItems);

    // ── Mappings : création groupée pour les nouveaux, bump groupé de
    // lastPulledAt pour les existants (même valeur pour toutes les lignes
    // touchées → updateMany fait ça en une seule requête). ──────────────
    const allItems = [...rootItems, ...exceptionItems];
    const newItems = allItems.filter(i => i.isNew);
    const existingItems = allItems.filter(i => !i.isNew);

    if (newItems.length > 0) {
        await prisma.externalEventMapping.createMany({
            data: newItems.map(i => ({
                connectionId: connection.id,
                calendarEventId: i.calendarEventId,
                externalEventId: i.externalEventId,
                lastPulledAt: new Date()
            }))
        });
    }
    if (existingItems.length > 0) {
        await prisma.externalEventMapping.updateMany({
            where: { connectionId: connection.id, externalEventId: { in: existingItems.map(i => i.externalEventId) } },
            data: { lastPulledAt: new Date() }
        });
    }

    // Diff complet : rien d'équivalent à un syncToken côté ICS — tout ce qui a
    // disparu du flux depuis le dernier import est supprimé localement.
    const staleMappings = await prisma.externalEventMapping.findMany({
        where: { connectionId: connection.id, externalEventId: { notIn: [...freshExternalIds] } },
        select: { calendarEventId: true }
    });
    if (staleMappings.length > 0) {
        await prisma.calendarEvent.deleteMany({ where: { id: { in: staleMappings.map(m => m.calendarEventId) } } });
    }

    // ── Notification temps réel : UNE seule émission pour tout l'import,
    // jamais une par ligne écrite. Côté front, AgendaView.vue relie CHAQUE
    // canal agenda:event-* à un refetch() complet de l'agenda (il ne regarde
    // même pas le contenu du payload) — émettre un événement par ligne aurait
    // donc déclenché autant de refetch complets à la suite, exactement le
    // « spam » observé sur un import de plusieurs centaines d'événements.
    if (allItems.length > 0) {
        const sample = await prisma.calendarEvent.findUnique({ where: { id: allItems[0]!.calendarEventId } });
        if (sample) io.to(`user:${connection.userId}`).emit('agenda:event-updated', { event: sample });
    } else if (staleMappings.length > 0) {
        io.to(`user:${connection.userId}`).emit('agenda:event-deleted', { eventId: staleMappings[0]!.calendarEventId });
    }

    return { imported: allItems.length };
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

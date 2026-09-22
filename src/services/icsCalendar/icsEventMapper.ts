import type { VEvent, ParameterValue } from 'node-ical';

// Mêmes plafonds que googleCalendar/eventMapper.ts::fromGoogleEvent — un flux
// ICS tiers est une source non fiable au même titre qu'un compte Google, pas
// de raison de le traiter avec des garde-fous différents.
const MAX_TITLE_LEN = 200;
const MAX_DESC_LEN = 5000;
const MAX_LOCATION_LEN = 500;

function unwrap(value: ParameterValue<string> | undefined): string | undefined {
    if (value === undefined) return undefined;
    return typeof value === 'string' ? value : value.val;
}

// Pour une propriété VALUE=DATE (allDay), node-ical construit un Date à
// MINUIT LOCAL (heure du serveur qui exécute le parsing), précisément pour
// que ses getters *locaux* (getFullYear/getMonth/getDate) redonnent le bon
// jour calendaire quel que soit le fuseau du serveur — voir le commentaire de
// RRuleCompatWrapper#zdtToDate dans node-ical. Les getters *UTC* donneraient
// donc le mauvais jour dès que le serveur ne tourne pas en UTC (ex.
// Europe/Paris l'été : minuit local = 22h UTC la veille). On reconstruit ici
// un minuit UTC à partir des composantes locales pour un stockage stable et
// indépendant du fuseau du process.
function dateOnlyToUtcMidnight(d: Date): Date {
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
}

export interface MappedIcsEvent {
    title: string;
    description: string | null;
    location: string | null;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    timezone: string;
}

/**
 * VEVENT (racine ou override RECURRENCE-ID) → champs CalendarEvent. Renvoie
 * `null` pour un VEVENT structurellement inutilisable (pas de DTSTART valide)
 * plutôt que de créer un événement à une date arbitraire.
 */
export function fromIcsEvent(event: VEvent): MappedIcsEvent | null {
    if (!event.start || Number.isNaN(new Date(event.start).getTime())) return null;

    const allDay = event.datetype === 'date';
    const startAt = allDay ? dateOnlyToUtcMidnight(new Date(event.start)) : new Date(event.start);

    let endAt: Date;
    if (event.end && !Number.isNaN(new Date(event.end).getTime())) {
        endAt = allDay ? dateOnlyToUtcMidnight(new Date(event.end)) : new Date(event.end);
    } else if (allDay) {
        // RFC 5545 : DTEND absent sur un événement DATE-only vaut DTSTART + 1 jour.
        endAt = new Date(startAt);
        endAt.setUTCDate(endAt.getUTCDate() + 1);
    } else {
        // RFC 5545 : DTEND absent sur un DATE-TIME vaut DTSTART (durée nulle) —
        // dégénéré mais on n'invente pas de durée par défaut non spécifiée.
        endAt = new Date(startAt);
    }

    const title = unwrap(event.summary)?.slice(0, MAX_TITLE_LEN) || '(Sans titre)';
    const descriptionRaw = unwrap(event.description);
    const locationRaw = unwrap(event.location);

    return {
        title,
        description: descriptionRaw ? descriptionRaw.slice(0, MAX_DESC_LEN) : null,
        location: locationRaw ? locationRaw.slice(0, MAX_LOCATION_LEN) : null,
        startAt,
        endAt,
        allDay,
        timezone: event.start.tz || 'Europe/Paris'
    };
}

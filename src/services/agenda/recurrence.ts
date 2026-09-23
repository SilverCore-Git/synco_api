/**
 * Moteur de récurrence pur (aucun import Prisma) — testable isolément.
 *
 * Algorithme (cf. plan Équipes/Agenda §4) : `anchorDay` est ancré UNE FOIS sur
 * `root.startAt` (jamais re-dérivé d'un candidat déjà décalé), pour éviter la
 * dérive classique 31 janvier → 28 février → 28 mars pour toujours. Pour
 * MONTHLY/YEARLY, on avance par mois/année puis on ré-applique
 * `min(anchorDay, joursDuMois(cible))`. Toutes les dates sont manipulées en
 * UTC pour rester déterministe quel que soit le fuseau du process Node.
 *
 * Les exceptions sont indexées par `originalStartAt`. Le service appelant
 * doit récupérer les exceptions avec une requête élargie (OR sur `startAt` et
 * `originalStartAt` dans la plage) pour couvrir le cas d'une occurrence
 * déplacée à cheval sur la plage demandée — cette fonction gère ensuite les
 * deux cas (slot naturel visité par la boucle, ou exception "orpheline"
 * retrouvée uniquement par sa nouvelle date) sans dupliquer ni en perdre.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// Plafond technique anti-boucle infinie / anti-DoS (interval invalide, série
// sans fin ni compte). Ce n'est jamais censé être une limite produit visible
// en usage normal : voir `estimateStartK`, qui fait déjà démarrer la boucle
// tout près de `rangeStart` plutôt que de partir de l'origine de la série.
const MAX_ITERATIONS = 1000;

export type RecurrenceFreq = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';

export interface RecurrenceRule {
    freq: RecurrenceFreq;
    interval: number;
    until?: string; // ISO date string
    count?: number;
}

export interface AttendeeLike {
    userId: string;
    status: string;
}

export interface RootEventLike {
    id: string;
    title: string;
    description: string | null;
    location: string | null;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    color: string | null;
    creatorId: string;
    recurrenceRule: RecurrenceRule | null;
    attendees: AttendeeLike[];
    // Id de l'ExternalCalendarConnection dont cet événement a été importé
    // (Google ou ICS), null pour un événement natif — y compris un natif
    // mirroré vers Google (il porte alors aussi un ExternalEventMapping, mais
    // pour la relation inverse ; voir agendaService.ts::listEvents où ce champ
    // est résolu en excluant explicitement ce cas). Sert uniquement au
    // masquage d'un calendrier externe côté client, jamais à une logique de
    // permission.
    externalConnectionId: string | null;
}

export interface ExceptionEventLike {
    title: string;
    description: string | null;
    location: string | null;
    startAt: Date;
    endAt: Date;
    allDay: boolean;
    color: string | null;
    creatorId: string;
    originalStartAt: Date;
    isCancelled: boolean;
    attendees: AttendeeLike[];
    externalConnectionId: string | null;
}

export interface OccurrenceInstance {
    occurrenceKey: string;
    eventId: string;
    title: string;
    description: string | null;
    location: string | null;
    startAt: string;
    endAt: string;
    allDay: boolean;
    color: string | null;
    isRecurring: boolean;
    isException: boolean;
    creatorId: string;
    attendees: AttendeeLike[];
    externalConnectionId: string | null;
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
    return aStart <= bEnd && aEnd >= bStart;
}

function daysInMonth(year: number, monthIndex0: number): number {
    // Jour 0 du mois suivant == dernier jour du mois demandé.
    return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

function computeCandidateStart(rootStart: Date, freq: RecurrenceFreq, interval: number, k: number, anchorDay: number): Date {
    switch (freq) {
        case 'DAILY':
            return new Date(rootStart.getTime() + k * interval * DAY_MS);
        case 'WEEKLY':
            return new Date(rootStart.getTime() + k * interval * 7 * DAY_MS);
        case 'MONTHLY': {
            const totalMonths = rootStart.getUTCMonth() + k * interval;
            const year = rootStart.getUTCFullYear() + Math.floor(totalMonths / 12);
            const month = ((totalMonths % 12) + 12) % 12;
            const day = Math.min(anchorDay, daysInMonth(year, month));
            return new Date(Date.UTC(
                year, month, day,
                rootStart.getUTCHours(), rootStart.getUTCMinutes(), rootStart.getUTCSeconds(), rootStart.getUTCMilliseconds()
            ));
        }
        case 'YEARLY': {
            const year = rootStart.getUTCFullYear() + k * interval;
            const month = rootStart.getUTCMonth();
            const day = Math.min(anchorDay, daysInMonth(year, month));
            return new Date(Date.UTC(
                year, month, day,
                rootStart.getUTCHours(), rootStart.getUTCMinutes(), rootStart.getUTCSeconds(), rootStart.getUTCMilliseconds()
            ));
        }
    }
}

/**
 * Estime un k de départ proche de `rangeStart` pour éviter de rejouer toute
 * la série depuis son origine à chaque requête. Marge de sécurité de 2
 * périodes en arrière pour ne jamais sauter une occurrence chevauchant
 * `rangeStart` (durée d'événement, imprécision de l'estimation mensuelle/
 * annuelle).
 */
function estimateStartK(rootStart: Date, rangeStart: Date, freq: RecurrenceFreq, interval: number): number {
    if (rangeStart.getTime() <= rootStart.getTime()) return 0;

    switch (freq) {
        case 'DAILY': {
            const periodMs = interval * DAY_MS;
            const diff = rangeStart.getTime() - rootStart.getTime();
            return Math.max(0, Math.floor(diff / periodMs) - 2);
        }
        case 'WEEKLY': {
            const periodMs = interval * 7 * DAY_MS;
            const diff = rangeStart.getTime() - rootStart.getTime();
            return Math.max(0, Math.floor(diff / periodMs) - 2);
        }
        case 'MONTHLY': {
            const months = (rangeStart.getUTCFullYear() - rootStart.getUTCFullYear()) * 12
                + (rangeStart.getUTCMonth() - rootStart.getUTCMonth());
            return Math.max(0, Math.floor(months / interval) - 2);
        }
        case 'YEARLY': {
            const years = rangeStart.getUTCFullYear() - rootStart.getUTCFullYear();
            return Math.max(0, Math.floor(years / interval) - 2);
        }
    }
}

function toInstance(
    src: { title: string; description: string | null; location: string | null; startAt: Date; endAt: Date; allDay: boolean; color: string | null; creatorId: string; attendees: AttendeeLike[]; externalConnectionId: string | null },
    eventId: string,
    isRecurring: boolean,
    isException: boolean,
    occurrenceKeyDate: Date
): OccurrenceInstance {
    return {
        occurrenceKey: isRecurring ? occurrenceKeyDate.toISOString() : eventId,
        eventId,
        title: src.title,
        description: src.description,
        location: src.location,
        startAt: src.startAt.toISOString(),
        endAt: src.endAt.toISOString(),
        allDay: src.allDay,
        color: src.color,
        isRecurring,
        isException,
        creatorId: src.creatorId,
        attendees: src.attendees,
        externalConnectionId: src.externalConnectionId,
    };
}

export function expandOccurrences(
    root: RootEventLike,
    exceptions: ExceptionEventLike[],
    rangeStart: Date,
    rangeEnd: Date
): OccurrenceInstance[] {
    const results: OccurrenceInstance[] = [];

    // Événement ponctuel : pas de récurrence, une seule instance possible.
    if (!root.recurrenceRule) {
        if (overlaps(root.startAt.getTime(), root.endAt.getTime(), rangeStart.getTime(), rangeEnd.getTime())) {
            results.push(toInstance(root, root.id, false, false, root.startAt));
        }
        return results;
    }

    const rule = root.recurrenceRule;
    const interval = Math.max(1, Math.floor(rule.interval || 1));
    const untilMs = rule.until ? new Date(rule.until).getTime() : null;
    const count = typeof rule.count === 'number' ? rule.count : null;

    const durationMs = root.endAt.getTime() - root.startAt.getTime();
    const anchorDay = root.startAt.getUTCDate();

    const exceptionsByOriginal = new Map<number, ExceptionEventLike>();
    for (const exc of exceptions) exceptionsByOriginal.set(exc.originalStartAt.getTime(), exc);
    const consumedOriginalTimes = new Set<number>();

    let k = estimateStartK(root.startAt, rangeStart, rule.freq, interval);
    let iterations = 0;

    while (iterations < MAX_ITERATIONS) {
        iterations++;
        if (count !== null && k >= count) break;

        const candidateStart = computeCandidateStart(root.startAt, rule.freq, interval, k, anchorDay);
        const candidateStartMs = candidateStart.getTime();

        if (untilMs !== null && candidateStartMs > untilMs) break;
        if (candidateStartMs > rangeEnd.getTime()) break;

        const exc = exceptionsByOriginal.get(candidateStartMs);
        if (exc) {
            consumedOriginalTimes.add(candidateStartMs);
            if (!exc.isCancelled && overlaps(exc.startAt.getTime(), exc.endAt.getTime(), rangeStart.getTime(), rangeEnd.getTime())) {
                results.push(toInstance(exc, root.id, true, true, candidateStart));
            }
            // Occurrence annulée : aucune ligne émise pour ce slot.
        } else {
            const candidateEnd = new Date(candidateStartMs + durationMs);
            if (overlaps(candidateStartMs, candidateEnd.getTime(), rangeStart.getTime(), rangeEnd.getTime())) {
                results.push(toInstance(
                    { ...root, startAt: candidateStart, endAt: candidateEnd },
                    root.id, true, false, candidateStart
                ));
            }
        }

        k++;
    }

    // Occurrences déplacées à cheval sur la plage : une exception dont le
    // slot naturel n'a pas été visité par la boucle ci-dessus (trop loin
    // avant `rangeStart`, ou après le point d'arrêt) mais dont la NOUVELLE
    // date chevauche la plage demandée.
    for (const exc of exceptions) {
        const originalMs = exc.originalStartAt.getTime();
        if (consumedOriginalTimes.has(originalMs)) continue;
        if (exc.isCancelled) continue;
        if (overlaps(exc.startAt.getTime(), exc.endAt.getTime(), rangeStart.getTime(), rangeEnd.getTime())) {
            results.push(toInstance(exc, root.id, true, true, exc.originalStartAt));
        }
    }

    return results;
}

/**
 * Première occurrence (naturelle ou exception, non annulée) à partir de
 * `from` inclus. Utilisé par le poller de rappels pour les séries
 * récurrentes (`agendaReminders.ts`).
 */
export function computeNextOccurrenceOnOrAfter(
    root: RootEventLike,
    exceptions: ExceptionEventLike[],
    from: Date
): OccurrenceInstance | null {
    // Fenêtre large mais finie : le plafond de `expandOccurrences` (1000
    // itérations) borne le coût réel, cette date n'est qu'un filet de sécurité.
    const rangeEnd = new Date(from.getTime() + 5 * 365 * DAY_MS);

    const candidates = expandOccurrences(root, exceptions, from, rangeEnd)
        .filter(o => new Date(o.startAt).getTime() >= from.getTime())
        .sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());

    return candidates[0] ?? null;
}

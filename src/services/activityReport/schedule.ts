/**
 * Calcul de la prochaine échéance d'un rapport d'activité.
 *
 * Fonction pure, sans accès à la base : c'est la pièce la plus sujette aux
 * bugs subtils de tout le dispositif (changements d'heure, « dernier jour du
 * mois », plusieurs envois par jour), et la seule qu'on puisse tester
 * exhaustivement sans infrastructure.
 *
 * Toute la logique raisonne en heure locale du rapport (`timezone`) puis
 * reconvertit en UTC. Calculer directement en UTC décalerait les envois d'une
 * heure pendant six mois de l'année : « tous les jours à 8h30 heure de Paris »
 * ne correspond pas au même instant UTC en janvier et en juillet.
 */

export type Rhythm = 'HOURLY' | 'DAILY' | 'WEEKLY' | 'MONTHLY';

export interface ReportSchedule {
    rhythm: Rhythm;
    /** Minutes depuis minuit, heure locale. Plusieurs valeurs = plusieurs envois par jour. */
    sendTimes: number[];
    /** 1 = lundi ... 7 = dimanche (ISO-8601). Vide = tous les jours. */
    activeWeekdays: number[];
    intervalHours?: number | null;
    activeFromMinute?: number | null;
    activeUntilMinute?: number | null;
    /** Quantième, ou -1 pour « dernier jour du mois ». */
    dayOfMonth?: number | null;
    timezone: string;
    startsAt?: Date | null;
    endsAt?: Date | null;
}

/** Champs d'une date, lus dans un fuseau donné. */
interface LocalParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    /** 1 = lundi ... 7 = dimanche. */
    weekday: number;
}

const WEEKDAY_INDEX: Record<string, number> = {
    Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7,
};

/**
 * Décompose un instant dans un fuseau donné. Intl est la seule source fiable
 * ici : elle connaît l'historique des règles horaires, contrairement à un
 * décalage figé.
 */
export function getLocalParts(date: Date, timezone: string): LocalParts {
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', weekday: 'short',
        hour12: false,
    });

    const parts: Record<string, string> = {};
    for (const { type, value } of formatter.formatToParts(date)) {
        parts[type] = value;
    }

    return {
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        // 'hour12: false' rend minuit comme 24 dans certains environnements.
        hour: Number(parts.hour) % 24,
        minute: Number(parts.minute),
        weekday: WEEKDAY_INDEX[parts.weekday ?? 'Mon'] ?? 1,
    };
}

/** Décalage du fuseau par rapport à UTC, en millisecondes, à cet instant. */
function offsetMs(date: Date, timezone: string): number {
    const p = getLocalParts(date, timezone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    // La seconde et la milliseconde sont tronquées des deux côtés, donc la
    // différence ne porte que le décalage du fuseau.
    const truncated = Math.floor(date.getTime() / 60000) * 60000;
    return asUtc - truncated;
}

/**
 * Instant UTC correspondant à une date/heure murale locale.
 *
 * Le décalage dépend de l'instant qu'on cherche, et l'instant dépend du
 * décalage : on approche en deux passes, ce qui suffit puisqu'une bascule
 * d'heure ne dépasse jamais une heure.
 */
export function zonedTimeToUtc(
    year: number, month: number, day: number,
    minutesFromMidnight: number, timezone: string
): Date {
    const hour = Math.floor(minutesFromMidnight / 60);
    const minute = minutesFromMidnight % 60;
    const naive = Date.UTC(year, month - 1, day, hour, minute, 0, 0);

    let guess = new Date(naive - offsetMs(new Date(naive), timezone));
    guess = new Date(naive - offsetMs(guess, timezone));

    // Heure murale inexistante (bascule de printemps : 2h30 n'existe pas le
    // jour où l'on passe de 2h à 3h). On avance jusqu'à la première heure
    // réellement vécue plutôt que de renvoyer un instant de la veille.
    const check = getLocalParts(guess, timezone);
    if (check.hour * 60 + check.minute < minutesFromMidnight && check.day === day) {
        return new Date(guess.getTime() + 60 * 60 * 1000);
    }

    return guess;
}

/** Nombre de jours du mois, en heure locale. */
function daysInMonth(year: number, month: number): number {
    return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isActiveWeekday(schedule: ReportSchedule, weekday: number): boolean {
    if (!schedule.activeWeekdays || schedule.activeWeekdays.length === 0) return true;
    return schedule.activeWeekdays.includes(weekday);
}

/** Heures d'envoi triées et dédupliquées, bornées à une journée. */
function normalizedSendTimes(schedule: ReportSchedule): number[] {
    const times = (schedule.sendTimes ?? [])
        .filter(t => Number.isFinite(t) && t >= 0 && t < 24 * 60);
    const unique = Array.from(new Set(times)).sort((a, b) => a - b);
    // Un rapport sans heure d'envoi n'enverrait jamais : 9h par défaut, plutôt
    // que de renvoyer null et de le rendre silencieusement inerte.
    return unique.length > 0 ? unique : [540];
}

/** Candidats du jour local, pour les rythmes autres qu'horaire. */
function candidatesForDay(schedule: ReportSchedule, p: LocalParts): Date[] {
    return normalizedSendTimes(schedule)
        .map(minutes => zonedTimeToUtc(p.year, p.month, p.day, minutes, schedule.timezone));
}

function nextHourly(schedule: ReportSchedule, after: Date): Date | null {
    const step = Math.max(1, Math.min(23, schedule.intervalHours ?? 1));
    const from = schedule.activeFromMinute ?? 0;
    const until = schedule.activeUntilMinute ?? 24 * 60 - 1;

    // On balaie heure par heure plutôt que d'extrapoler : une bascule d'heure
    // rend l'arithmétique sur les instants fausse, alors que relire les champs
    // locaux à chaque pas reste juste.
    let cursor = new Date(Math.floor(after.getTime() / (60 * 1000)) * 60 * 1000 + 60 * 1000);
    const limit = new Date(after.getTime() + 62 * 24 * 60 * 60 * 1000);

    while (cursor <= limit) {
        const p = getLocalParts(cursor, schedule.timezone);
        const minuteOfDay = p.hour * 60 + p.minute;

        if (isActiveWeekday(schedule, p.weekday) && minuteOfDay >= from && minuteOfDay <= until) {
            // L'ancrage sur l'heure de début garde un pas régulier (toutes les
            // 2h depuis 9h = 9h, 11h, 13h...) au lieu de dériver.
            const hoursSinceStart = (minuteOfDay - from) / 60;
            if (Number.isInteger(hoursSinceStart) && hoursSinceStart % step === 0 && p.minute === from % 60) {
                return cursor;
            }
        }
        cursor = new Date(cursor.getTime() + 60 * 1000);
    }
    return null;
}

function nextDaily(schedule: ReportSchedule, after: Date): Date | null {
    let p = getLocalParts(after, schedule.timezone);

    for (let i = 0; i < 400; i++) {
        if (isActiveWeekday(schedule, p.weekday)) {
            for (const candidate of candidatesForDay(schedule, p)) {
                if (candidate > after) return candidate;
            }
        }
        // Midi pour avancer d'un jour : un pas de 24h depuis minuit retombe
        // sur le même jour local lors d'une bascule d'heure.
        const noon = zonedTimeToUtc(p.year, p.month, p.day, 12 * 60, schedule.timezone);
        p = getLocalParts(new Date(noon.getTime() + 24 * 60 * 60 * 1000), schedule.timezone);
    }
    return null;
}

function nextMonthly(schedule: ReportSchedule, after: Date): Date | null {
    const p0 = getLocalParts(after, schedule.timezone);
    let year = p0.year;
    let month = p0.month;

    for (let i = 0; i < 48; i++) {
        const total = daysInMonth(year, month);
        const wanted = schedule.dayOfMonth ?? 1;
        // -1 = dernier jour du mois ; un 31 demandé dans un mois court est
        // ramené au dernier jour plutôt que d'être sauté.
        const day = wanted === -1 ? total : Math.min(Math.max(1, wanted), total);

        for (const minutes of normalizedSendTimes(schedule)) {
            const candidate = zonedTimeToUtc(year, month, day, minutes, schedule.timezone);
            if (candidate > after) {
                const cp = getLocalParts(candidate, schedule.timezone);
                if (isActiveWeekday(schedule, cp.weekday)) return candidate;
            }
        }

        month += 1;
        if (month > 12) { month = 1; year += 1; }
    }
    return null;
}

/**
 * Prochaine échéance strictement postérieure à `after`, ou null si le rapport
 * est arrivé à son terme (`endsAt` dépassé) ou si aucune date ne convient.
 */
export function computeNextRunAt(schedule: ReportSchedule, after: Date = new Date()): Date | null {
    // Avant la date de début, la première échéance se cherche à partir de
    // celle-ci et non de maintenant.
    const from = schedule.startsAt && schedule.startsAt > after ? schedule.startsAt : after;

    let next: Date | null;
    switch (schedule.rhythm) {
        case 'HOURLY':
            next = nextHourly(schedule, from);
            break;
        case 'WEEKLY':
        case 'DAILY':
            // WEEKLY est un DAILY restreint par activeWeekdays : les deux
            // rythmes partagent le même parcours, seule l'interface diffère.
            next = nextDaily(schedule, from);
            break;
        case 'MONTHLY':
            next = nextMonthly(schedule, from);
            break;
        default:
            next = null;
    }

    if (next && schedule.endsAt && next > schedule.endsAt) return null;
    return next;
}

/**
 * Borne basse de la fenêtre couverte par l'envoi en cours.
 *
 * En WATERMARK, on repart du dernier envoi réussi pour ne rien laisser passer,
 * mais `windowCapDays` évite qu'un arrêt prolongé produise un rapport massif.
 */
export function computeWindowStart(
    opts: {
        windowMode: 'WATERMARK' | 'FIXED';
        windowCapDays: number;
        lastSentAt?: Date | null;
        rhythm: Rhythm;
    },
    now: Date
): Date {
    const capMs = Math.max(1, opts.windowCapDays) * 24 * 60 * 60 * 1000;
    const floor = new Date(now.getTime() - capMs);

    if (opts.windowMode === 'WATERMARK' && opts.lastSentAt) {
        return opts.lastSentAt > floor ? opts.lastSentAt : floor;
    }

    const fixedMs: Record<Rhythm, number> = {
        HOURLY: 60 * 60 * 1000,
        DAILY: 24 * 60 * 60 * 1000,
        WEEKLY: 7 * 24 * 60 * 60 * 1000,
        MONTHLY: 30 * 24 * 60 * 60 * 1000,
    };
    const start = new Date(now.getTime() - fixedMs[opts.rhythm]);
    return start > floor ? start : floor;
}

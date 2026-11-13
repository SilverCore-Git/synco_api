import { z } from 'zod';

export type Granularity = 'day' | 'week' | 'month';

export interface StatsPeriod {
    from: Date;
    to: Date;
    timezone: string;
    granularity: Granularity;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
const MAX_DAYS = 731;
const DEFAULT_TIMEZONE = 'Europe/Paris';

export const statsQuerySchema = z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    tz: z.string().max(64).optional(),
    /** Portée space ; absent = toute l'organisation. */
    space: z.string().max(64).optional(),
    members: z.string().max(4000).optional(),
    tags: z.string().max(2000).optional(),
});

export type StatsQuery = z.infer<typeof statsQuerySchema>;

/** Liste « a,b,c » d'identifiants, dédoublonnée et bornée. */
export function parseIdList(raw: string | undefined, max = 100): string[] {
    if (!raw) return [];
    return [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))].slice(0, max);
}

function isValidTimezone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** Tranche d'affichage : au jour jusqu'à un mois, à la semaine jusqu'à six mois, au mois au-delà. */
export function granularityFor(days: number): Granularity {
    if (days <= 31) return 'day';
    if (days <= 186) return 'week';
    return 'month';
}

/**
 * Période demandée → période utilisable : 30 derniers jours par défaut,
 * bornes remises dans l'ordre, deux ans au plus, fuseau invalide remplacé.
 */
export function resolvePeriod(query: Pick<StatsQuery, 'from' | 'to' | 'tz'>, now = new Date()): StatsPeriod {
    let to = query.to ? new Date(query.to) : now;
    let from = query.from ? new Date(query.from) : new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
    if (from.getTime() > to.getTime()) [from, to] = [to, from];
    if (to.getTime() > now.getTime()) to = now;
    if (from.getTime() > to.getTime()) from = new Date(to.getTime() - DEFAULT_DAYS * DAY_MS);
    if (to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) from = new Date(to.getTime() - MAX_DAYS * DAY_MS);

    const timezone = query.tz && isValidTimezone(query.tz) ? query.tz : DEFAULT_TIMEZONE;
    const days = Math.max(1, Math.ceil((to.getTime() - from.getTime()) / DAY_MS));
    return { from, to, timezone, granularity: granularityFor(days) };
}

/** Période de même durée juste avant celle-ci (comparaison « vs période précédente »). */
export function previousPeriod(period: StatsPeriod): { from: Date; to: Date } {
    const span = period.to.getTime() - period.from.getTime();
    return { from: new Date(period.from.getTime() - span), to: new Date(period.from.getTime()) };
}

export function inRange(date: Date | null | undefined, range: { from: Date; to: Date }): date is Date {
    return !!date && date.getTime() >= range.from.getTime() && date.getTime() <= range.to.getTime();
}

const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export interface LocalParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    /** 1 = lundi … 7 = dimanche */
    weekday: number;
}

/**
 * Lecture des dates dans un fuseau, avec un formateur réutilisé : en créer un
 * par appel coûterait plusieurs secondes sur un gros espace.
 */
export function localPartsReader(timezone: string): (date: Date) => LocalParts {
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', weekday: 'short', hour12: false,
    });
    return (date: Date) => {
        const parts: Record<string, string> = {};
        for (const { type, value } of fmt.formatToParts(date)) parts[type] = value;
        return {
            year: Number(parts.year),
            month: Number(parts.month),
            day: Number(parts.day),
            hour: Number(parts.hour) % 24,
            weekday: WEEKDAY[parts.weekday ?? 'Mon'] ?? 1,
        };
    };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Clé de tranche : « 2026-11-09 » (jour, ou lundi de la semaine) ou « 2026-11 » (mois). */
export function bucketKeyFn(period: StatsPeriod): (date: Date) => string {
    const read = localPartsReader(period.timezone);
    return (date: Date) => {
        const p = read(date);
        if (period.granularity === 'month') return `${p.year}-${pad(p.month)}`;
        if (period.granularity === 'day') return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
        const monday = new Date(Date.UTC(p.year, p.month - 1, p.day) - (p.weekday - 1) * DAY_MS);
        return `${monday.getUTCFullYear()}-${pad(monday.getUTCMonth() + 1)}-${pad(monday.getUTCDate())}`;
    };
}

/** Toutes les tranches de la période, dans l'ordre. */
export function bucketKeys(period: StatsPeriod): string[] {
    const key = bucketKeyFn(period);
    const keys: string[] = [];
    // Pas de six heures : aucune journée sautée, même lors d'un changement d'heure.
    const step = 6 * 60 * 60 * 1000;
    for (let t = period.from.getTime(); t <= period.to.getTime(); t += step) {
        const k = key(new Date(t));
        if (keys[keys.length - 1] !== k) keys.push(k);
    }
    const last = key(period.to);
    if (keys[keys.length - 1] !== last) keys.push(last);
    return keys;
}

/** Médiane et 90e centile (interpolation linéaire), null sans échantillon. */
export function percentiles(values: number[]): { median: number | null; p90: number | null } {
    if (values.length === 0) return { median: null, p90: null };
    const sorted = [...values].sort((a, b) => a - b);
    const at = (q: number) => {
        const pos = (sorted.length - 1) * q;
        const lo = Math.floor(pos);
        const hi = Math.ceil(pos);
        return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
    };
    return { median: at(0.5), p90: at(0.9) };
}

import type { RRule as IcsRRule } from 'node-ical';
import type { RecurrenceRule } from './recurrence.js';

/**
 * Correspondance entre le `recurrenceRule` JSON de Synco (FREQ/INTERVAL/UNTIL/
 * COUNT uniquement — voir recurrence.ts) et la RRULE d'un VEVENT tel
 * qu'exposé par node-ical (`event.rrule`, un wrapper de compatibilité autour
 * de rrule-temporal — voir `.options`/`.origOptions`, tous deux équivalents
 * pour ce wrapper).
 *
 * Même politique que googleRRuleMapper.ts : on ne mappe que le sous-ensemble
 * que Synco sait représenter, et on renvoie `null` (import en occurrence
 * isolée) dès qu'une clause plus riche (BYDAY, BYMONTHDAY, RDATE, EXDATE...)
 * rendrait une approximation silencieusement fausse.
 */

// Ces clés viennent des options communes à tout rrule-temporal (dtstart
// structurel, wkst/tzid sans effet tant qu'aucune clause BYxxx n'est
// utilisée, réglages moteur qui n'apparaissent jamais dans une vraie ligne
// RRULE) — aucune ne change la sémantique FREQ/INTERVAL/UNTIL/COUNT.
const IGNORABLE_KEYS = new Set([
    'dtstart', 'wkst', 'tzid', 'temporal', 'maxIterations', 'maxCandidateEvaluations',
    'includeDtstart', 'strict', 'rscale', 'skip', 'cache'
]);

const SUPPORTED_FREQ = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);

export function mapIcsRecurrenceToSynco(rrule: IcsRRule | undefined, hasExdate: boolean): RecurrenceRule | null {
    if (!rrule) return null;
    // EXDATE n'a pas d'équivalent dans le modèle Synco (FREQ/INTERVAL/UNTIL/
    // COUNT seuls) : l'ignorer ferait apparaître des occurrences fantômes que
    // la source avait explicitement exclues — pire que refuser l'import de la
    // récurrence entièrement (l'événement racine reste importé en occurrence
    // isolée, voir icsSyncService.ts).
    if (hasExdate) return null;

    let options: Record<string, unknown>;
    try {
        options = rrule.options as Record<string, unknown>;
    } catch {
        return null;
    }
    if (!options) return null;

    for (const key of Object.keys(options)) {
        if (IGNORABLE_KEYS.has(key)) continue;
        if (key === 'freq' || key === 'interval' || key === 'count' || key === 'until') continue;
        const value = options[key];
        if (value === undefined || value === null) continue;
        if (Array.isArray(value) && value.length === 0) continue;
        // Toute autre clause présente et non vide (byDay/byweekday, byMonth,
        // byMonthDay, byYearDay, byWeekNo, bySetPos, rDate, exDate...) sort du
        // modèle Synco v1.
        return null;
    }

    const freq = options.freq;
    if (typeof freq !== 'string' || !SUPPORTED_FREQ.has(freq)) return null;

    const intervalRaw = options.interval;
    const interval = typeof intervalRaw === 'number' && Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : 1;

    const rule: RecurrenceRule = { freq: freq as RecurrenceRule['freq'], interval };

    const until = options.until;
    if (until instanceof Date && !Number.isNaN(until.getTime())) {
        rule.until = until.toISOString();
    }

    const count = options.count;
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
        rule.count = count;
    }

    return rule;
}

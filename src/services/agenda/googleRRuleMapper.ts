import type { RecurrenceRule } from './recurrence.js';

/**
 * Correspondance entre le `recurrenceRule` JSON de Synco (FREQ/INTERVAL/UNTIL/
 * COUNT uniquement — voir recurrence.ts) et une ligne RRULE RFC 5545 telle
 * qu'exposée par l'API Google Calendar (`event.recurrence`).
 *
 * Limitation v1 assumée : seule la première ligne `RRULE:` est prise en
 * compte, sans BYDAY/BYMONTHDAY/RDATE/multi-règles — un événement Google plus
 * complexe que ça est importé comme occurrence unique (voir
 * `mapGoogleRecurrenceToSynco` qui renvoie `null` dans ce cas), jamais planté
 * ni tronqué silencieusement en une règle fausse.
 */

function formatUntilUTC(iso: string): string {
    // RFC 5545 veut soit une date locale (YYYYMMDD), soit un instant UTC en
    // forme "YYYYMMDDTHHMMSSZ" — Synco stocke `until` en ISO 8601, donc UTC.
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, '0');
    return (
        `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
        `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
    );
}

export function mapSyncoRecurrenceToGoogle(rule: RecurrenceRule | null): string[] | undefined {
    if (!rule) return undefined;

    const parts = [`FREQ=${rule.freq}`, `INTERVAL=${rule.interval}`];
    if (rule.until) parts.push(`UNTIL=${formatUntilUTC(rule.until)}`);
    if (rule.count) parts.push(`COUNT=${rule.count}`);

    return [`RRULE:${parts.join(';')}`];
}

export function mapGoogleRecurrenceToSynco(recurrence: string[] | undefined | null): RecurrenceRule | null {
    if (!recurrence || recurrence.length === 0) return null;

    const rruleLine = recurrence.find(l => l.startsWith('RRULE:'));
    if (!rruleLine || recurrence.some(l => l.startsWith('RDATE:') || l.startsWith('EXRULE:'))) {
        // RDATE/EXRULE ou plusieurs règles : hors du modèle Synco v1 — on
        // refuse plutôt que d'approximer silencieusement une règle fausse.
        return null;
    }

    const fields = new Map(
        rruleLine
            .slice('RRULE:'.length)
            .split(';')
            .map(p => p.split('=') as [string, string])
    );

    // BYDAY/BYMONTHDAY/etc. rendraient la règle inexprimable dans le modèle
    // Synco (FREQ/INTERVAL/UNTIL/COUNT seuls) — mêmes raisons que ci-dessus.
    const supportedKeys = new Set(['FREQ', 'INTERVAL', 'UNTIL', 'COUNT']);
    if ([...fields.keys()].some(k => !supportedKeys.has(k))) return null;

    const freq = fields.get('FREQ');
    if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') return null;

    const interval = fields.has('INTERVAL') ? parseInt(fields.get('INTERVAL')!, 10) : 1;
    if (!Number.isFinite(interval) || interval <= 0) return null;

    const rule: RecurrenceRule = { freq, interval };

    const until = fields.get('UNTIL');
    if (until) {
        // Formats RFC 5545 possibles : YYYYMMDD ou YYYYMMDDTHHMMSSZ.
        const m = until.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/);
        if (!m) return null;
        const [, y, mo, da, h = '00', mi = '00', se = '00'] = m;
        rule.until = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(da), Number(h), Number(mi), Number(se))).toISOString();
    }

    const count = fields.get('COUNT');
    if (count) {
        const n = parseInt(count, 10);
        if (!Number.isFinite(n) || n <= 0) return null;
        rule.count = n;
    }

    return rule;
}

import { describe, test, expect } from 'bun:test';
import { computeNextRunAt, computeWindowStart, getLocalParts, zonedTimeToUtc, type ReportSchedule } from './schedule.js';

// Les instants attendus ont été calculés indépendamment (zoneinfo Python) pour
// ne pas valider le moteur avec sa propre arithmétique. Europe/Paris bascule
// CEST -> CET le 25/10/2026 à 3h du matin : une échéance à 8h30 vaut donc
// 06:30Z la veille et 07:30Z le jour même.

const PARIS = 'Europe/Paris';

function schedule(overrides: Partial<ReportSchedule>): ReportSchedule {
    return {
        rhythm: 'DAILY',
        sendTimes: [510], // 8h30
        activeWeekdays: [],
        timezone: PARIS,
        ...overrides,
    };
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

describe('getLocalParts', () => {
    test('lit les champs locaux, pas UTC', () => {
        // 06:30Z = 8h30 heure de Paris en été.
        const p = getLocalParts(new Date('2026-09-29T06:30:00Z'), PARIS);
        expect([p.year, p.month, p.day, p.hour, p.minute]).toEqual([2026, 9, 29, 8, 30]);
    });

    test('lundi vaut 1, dimanche vaut 7', () => {
        expect(getLocalParts(new Date('2026-09-28T10:00:00Z'), PARIS).weekday).toBe(1);
        expect(getLocalParts(new Date('2026-10-04T10:00:00Z'), PARIS).weekday).toBe(7);
    });
});

describe('zonedTimeToUtc', () => {
    test('heure d\'été', () => {
        expect(iso(zonedTimeToUtc(2026, 9, 29, 510, PARIS))).toBe('2026-09-29T06:30:00.000Z');
    });

    test('heure d\'hiver', () => {
        expect(iso(zonedTimeToUtc(2026, 10, 26, 510, PARIS))).toBe('2026-10-26T07:30:00.000Z');
    });

    test('heure murale inexistante : avance au lieu de reculer', () => {
        // 29/03/2026, les horloges sautent de 2h à 3h — 2h30 n'existe pas.
        const result = zonedTimeToUtc(2026, 3, 29, 150, PARIS);
        const p = getLocalParts(result, PARIS);
        expect(p.day).toBe(29);
        expect(p.hour).toBeGreaterThanOrEqual(3);
    });
});

describe('computeNextRunAt — quotidien', () => {
    test('prochaine occurrence le lendemain', () => {
        const next = computeNextRunAt(schedule({}), new Date('2026-09-28T10:00:00Z'));
        expect(iso(next)).toBe('2026-09-29T06:30:00.000Z');
    });

    test('même jour si l\'heure n\'est pas encore passée', () => {
        const next = computeNextRunAt(schedule({}), new Date('2026-09-28T04:00:00Z'));
        expect(iso(next)).toBe('2026-09-28T06:30:00.000Z');
    });

    test('garde 8h30 locales de part et d\'autre de la bascule d\'automne', () => {
        const veille = computeNextRunAt(schedule({}), new Date('2026-10-24T12:00:00Z'));
        expect(iso(veille)).toBe('2026-10-25T07:30:00.000Z');

        const apres = computeNextRunAt(schedule({}), new Date('2026-10-25T12:00:00Z'));
        expect(iso(apres)).toBe('2026-10-26T07:30:00.000Z');
    });

    test('plusieurs envois par jour, pris dans l\'ordre', () => {
        const deux = schedule({ sendTimes: [1080, 510] }); // volontairement non trié
        const premier = computeNextRunAt(deux, new Date('2026-09-29T04:00:00Z'));
        expect(iso(premier)).toBe('2026-09-29T06:30:00.000Z');

        const second = computeNextRunAt(deux, new Date('2026-09-29T06:30:00Z'));
        expect(iso(second)).toBe('2026-09-29T16:00:00.000Z');
    });

    test('sans heure d\'envoi, retombe sur 9h plutôt que de rester inerte', () => {
        const next = computeNextRunAt(schedule({ sendTimes: [] }), new Date('2026-09-28T10:00:00Z'));
        expect(iso(next)).toBe('2026-09-29T07:00:00.000Z');
    });
});

describe('computeNextRunAt — hebdomadaire', () => {
    test('saute au prochain jour actif', () => {
        // 28/09/2026 est un lundi ; prochain vendredi = 02/10.
        const vendredi = schedule({ rhythm: 'WEEKLY', activeWeekdays: [5] });
        const next = computeNextRunAt(vendredi, new Date('2026-09-28T10:00:00Z'));
        expect(iso(next)).toBe('2026-10-02T06:30:00.000Z');
    });

    test('jours ouvrés : depuis un vendredi soir, repart au lundi', () => {
        const ouvres = schedule({ activeWeekdays: [1, 2, 3, 4, 5] });
        const next = computeNextRunAt(ouvres, new Date('2026-10-02T18:00:00Z'));
        expect(iso(next)).toBe('2026-10-05T06:30:00.000Z');
    });
});

describe('computeNextRunAt — mensuel', () => {
    test('quantième fixe', () => {
        const m = schedule({ rhythm: 'MONTHLY', dayOfMonth: 15 });
        const next = computeNextRunAt(m, new Date('2026-09-28T10:00:00Z'));
        expect(iso(next)).toBe('2026-10-15T06:30:00.000Z');
    });

    test('le 31 demandé est ramené au dernier jour d\'un mois court', () => {
        const m = schedule({ rhythm: 'MONTHLY', dayOfMonth: 31 });
        const next = computeNextRunAt(m, new Date('2026-04-02T10:00:00Z'));
        expect(iso(next)).toBe('2026-04-30T06:30:00.000Z');
    });

    test('-1 vaut dernier jour du mois, année bissextile comprise', () => {
        const m = schedule({ rhythm: 'MONTHLY', dayOfMonth: -1 });
        const next = computeNextRunAt(m, new Date('2028-02-01T10:00:00Z'));
        expect(iso(next)).toBe('2028-02-29T07:30:00.000Z');
    });
});

describe('computeNextRunAt — horaire', () => {
    test('pas régulier ancré sur l\'heure de début', () => {
        const h = schedule({
            rhythm: 'HOURLY', intervalHours: 2,
            activeFromMinute: 9 * 60, activeUntilMinute: 19 * 60,
        });
        // 10:00Z = 12h00 locales ; le pas suivant est 13h locales.
        const next = computeNextRunAt(h, new Date('2026-09-28T10:00:00Z'));
        expect(iso(next)).toBe('2026-09-28T11:00:00.000Z');
    });

    test('hors plage, reprend au début de la plage suivante', () => {
        const h = schedule({
            rhythm: 'HOURLY', intervalHours: 2,
            activeFromMinute: 9 * 60, activeUntilMinute: 19 * 60,
        });
        // 21:00Z = 23h locales, après la fin de plage.
        const next = computeNextRunAt(h, new Date('2026-09-28T21:00:00Z'));
        expect(iso(next)).toBe('2026-09-29T07:00:00.000Z');
    });
});

describe('computeNextRunAt — bornes', () => {
    test('null passé endsAt', () => {
        const s = schedule({ endsAt: new Date('2026-09-28T23:59:00Z') });
        expect(computeNextRunAt(s, new Date('2026-09-29T10:00:00Z'))).toBeNull();
    });

    test('startsAt futur : première échéance après cette date', () => {
        const s = schedule({ startsAt: new Date('2026-12-01T00:00:00Z') });
        const next = computeNextRunAt(s, new Date('2026-09-28T10:00:00Z'));
        expect(iso(next)).toBe('2026-12-01T07:30:00.000Z');
    });
});

describe('computeWindowStart', () => {
    const now = new Date('2026-09-28T10:00:00Z');

    test('filigrane : repart du dernier envoi', () => {
        const start = computeWindowStart({
            windowMode: 'WATERMARK', windowCapDays: 7,
            lastSentAt: new Date('2026-09-27T08:30:00Z'), rhythm: 'DAILY',
        }, now);
        expect(iso(start)).toBe('2026-09-27T08:30:00.000Z');
    });

    test('filigrane plafonné après un long arrêt', () => {
        const start = computeWindowStart({
            windowMode: 'WATERMARK', windowCapDays: 7,
            lastSentAt: new Date('2026-01-01T00:00:00Z'), rhythm: 'DAILY',
        }, now);
        expect(iso(start)).toBe('2026-09-21T10:00:00.000Z');
    });

    test('premier envoi sans filigrane : retombe sur la durée du rythme', () => {
        const start = computeWindowStart({
            windowMode: 'WATERMARK', windowCapDays: 7, lastSentAt: null, rhythm: 'DAILY',
        }, now);
        expect(iso(start)).toBe('2026-09-27T10:00:00.000Z');
    });

    test('fenêtre fixe : ignore le filigrane', () => {
        const start = computeWindowStart({
            windowMode: 'FIXED', windowCapDays: 7,
            lastSentAt: new Date('2026-09-20T00:00:00Z'), rhythm: 'WEEKLY',
        }, now);
        expect(iso(start)).toBe('2026-09-21T10:00:00.000Z');
    });
});

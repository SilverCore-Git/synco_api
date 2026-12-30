import { afterEach, describe, expect, test } from 'bun:test';
import { MIGRATION_GRACE_MS, migrationSchedule } from './e2eeMigration.js';

const OPEN = '2027-03-01T08:00:00.000Z';
const at = Date.parse(OPEN);
const saved = { v5: process.env.E2EE_V5, opens: process.env.E2EE_V5_MIGRATION_OPENS_AT };
const set = (v5?: string, opens?: string) => {
  if (v5 === undefined) delete process.env.E2EE_V5; else process.env.E2EE_V5 = v5;
  if (opens === undefined) delete process.env.E2EE_V5_MIGRATION_OPENS_AT; else process.env.E2EE_V5_MIGRATION_OPENS_AT = opens;
};
afterEach(() => set(saved.v5, saved.opens));

describe('calendrier de la migration (D46)', () => {
  const closed = { open: false, opensAt: null, deadline: null, deadlinePassed: false };

  test('sans date, date illisible ou v5 coupée : fermée, sans échéance', () => {
    set('on'); expect(migrationSchedule(at)).toEqual(closed);
    for (const bad of ['bientôt', '1', '2027']) { set('on', bad); expect(migrationSchedule(at)).toEqual(closed); }
    set(undefined, OPEN); expect(migrationSchedule(at)).toEqual(closed);
  });

  test('avant, à l\'ouverture, puis à l\'échéance des 30 jours', () => {
    set('on', OPEN);
    expect(migrationSchedule(at - 1)).toMatchObject({ open: false, opensAt: OPEN, deadlinePassed: false });
    expect(migrationSchedule(at)).toMatchObject({ open: true, deadline: '2027-03-31T08:00:00.000Z', deadlinePassed: false });
    expect(migrationSchedule(at + MIGRATION_GRACE_MS - 1).deadlinePassed).toBe(false);
    expect(migrationSchedule(at + MIGRATION_GRACE_MS).deadlinePassed).toBe(true);
  });
});

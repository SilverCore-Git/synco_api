import { beforeEach, describe, expect, test } from 'bun:test';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx } from '../services/aiRuntime/conversationResult.js';
import type { BuiltEmail } from '../services/emailBuilder.js';
import { DAY_MS } from './purgeEngine.js';
import { PURGE_TASKS } from './purgeTasks.js';
import { SIZE_JOB_ID } from './overview.js';
import { runDailyMaintenance } from './privacyMaintenance.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import type { SizeSource } from './sizeSnapshots.js';

let fake: FakeDb;
let sent: Array<{ to: string; mail: BuiltEmail }>;
const messenger: PrivacyMessenger = { async notify() {}, async email(to, mail) { sent.push({ to, mail }); return true; } };
const source: SizeSource = { count: async () => 3, sample: async () => [{ a: 'xxxx' }], oldest: async () => null };

async function run(holder = 'h1') {
    const { deps } = makeTestDeps(fake);
    return runDailyMaintenance({ svc: await makeCtx(deps), tasks: PURGE_TASKS, source, messenger, holder, rand: () => 0 });
}

beforeEach(() => {
    fake = new FakeDb();
    sent = [];
    fake.seed('user', { id: SUPER_ADMIN_ID, email: 'super@example.org', name: 'Super' });
});

describe('entretien quotidien du tableau de bord', () => {
    test('mesure la taille, mémorise l\'arriéré, trace le succès ; pas d\'e-mail sans alerte', async () => {
        fake.seed('privacyJobRun', { jobId: 'notifications', lastSuccessAt: fake.now(), backlog: 7 });
        expect(await run()).toBe('ran');
        expect(fake.rows('privacySizeSnapshot').length).toBeGreaterThan(30);
        expect(fake.rows('privacyJobRun').find((row) => row.jobId === 'notifications')?.backlogDayAgo).toBe(7);
        expect(fake.rows('privacyJobRun').find((row) => row.jobId === SIZE_JOB_ID)).toMatchObject({ leaseHolder: null, consecutiveFailures: 0, lastErrorCode: null });
        expect(sent).toEqual([]);
    });

    test('au plus un passage (et un e-mail) par jour', async () => {
        fake.seed('privacyRequest', { id: 'late', type: 'ACCESS', channel: 'APP', status: 'IN_PROGRESS', dueAt: new Date(fake.now().getTime() - DAY_MS) });
        expect(await run()).toBe('ran');
        expect(sent).toHaveLength(1);
        expect(sent[0]!.to).toBe('super@example.org');
        expect(sent[0]!.mail.html).toContain('<table');
        expect(sent[0]!.mail.text).toContain('R-');
        expect(await run('h2')).toBe('not_due');
        fake.advance(22 * 3_600_000);
        expect(await run('h2')).toBe('not_due');
        fake.advance(2 * 3_600_000);
        expect(await run('h2')).toBe('ran');
        expect(sent).toHaveLength(2);
    });

    test('le récapitulatif ne contient aucune donnée de personne', async () => {
        fake.seed('privacyRequest', { id: 'late', type: 'ACCESS', channel: 'APP', status: 'IN_PROGRESS', dueAt: new Date(fake.now().getTime() - DAY_MS), subjectUserId: 'alice-secret', contactEmail: 'alice-secret@example.org' });
        await run();
        expect(sent[0]!.mail.html + sent[0]!.mail.text).not.toContain('alice');
    });

    test('un bail pris par une autre instance : rien n\'est fait', async () => {
        fake.seed('privacyJobRun', { jobId: SIZE_JOB_ID, leaseHolder: 'autre', leaseUntil: new Date(fake.now().getTime() + 10 * 60_000) });
        expect(await run()).toBe('busy');
        expect(fake.rows('privacySizeSnapshot')).toEqual([]);
    });

    test('une mesure partielle est signalée par un code, pas par un message', async () => {
        const flaky: SizeSource = { ...source, count: async (model) => { if (model === 'Notification') throw new Error('valeur-personnelle'); return 1; } };
        const { deps } = makeTestDeps(fake);
        const outcome = await runDailyMaintenance({ svc: await makeCtx(deps), tasks: PURGE_TASKS, source: flaky, messenger, holder: 'h1', rand: () => 0 });
        expect(outcome).toBe('ran');
        const row = fake.rows('privacyJobRun').find((candidate) => candidate.jobId === SIZE_JOB_ID);
        expect(row?.lastErrorCode).toBe('partial_measure');
        expect(JSON.stringify(row)).not.toContain('valeur');
    });
});

import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { DAY_MS } from './purgeEngine.js';
import { PURGE_TASKS } from './purgeTasks.js';
import { SIZE_JOB_ID, allAlerts, buildOverview, jobAlerts, listJobs, requestAlerts } from './overview.js';
import { ORG_SCAN_PAGE, clearOrgSearchCache, searchOrgs } from './orgSearch.js';
import { runSizeSnapshot, theoreticalFieldBytes, theoreticalRowBytes, type SizeSource } from './sizeSnapshots.js';

let fake: FakeDb;
beforeEach(() => {
    fake = new FakeDb();
    clearOrgSearchCache();
});
const db = () => fake.asDb();
const ago = (days: number): Date => new Date(fake.now().getTime() - days * DAY_MS);

describe('taille estimée (sans lire aucune valeur)', () => {
    test('taille théorique par type de colonne, champ chiffré plus long, liste × 4', () => {
        const base = { name: 'x', kind: 'scalar', isList: false, isId: false, encrypted: false, longText: false };
        expect(theoreticalFieldBytes({ ...base, type: 'Int' })).toBe(4);
        expect(theoreticalFieldBytes({ ...base, type: 'DateTime' })).toBe(8);
        expect(theoreticalFieldBytes({ ...base, type: 'Boolean' })).toBe(1);
        expect(theoreticalFieldBytes({ ...base, type: 'String' })).toBe(48);
        expect(theoreticalFieldBytes({ ...base, type: 'String', name: 'userId' })).toBe(36);
        expect(theoreticalFieldBytes({ ...base, type: 'String', longText: true })).toBe(400);
        expect(theoreticalFieldBytes({ ...base, type: 'String', encrypted: true })).toBe(120);
        expect(theoreticalFieldBytes({ ...base, type: 'String', isList: true })).toBe(192);
        expect(theoreticalRowBytes('Notification')).toBeGreaterThan(theoreticalRowBytes('DeletedSubject'));
    });

    test('un instantané par type en base : count × taille théorique, ancre la plus ancienne ; AUCUNE ligne lue ; un échec ne bloque pas les autres', async () => {
        const reads: string[] = [];
        const source: SizeSource = {
            count: async (model) => { reads.push(`count:${model}`); if (model === 'Message') throw new Error('secret=valeur'); return model === 'Notification' ? 2 : 0; },
            oldest: async (model) => { reads.push(`oldest:${model}`); return model === 'Notification' ? ago(5) : null; },
        };
        const report = await runSizeSnapshot(db(), source, fake.now());
        expect(report.failed.length).toBeGreaterThan(0);
        expect(JSON.stringify(report)).not.toContain('secret');
        const notifications = fake.rows('privacySizeSnapshot').find((row) => row.dataTypeId === 'notifications');
        expect(notifications).toMatchObject({ rows: 2, avgRowBytes: theoreticalRowBytes('Notification'), estimatedBytes: BigInt(2 * theoreticalRowBytes('Notification')) });
        expect((notifications?.oldestAt as Date).getTime()).toBe(ago(5).getTime());
        // La source n'expose ni échantillon ni lecture de ligne : seulement count et oldest.
        expect(reads.every((read) => read.startsWith('count:') || read.startsWith('oldest:'))).toBe(true);
        expect(Object.keys(source).sort()).toEqual(['count', 'oldest']);
    });
});

describe("agrégats", () => {
    test('global : dernière mesure, prochaine suppression = plus ancien + durée ; fichiers exacts', async () => {
        fake.seed('privacySizeSnapshot', { dataTypeId: 'notifications', rows: 10, avgRowBytes: 100, estimatedBytes: 1000n, oldestAt: ago(30), measuredAt: ago(1) });
        fake.seed('privacySizeSnapshot', { dataTypeId: 'notifications', rows: 1, avgRowBytes: 1, estimatedBytes: 1n, oldestAt: ago(1), measuredAt: ago(2) });
        fake.seed('storedFile', { id: 'f1', size: 500n, ownerId: 'u', orgId: 'o1' });
        fake.seed('storedFile', { id: 'f2', size: 700n, ownerId: 'u', orgId: 'o2' });
        const overview = await buildOverview(db(), null);
        const item = overview.items.find((candidate) => candidate.dataTypeId === 'notifications');
        expect(item).toMatchObject({ rows: 10, estimatedBytes: 1000, effectiveDays: 35 });
        expect(item?.nextDeletionAt).toBe(new Date(ago(30).getTime() + 35 * DAY_MS).toISOString());
        expect(overview.totals.fileBytes).toBe(1200);
        const perOrg = await buildOverview(db(), 'o1');
        expect(perOrg.totals.fileBytes).toBe(500);
    });

    test('aucune mesure : valeurs nulles, pas d\'erreur', async () => {
        const overview = await buildOverview(db(), null);
        expect(overview.measuredAt).toBeNull();
        expect(overview.items.length).toBeGreaterThan(50);
    });
});

describe('surveillance et alertes', () => {
    const job = (jobId: string, data: Record<string, unknown>): void => {
        fake.seed('privacyJobRun', { jobId, ...data });
    };

    test('liste des tâches avec leur dernier passage', async () => {
        job('notifications', { lastSuccessAt: ago(0), lastDeleted: 7, backlog: 2 });
        const jobs = await listJobs(db(), PURGE_TASKS, fake.now());
        expect(jobs.find((entry) => entry.jobId === 'notifications')).toMatchObject({ lastDeleted: 7, backlog: 2, running: false });
        expect(jobs.some((entry) => entry.jobId === SIZE_JOB_ID)).toBe(true);
        expect(jobs.length).toBe(PURGE_TASKS.length + 1);
    });

    test('alertes : aucun succès depuis 3 intervalles, 3 échecs de suite, arriéré qui augmente', async () => {
        const HOUR = 3_600_000;
        job('notifications', { lastSuccessAt: new Date(fake.now().getTime() - 4 * HOUR) });
        job('webhook.inbound', { lastSuccessAt: new Date(fake.now().getTime() - 2 * HOUR) });
        job('push.staleTokens', { lastSuccessAt: ago(0), consecutiveFailures: 3 });
        job('org.expiredInvites', { lastSuccessAt: ago(0), consecutiveFailures: 2 });
        job('content.taskEvents', { lastSuccessAt: ago(0), backlog: 50, backlogDayAgo: 10 });
        job('calendar.closedGrants', { lastSuccessAt: ago(0), backlog: 5, backlogDayAgo: 10 });
        job('inconnue', { consecutiveFailures: 9 });
        const alerts = await jobAlerts(db(), PURGE_TASKS, fake.now());
        expect(alerts.map((alert) => `${alert.code}:${alert.jobId}`).sort()).toEqual([
            'backlog_growing:content.taskEvents',
            'consecutive_failures:push.staleTokens',
            'no_success:notifications',
        ]);
    });

    test("demandes : retard, J-2 et J-7 (échéance prolongée prise en compte), jamais de personne", async () => {
        const req = (id: string, due: number, extra: Record<string, unknown> = {}) =>
            fake.seed('privacyRequest', { id, type: 'ACCESS', channel: 'APP', status: 'IN_PROGRESS', dueAt: new Date(fake.now().getTime() + due * DAY_MS), subjectUserId: 'secret-user', ...extra });
        req('late', -1);
        req('d2', 1.5);
        req('d7', 5);
        req('far', 20);
        req('extended', -3, { extendedDueAt: new Date(fake.now().getTime() + 40 * DAY_MS) });
        req('done', -10, { status: 'DONE' });
        const alerts = await requestAlerts(db(), fake.now());
        expect(alerts.map((alert) => alert.code).sort()).toEqual(['request_due_2d', 'request_due_7d', 'request_late']);
        expect(JSON.stringify(alerts)).not.toContain('secret-user');
        expect(alerts.every((alert) => /^R-\d+$/.test(alert.request ?? ''))).toBe(true);
        expect((await allAlerts(db(), PURGE_TASKS, fake.now())).length).toBe(3);
    });
});

describe("liste d'orgs cherchable", () => {
    const orgs = (n: number, name = (i: number) => `Org ${i}`): void => {
        for (let i = 0; i < n; i++) fake.seed('organization', { id: `o${String(i).padStart(5, '0')}`, ownerId: 'x', name: name(i) });
    };

    test('filtre en mémoire, sans accent ni casse', async () => {
        orgs(3, (i) => ['Société Générale', 'Acme', 'ÉCOLE Générale'][i]!);
        const result = await searchOrgs(db(), 'generale', undefined, fake.now());
        expect(result.items.map((item) => item.name)).toEqual(['Société Générale', 'ÉCOLE Générale']);
        expect(result.nextCursor).toBeNull();
    });

    test('plus de 20 résultats : pagination par curseur, rien n\'est perdu ni doublé', async () => {
        orgs(55);
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; i < 10; i++) {
            const page = await searchOrgs(db(), 'org', cursor, fake.now());
            seen.push(...page.items.map((item) => item.id));
            if (!page.nextCursor) break;
            cursor = page.nextCursor;
        }
        expect(seen.length).toBe(55);
        expect(new Set(seen).size).toBe(55);
    });

    test('lit par pages de 500, au plus 4 pages par appel, puis donne un curseur', async () => {
        orgs(ORG_SCAN_PAGE * 4 + 10, () => 'zzz');
        const page = await searchOrgs(db(), 'introuvable', undefined, fake.now());
        expect(page.items).toEqual([]);
        expect(page.nextCursor).not.toBeNull();
    });

    test('résultat gardé 5 minutes', async () => {
        orgs(1);
        await searchOrgs(db(), 'org', undefined, fake.now());
        fake.seed('organization', { id: 'o99999', ownerId: 'x', name: 'Org nouvelle' });
        expect((await searchOrgs(db(), 'org', undefined, new Date(fake.now().getTime() + 60_000))).items.length).toBe(1);
        expect((await searchOrgs(db(), 'org', undefined, new Date(fake.now().getTime() + 6 * 60_000))).items.length).toBe(2);
    });
});

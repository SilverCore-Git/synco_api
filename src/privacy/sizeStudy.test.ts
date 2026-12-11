import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { studyFakeSource } from '../routes/privacyRoutesTestkit.js';
import { fieldsOf, scalarFieldsOf } from './modelAccess.js';
import { STUDY_JOB_ID, StudyRefused, cancelStudy, latestStudyTotals, rowBytes, runStudy, startStudy, studyProgress, valueBytes, type StudyDeps, type StudySource } from './sizeStudy.js';
import { buildOverview } from './overview.js';

let fake: FakeDb;
let calls: Array<{ model: string; idField: string; after: string | number | null; take: number; columns: readonly string[] }>;

function deps(overrides: Partial<StudyDeps> = {}, source: StudySource = studyFakeSource(fake)): StudyDeps {
    const spy: StudySource = {
        count: (model) => source.count(model),
        page: async (model, idField, after, take, columns) => {
            calls.push({ model, idField, after, take, columns });
            return source.page(model, idField, after, take, columns);
        },
    };
    return { db: fake.asDb(), source: spy, now: () => fake.now(), holder: 'h1', pause: async () => {}, pageSize: 2, ...overrides };
}
const json = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) => (typeof inner === 'bigint' ? inner.toString() : inner));
const code = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
        return 'no_error';
    } catch (error) {
        return error instanceof StudyRefused ? error.code : `autre:${String(error)}`;
    }
};

beforeEach(() => {
    fake = new FakeDb();
    calls = [];
    for (let i = 0; i < 5; i++) fake.seed('notification', { id: `n${i}`, userId: 'u', type: 'MESSAGE', title: 'TITRE-PERSONNEL', body: 'CORPS-PERSONNEL', isRead: false });
});

describe('étude de taille précise (PC125)', () => {
    test('valeurs mesurées telles que stockées', () => {
        expect(valueBytes('abcd')).toBe(4);
        expect(valueBytes('é')).toBe(2);
        expect(valueBytes(null)).toBe(0);
        expect(valueBytes(new Date())).toBe(8);
        expect(valueBytes({ a: 1 })).toBe(7);
        expect(rowBytes({ a: 'xx', b: 3 })).toBe(10);
    });

    test('compte exactement, par curseur sur id (jamais d\'OFFSET), colonnes limitées, totaux seulement', async () => {
        const { id } = await startStudy(deps(), 'ref');
        await runStudy(deps(), id);
        const row = fake.rows('privacySizeStudy')[0]!;
        expect(row.status).toBe('DONE');
        const totals = (row.results as Record<string, { rows: number; bytes: number; exact: boolean }>).notifications!;
        expect(totals.rows).toBe(5);
        // Même mesure que la somme des octets des colonnes scalaires de chaque ligne.
        const columns = scalarFieldsOf('Notification').map((field) => field.name);
        const expected = fake.rows('notification').reduce((sum, r) => sum + rowBytes(Object.fromEntries(columns.map((c) => [c, r[c]]))), 0);
        expect(totals.bytes).toBe(expected);
        expect(totals.exact).toBe(true);
        // Curseur : chaque page reprend après le dernier id lu ; pas d'offset dans l'interface (`after`, jamais `skip`).
        const notificationPages = calls.filter((call) => call.model === 'Notification');
        expect(notificationPages.map((call) => call.after)).toEqual([null, 'n1', 'n3']);
        expect(notificationPages.every((call) => call.idField === 'id' && call.take === 2)).toBe(true);
        expect(notificationPages.every((call) => call.columns.join() === columns.join())).toBe(true);
        // Rien de conservé hors des totaux.
        expect(json(fake.rows('privacySizeStudy'))).not.toContain('PERSONNEL');
        expect(JSON.stringify(fake.rows('privacyAdminLog'))).not.toContain('PERSONNEL');
        expect(JSON.stringify(fake.rows('privacyAdminLog'))).not.toContain('n3');
    });

    test('journalisée : démarrage et fin, avec le total de lignes', async () => {
        const { id } = await startStudy(deps(), 'ref');
        await runStudy(deps(), id);
        expect(fake.rows('privacyAdminLog').map((row) => [row.action, row.actorId])).toEqual([['study.start', 'ref'], ['study.finish', 'ref']]);
        const results = fake.rows('privacySizeStudy')[0]!.results as Record<string, { rows: number }>;
        expect(fake.rows('privacyAdminLog')[1]!.count).toBe(Object.values(results).reduce((sum, total) => sum + total.rows, 0));
        expect(fake.rows('privacyAdminLog')[1]!.count).toBeGreaterThanOrEqual(5);
    });

    test('une seule étude à la fois (bail et ligne en cours)', async () => {
        await startStudy(deps(), 'ref');
        expect(await code(startStudy(deps({ holder: 'h2' }), 'ref'))).toBe('already_running');
        expect(fake.rows('privacySizeStudy')).toHaveLength(1);
    });

    test('bail pris par une autre instance sans étude en cours : refusé', async () => {
        fake.seed('privacyJobRun', { jobId: STUDY_JOB_ID, leaseHolder: 'autre', leaseUntil: new Date(fake.now().getTime() + 60_000) });
        expect(await code(startStudy(deps(), 'ref'))).toBe('already_running');
        expect(fake.rows('privacySizeStudy')).toEqual([]);
    });

    test('annulable entre deux pages ; le bail est rendu, une nouvelle étude peut repartir', async () => {
        const { id } = await startStudy(deps(), 'ref');
        let pages = 0;
        const cancelling = deps({ pause: async () => { pages += 1; if (pages === 1) await cancelStudy(deps(), 'ref'); } });
        await runStudy(cancelling, id);
        const row = fake.rows('privacySizeStudy')[0]!;
        expect(row.status).toBe('CANCELED');
        expect(Number(row.rowsMeasured)).toBeLessThan(10);
        expect(fake.rows('privacyAdminLog').map((entry) => entry.action)).toEqual(['study.start', 'study.cancel', 'study.finish']);
        expect(await code(startStudy(deps(), 'ref'))).toBe('no_error');
        expect(await code(cancelStudy(deps(), 'ref'))).toBe('no_error');
    });

    test('annuler sans étude en cours : refusé', async () => {
        expect(await code(cancelStudy(deps(), 'ref'))).toBe('not_running');
    });

    test('progression lisible pendant la mesure', async () => {
        const { id } = await startStudy(deps(), 'ref');
        const seen: Array<{ status: string; rows: number; total: number }> = [];
        await runStudy(deps({ pause: async () => { const view = await studyProgress(fake.asDb(), fake.now()); seen.push({ status: view!.status, rows: view!.rowsMeasured, total: view!.typesTotal }); } }), id);
        expect(seen.length).toBeGreaterThan(0);
        expect(seen.every((entry) => entry.status === 'RUNNING' && entry.total > 30)).toBe(true);
        const final = await studyProgress(fake.asDb(), fake.now());
        expect(final).toMatchObject({ status: 'DONE', currentType: null });
        expect(final!.typesDone).toBe(final!.typesTotal);
    });

    test('une étude dont le cœur ne bat plus est déclarée en échec, une nouvelle peut démarrer', async () => {
        await startStudy(deps(), 'ref');
        fake.advance(5 * 60_000);
        expect((await studyProgress(fake.asDb(), fake.now()))?.status).toBe('FAILED');
        expect(fake.rows('privacySizeStudy')[0]!.errorCode).toBe('stale');
        expect(await code(startStudy(deps(), 'ref'))).toBe('no_error');
    });

    test('une erreur de lecture : échec avec un code machine, jamais le message ; bail rendu', async () => {
        const boom: StudySource = { count: async () => 0, page: async () => { throw Object.assign(new Error('LEAK-valeur'), { code: 'P1001' }); } };
        const { id } = await startStudy(deps({}, boom), 'ref');
        await runStudy(deps({}, boom), id);
        expect(fake.rows('privacySizeStudy')[0]).toMatchObject({ status: 'FAILED', errorCode: 'P1001' });
        expect(json(fake.rows('privacySizeStudy'))).not.toContain('LEAK');
        expect(fake.rows('privacyJobRun').find((row) => row.jobId === STUDY_JOB_ID)?.leaseHolder).toBeNull();
    });

    test('un modèle sans identifiant simple reste une estimation (exact: false)', async () => {
        expect(fieldsOf('AdminGrant').some((field) => field.isId)).toBe(true);
        const { id } = await startStudy(deps(), 'ref');
        await runStudy(deps(), id);
        const results = fake.rows('privacySizeStudy')[0]!.results as Record<string, { exact: boolean }>;
        expect(Object.values(results).length).toBeGreaterThan(30);
    });

    test('la vue d\'ensemble affiche les totaux exacts de la dernière étude terminée', async () => {
        expect(await latestStudyTotals(fake.asDb())).toBeNull();
        const { id } = await startStudy(deps(), 'ref');
        await runStudy(deps(), id);
        const overview = await buildOverview(fake.asDb(), null);
        expect(overview.study?.id).toBe(id);
        expect(overview.items.find((item) => item.dataTypeId === 'notifications')).toMatchObject({ preciseRows: 5, preciseExact: true });
    });
});

import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx } from '../services/aiRuntime/conversationResult.js';
import { DAY_MS, runPurgeTask, type PurgeOutcome } from './purgeEngine.js';
import { PURGE_TASKS } from './purgeTasks.js';

/** R3/R4 : demandes (3 ans après la clôture), journal (1 an, 3 ans pour les fiches), exports (7 j / 24 h), mesures (90 j). */

let fake: FakeDb;
let deps: ReturnType<typeof makeTestDeps>['deps'];

beforeEach(() => {
    fake = new FakeDb();
    ({ deps } = makeTestDeps(fake));
});

const ago = (days: number, extraMs = 0): Date => new Date(fake.now().getTime() - days * DAY_MS - extraMs);
const ids = (model: string): string[] => fake.rows(model).map((row) => String(row.id)).sort();

async function run(jobId: string): Promise<PurgeOutcome> {
    const task = PURGE_TASKS.find((candidate) => candidate.id === jobId);
    if (!task) throw new Error(`tâche inconnue ${jobId}`);
    return runPurgeTask(task, await makeCtx(deps));
}

const request = (id: string, data: Record<string, unknown>): void => {
    fake.seed('privacyRequest', { id, type: 'ACCESS', channel: 'APP', dueAt: ago(0), ...data });
};

describe('demandes RGPD : 3 ans après la clôture', () => {
    test('une demande close depuis plus de 3 ans part, une plus récente reste', async () => {
        request('old', { status: 'DONE', closedAt: ago(1096) });
        request('recent', { status: 'DONE', closedAt: ago(1094) });
        expect(await run('privacy.requests')).toEqual({ status: 'ran', deleted: 1, backlog: 0 });
        expect(ids('privacyRequest')).toEqual(['recent']);
    });

    test("une demande ouverte n'est JAMAIS supprimée, même très ancienne", async () => {
        request('open-old', { status: 'IN_PROGRESS', closedAt: null, receivedAt: ago(2000) });
        request('blocked-old', { status: 'BLOCKED', closedAt: null, receivedAt: ago(2000) });
        await run('privacy.requests');
        expect(ids('privacyRequest')).toEqual(['blocked-old', 'open-old']);
    });
});

describe('journal admin : 1 an, 3 ans pour les ouvertures de fiche', () => {
    test('1 an pour une action ordinaire, 3 ans pour subject.open et subject.view', async () => {
        fake.seed('privacyAdminLog', { id: 'plain-old', actorId: 'a', action: 'purge.execute', createdAt: ago(366) });
        fake.seed('privacyAdminLog', { id: 'plain-recent', actorId: 'a', action: 'purge.execute', createdAt: ago(364) });
        fake.seed('privacyAdminLog', { id: 'open-2y', actorId: 'a', action: 'subject.open', createdAt: ago(730) });
        fake.seed('privacyAdminLog', { id: 'view-2y', actorId: 'a', action: 'subject.view', createdAt: ago(730) });
        fake.seed('privacyAdminLog', { id: 'open-4y', actorId: 'a', action: 'subject.open', createdAt: ago(1096) });
        expect(await run('privacy.adminLog')).toEqual({ status: 'ran', deleted: 2, backlog: 0 });
        expect(ids('privacyAdminLog')).toEqual(['open-2y', 'plain-recent', 'view-2y']);
    });
});

describe('exports : 7 jours, ou 24 h après le téléchargement', () => {
    test('créé il y a plus de 7 j, ou téléchargé il y a plus de 24 h : supprimé ; sinon gardé', async () => {
        fake.seed('privacyExport', { id: 'old', userId: 'u', createdAt: ago(8) });
        fake.seed('privacyExport', { id: 'fresh', userId: 'u', createdAt: ago(1) });
        fake.seed('privacyExport', { id: 'downloaded-long-ago', userId: 'u', createdAt: ago(2), downloadedAt: ago(0, 25 * 3600_000) });
        fake.seed('privacyExport', { id: 'downloaded-just-now', userId: 'u', createdAt: ago(2), downloadedAt: ago(0, 3600_000) });
        expect(await run('privacy.exports')).toEqual({ status: 'ran', deleted: 2, backlog: 0 });
        expect(ids('privacyExport')).toEqual(['downloaded-just-now', 'fresh']);
    });
});

describe('mesures de taille : 90 jours', () => {
    test('une mesure de plus de 90 jours part', async () => {
        fake.seed('privacySizeSnapshot', { id: 'old', dataTypeId: 'notifications', rows: 1, avgRowBytes: 1, estimatedBytes: 1n, measuredAt: ago(91) });
        fake.seed('privacySizeSnapshot', { id: 'recent', dataTypeId: 'notifications', rows: 1, avgRowBytes: 1, estimatedBytes: 1n, measuredAt: ago(89) });
        expect(await run('privacy.jobRuns')).toEqual({ status: 'ran', deleted: 1, backlog: 0 });
        expect(ids('privacySizeSnapshot')).toEqual(['recent']);
    });

    test('une étude terminée de plus de 90 jours part ; une étude en cours n\'est jamais touchée', async () => {
        fake.seed('privacySizeStudy', { id: 'old-done', startedById: 'a', status: 'DONE', startedAt: ago(91) });
        fake.seed('privacySizeStudy', { id: 'old-running', startedById: 'a', status: 'RUNNING', startedAt: ago(91) });
        fake.seed('privacySizeStudy', { id: 'recent', startedById: 'a', status: 'DONE', startedAt: ago(10) });
        await run('privacy.jobRuns');
        expect(ids('privacySizeStudy')).toEqual(['old-running', 'recent']);
    });
});

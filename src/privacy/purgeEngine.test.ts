import { beforeEach, describe, expect, test } from 'bun:test';
import { Prisma } from '@prisma/client';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx } from '../services/aiRuntime/conversationResult.js';
import type { ConversationDeps } from '../services/aiRuntime/conversationDeps.js';
import { DATA_CATALOG } from './catalog.js';
import type { DataType } from './catalogTypes.js';
import {
    DAY_MS,
    PURGE_LEASE_MS,
    acquireLease,
    errorCodeOf,
    isDue,
    orgIn,
    orgNotIn,
    planRuns,
    purgeBatches,
    resolveRetention,
    runDuePurges,
    runPurgeTask,
    startPrivacyPurges,
    type PurgeCtx,
    type PurgeTask,
} from './purgeEngine.js';
import { PURGE_TASKS } from './purgeTasks.js';
import { purgeConsumedInbox, purgeOldSessionEvents, purgeOldThreadEnvelopeEvents, purgeOldFeaturePolicyEvents } from '../services/aiRuntime/runtimeMaintenance.js';
import { purgeClosedPlanLinks } from '../services/aiRuntime/actionPlanMaintenance.js';
import { readFileSync } from 'fs';

let fake: FakeDb;
let deps: ConversationDeps;
const entries: readonly DataType[] = DATA_CATALOG;

beforeEach(() => {
    fake = new FakeDb();
    ({ deps } = makeTestDeps(fake));
});

const jobRun = (jobId: string) => fake.rows('privacyJobRun').find((row) => row.jobId === jobId);

/** Tâche de test : supprime les `notification` échues, lot par lot, ou lève. */
function fakeTask(overrides: Partial<PurgeTask> = {}): PurgeTask {
    return {
        id: 'test.job',
        dataTypeId: 'notifications',
        intervalMs: 1000,
        async run(ctx: PurgeCtx) {
            return purgeBatches(ctx, {
                ids: async (take) => (await ctx.db.notification.findMany({ take, orderBy: { id: 'asc' }, select: { id: true } })).map((row) => row.id),
                remove: async (ids) => (await ctx.db.notification.deleteMany({ where: { id: { in: ids } } })).count,
                remaining: () => ctx.db.notification.count(),
            });
        },
        ...overrides,
    };
}

const seedNotifications = (n: number): void => {
    for (let i = 0; i < n; i++) fake.seed('notification', { id: `n${String(i).padStart(5, '0')}`, userId: 'u', type: 'MESSAGE', title: 't', body: 'b' });
};

describe('bornes : lots et temps', () => {
    test('au plus maxBatches lots de batchSize ; le reste est compté comme arriéré', async () => {
        seedNotifications(2500);
        const outcome = await runPurgeTask(fakeTask(), await makeCtx(deps), { batchSize: 1000, maxBatches: 2 });
        expect(outcome).toEqual({ status: 'ran', deleted: 2000, backlog: 500 });
        expect(fake.rows('notification').length).toBe(500);
        expect(jobRun('test.job')).toMatchObject({ lastDeleted: 2000, backlog: 500, consecutiveFailures: 0, leaseUntil: null });
    });

    test('un lot qui n\'est pas plein termine la passe, arriéré nul', async () => {
        seedNotifications(30);
        expect(await runPurgeTask(fakeTask(), await makeCtx(deps), { batchSize: 1000, maxBatches: 5 })).toEqual({ status: 'ran', deleted: 30, backlog: 0 });
    });

    test('au-delà de la durée maximale, plus aucun lot : rien n\'est supprimé, l\'arriéré est rapporté', async () => {
        seedNotifications(10);
        let ticks = 0;
        const clock = (): number => (ticks++ === 0 ? 0 : 10_000_000); // l'échéance est dépassée dès le premier lot
        const outcome = await runPurgeTask(fakeTask(), await makeCtx(deps), { maxRunMs: 1000, clock });
        expect(outcome).toEqual({ status: 'ran', deleted: 0, backlog: 10 });
        expect(fake.rows('notification').length).toBe(10);
    });

    test('un arriéré rend la tâche immédiatement échue, sinon elle attend son intervalle', async () => {
        const task = fakeTask({ intervalMs: 3_600_000 });
        seedNotifications(25);
        await runPurgeTask(task, await makeCtx(deps), { batchSize: 10, maxBatches: 1 });
        expect(await isDue(await deps.db(), task, deps.now())).toBe(true);
        await runPurgeTask(task, await makeCtx(deps), { batchSize: 10, maxBatches: 5 });
        expect(await isDue(await deps.db(), task, deps.now())).toBe(false);
        fake.advance(3_600_001);
        expect(await isDue(await deps.db(), task, deps.now())).toBe(true);
    });
});

describe('bail : un seul passage à la fois', () => {
    test('deux instances en même temps : une seule purge', async () => {
        seedNotifications(5);
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let runs = 0;
        const slow = fakeTask({ async run() { runs++; await gate; return { deleted: 0, backlog: 0 }; } });
        const first = runPurgeTask(slow, await makeCtx(deps), { holder: 'instance-A' });
        await Promise.resolve();
        const second = await runPurgeTask(slow, await makeCtx(deps), { holder: 'instance-B' });
        expect(second).toEqual({ status: 'busy' });
        release();
        expect((await first).status).toBe('ran');
        expect(runs).toBe(1);
    });

    test('deux créations simultanées du suivi : l\'une gagne, l\'autre est refusée', async () => {
        const db = await deps.db();
        const results = await Promise.all([acquireLease(db, 'j', 'A', deps.now()), acquireLease(db, 'j', 'B', deps.now())]);
        expect(results.filter(Boolean).length).toBe(1);
    });

    test('un bail abandonné (plantage) expire seul', async () => {
        const db = await deps.db();
        expect(await acquireLease(db, 'j', 'A', deps.now())).toBe(true);
        expect(await acquireLease(db, 'j', 'B', deps.now())).toBe(false);
        fake.advance(PURGE_LEASE_MS + 1);
        expect(await acquireLease(db, 'j', 'B', deps.now())).toBe(true);
        expect(jobRun('j')?.leaseHolder).toBe('B');
    });

    test('une instance qui a perdu son bail ne relâche pas celui de l\'autre', async () => {
        const task = fakeTask({
            async run() {
                // Le bail expire et une autre instance le reprend pendant la passe.
                fake.advance(PURGE_LEASE_MS + 1);
                await acquireLease(await deps.db(), 'test.job', 'instance-B', deps.now());
                return { deleted: 1, backlog: 0 };
            },
        });
        await runPurgeTask(task, await makeCtx(deps), { holder: 'instance-A' });
        expect(jobRun('test.job')?.leaseHolder).toBe('instance-B');
    });
});

describe('trace sans donnée personnelle (C2 §11)', () => {
    test('échec : code machine, compteur d\'échecs, bail relâché ; succès : compteur remis à zéro', async () => {
        const boom = fakeTask({ async run() { throw Object.assign(new Error('échec pour alice@example.org'), { code: 'P2024' }); } });
        expect(await runPurgeTask(boom, await makeCtx(deps))).toEqual({ status: 'failed', code: 'P2024' });
        expect(await runPurgeTask(boom, await makeCtx(deps))).toEqual({ status: 'failed', code: 'P2024' });
        expect(jobRun('test.job')).toMatchObject({ consecutiveFailures: 2, lastErrorCode: 'P2024', leaseUntil: null });
        await runPurgeTask(fakeTask(), await makeCtx(deps));
        expect(jobRun('test.job')).toMatchObject({ consecutiveFailures: 0, lastErrorCode: null });
    });

    test('le suivi ne contient ni le message d\'une erreur, ni identifiant, ni date par personne', async () => {
        const boom = fakeTask({ async run() { throw new Error('échec pour alice@example.org id=user-42'); } });
        await runPurgeTask(boom, await makeCtx(deps));
        const stored = JSON.stringify(jobRun('test.job'));
        expect(stored).not.toContain('alice');
        expect(stored).not.toContain('user-42');
        // Colonnes du modèle (la base en mémoire ajoute `id` et `createdAt`) : compteurs, dates de passage, bail.
        const allowed = ['backlog', 'consecutiveFailures', 'createdAt', 'id', 'jobId', 'lastDeleted', 'lastErrorCode', 'lastStartedAt', 'lastSuccessAt', 'leaseHolder', 'leaseUntil', 'updatedAt'];
        expect(Object.keys(jobRun('test.job') ?? {}).filter((key) => !allowed.includes(key))).toEqual([]);
        expect(jobRun('test.job')?.lastErrorCode).toBe('Error');
    });

    test('PrivacyJobRun (schéma) : colonnes figées, aucune qui puisse porter une personne ou un texte libre', () => {
        const model = Prisma.dmmf.datamodel.models.find((candidate) => candidate.name === 'PrivacyJobRun');
        expect(model?.fields.map((field) => field.name).sort()).toEqual([
            'backlog', 'backlogDayAgo', 'consecutiveFailures', 'jobId', 'lastDeleted', 'lastErrorCode', 'lastStartedAt', 'lastSuccessAt', 'leaseHolder', 'leaseUntil', 'updatedAt',
        ]);
    });

    test('errorCodeOf : jamais un texte libre', () => {
        expect(errorCodeOf(Object.assign(new Error('x'), { code: 'bad code with spaces and an e-mail a@b.c' }))).toBe('Error');
        expect(errorCodeOf('texte')).toBe('error');
        expect(errorCodeOf(null)).toBe('error');
    });

    test('runDuePurges : une tâche en échec n\'empêche pas les suivantes', async () => {
        seedNotifications(3);
        const boom = fakeTask({ id: 'a.boom', async run() { throw new Error('x'); } });
        const outcomes = await runDuePurges([boom, fakeTask({ id: 'b.ok' })], deps);
        expect(outcomes['a.boom']?.status).toBe('failed');
        expect(outcomes['b.ok']?.status).toBe('ran');
        expect(fake.rows('notification').length).toBe(0);
    });
});

describe('durées effectives (C2 §5)', () => {
    const planTask = PURGE_TASKS.find((task) => task.id === 'ai.actionPlans')!;
    const override = (data: Record<string, unknown>): void => {
        fake.seed('privacyRetentionOverride', { dataTypeId: 'ai.actionPlans', setById: 'admin', reason: 'test', ...data });
    };

    test('sans réglage : la durée du catalogue', async () => {
        expect(await resolveRetention(await deps.db(), 'ai.actionPlans')).toMatchObject({ globalDays: 30 });
        expect(await planRuns(await deps.db(), planTask)).toEqual([{ days: 30 }]);
    });

    test('réglage par org dans les bornes, le reste garde la durée globale et exclut les orgs réglées', async () => {
        override({ orgId: 'orgLong', days: 90 });
        override({ orgId: 'orgShort', days: 10 });
        const runs = await planRuns(await deps.db(), planTask);
        expect(runs).toEqual([
            { days: 10, orgIds: ['orgShort'] },
            { days: 90, orgIds: ['orgLong'] },
            { days: 30, excludeOrgIds: ['orgLong', 'orgShort'] },
        ]);
    });

    test('hors bornes : ramené au minimum ou au maximum du catalogue (7 à 365)', async () => {
        override({ orgId: 'low', days: 1 });
        override({ orgId: 'high', days: 5000 });
        const { perOrg } = await resolveRetention(await deps.db(), 'ai.actionPlans');
        expect(perOrg.get('low')).toBe(7);
        expect(perOrg.get('high')).toBe(365);
    });

    test('réglage global : remplace la durée du catalogue pour les orgs sans réglage propre', async () => {
        override({ orgId: null, days: 60 });
        override({ orgId: 'o1', days: 20 });
        const { globalDays, perOrg } = await resolveRetention(await deps.db(), 'ai.actionPlans');
        expect(globalDays).toBe(60);
        expect(perOrg.get('o1')).toBe(20);
    });

    test('une durée décidée n\'est jamais réglable : un réglage posé sur les notifications est ignoré', async () => {
        fake.seed('privacyRetentionOverride', { dataTypeId: 'notifications', orgId: 'o1', days: 1, setById: 'admin', reason: 'test' });
        fake.seed('privacyRetentionOverride', { dataTypeId: 'notifications', orgId: null, days: 1, setById: 'admin', reason: 'test' });
        const plan = await resolveRetention(await deps.db(), 'notifications');
        expect(plan.globalDays).toBe(35);
        expect(plan.perOrg.size).toBe(0);
    });

    test('seul ai.actionPlans est réglable dans le catalogue, et il est borné', () => {
        const overridable = entries.filter((entry) => entry.retention.orgOverridable);
        expect(overridable.map((entry) => entry.id)).toEqual(['ai.actionPlans']);
        expect(PURGE_TASKS.filter((task) => task.orgScoped).map((task) => task.id)).toEqual(['ai.actionPlans']);
    });

    test('plus de 1 000 réglages : tous sont lus (une org qui garde plus longtemps n\'est jamais purgée à la durée globale)', async () => {
        for (let i = 0; i < 1005; i++) override({ orgId: `org${i}`, days: 100 });
        const { perOrg } = await resolveRetention(await deps.db(), 'ai.actionPlans');
        expect(perOrg.size).toBe(1005);
    });

    test('plusieurs réglages globaux pour un type : un seul compte, le plus long (on garde)', async () => {
        override({ orgId: null, days: 20 });
        override({ orgId: null, days: 60 });
        override({ orgId: null, days: 40 });
        expect(await resolveRetention(await deps.db(), 'ai.actionPlans')).toMatchObject({ globalDays: 60 });
    });

    test('orgIn découpe la liste en tranches, et reste exacte au-delà de 500 orgs réglées', async () => {
        const ids = Array.from({ length: 1200 }, (_, i) => `o${i}`);
        expect(orgIn(ids).OR?.map((clause) => clause.orgId.in.length)).toEqual([500, 500, 200]);
        for (const id of ids) override({ orgId: id, days: 7 });
        const done = (id: string): void => { fake.seed('aiActionPlan', { id: `p-${id}`, orgId: id, userId: 'u', status: 'done', updatedAt: new Date(fake.now().getTime() - 10 * DAY_MS) }); };
        done('o1100'); // dernière tranche
        done('autre'); // org sans réglage : 30 jours, 10 j ne suffisent pas
        await runPurgeTask(planTask, await makeCtx(deps));
        expect(fake.rows('aiActionPlan').map((row) => row.id)).toEqual(['p-autre']);
    });

    test('un réglage par org ne vaut que pour une tâche orgScoped : une autre garde la durée globale', async () => {
        override({ orgId: 'orgShort', days: 10 });
        expect(await planRuns(await deps.db(), { ...planTask, orgScoped: false })).toEqual([{ days: 30 }]);
    });

    test('seules les tâches orgScoped portent un type réglable, et inversement', () => {
        for (const task of PURGE_TASKS) {
            const entry = entries.find((candidate) => candidate.id === task.dataTypeId);
            expect(Boolean(task.orgScoped), task.id).toBe(Boolean(entry?.retention.orgOverridable));
        }
    });

    test('orgNotIn découpe la liste en tranches', () => {
        const ids = Array.from({ length: 1200 }, (_, i) => `o${i}`);
        expect(orgNotIn(ids).AND?.map((clause) => clause.orgId.notIn.length)).toEqual([500, 500, 200]);
        expect(orgNotIn([])).toEqual({});
    });
});

describe('registre et catalogue', () => {
    /** Purges `running` qui ne sont pas des tâches de ce moteur : lancées par le CDN ou par le processus de l'API. */
    const SCHEDULED_ELSEWHERE = new Set(['cdn.orphanBlobs', 'cdn.finishedTransfers', 'cdn.linkEvents', 'memory.expiry']);

    test('chaque purge « running » du catalogue a sa tâche (ou est lancée ailleurs, nommément)', () => {
        const jobs = new Set(PURGE_TASKS.map((task) => task.id));
        const missing = entries
            .filter((entry) => entry.purgeStatus === 'running' && entry.purgeJob !== undefined)
            .filter((entry) => !jobs.has(entry.purgeJob ?? '') && !SCHEDULED_ELSEWHERE.has(entry.purgeJob ?? ''))
            .map((entry) => entry.id);
        expect(missing).toEqual([]);
    });

    test('chaque tâche répond à une entrée du catalogue qui la déclare « running »', () => {
        for (const task of PURGE_TASKS) {
            const entry = entries.find((candidate) => candidate.id === task.dataTypeId);
            expect(entry, task.id).toBeDefined();
            // Tâche d'entretien (reprise des effacements incomplets, R2) : pas une purge de durée, donc pas de `purgeJob`.
            if (task.id === 'privacy.tombstoneReplay') continue;
            expect(entry?.purgeJob, task.id).toBe(task.id);
            expect(entry?.purgeStatus, task.id).toBe('running');
        }
    });

    test('identifiants de tâche uniques', () => {
        expect(new Set(PURGE_TASKS.map((task) => task.id)).size).toBe(PURGE_TASKS.length);
    });

    test('le catalogue ne contient plus aucune purge « not_scheduled »', () => {
        expect(entries.filter((entry) => entry.purgeStatus === 'not_scheduled').map((entry) => entry.id)).toEqual([]);
    });

    test('aucune tâche n\'écrit une durée en dur : toute durée vient du catalogue', async () => {
        const sources = await Promise.all(['purgeTasks.ts', 'purgeEngine.ts'].map((file) => Bun.file(new URL(`./${file}`, import.meta.url)).text()));
        const code = sources.join('\n').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        expect(code).not.toMatch(/\b\d+\s*\*\s*DAY_MS/);
        expect(code).not.toMatch(/\bdays:\s*\d/);
    });

    test('DAY_MS', () => {
        expect(DAY_MS).toBe(86_400_000);
    });
});

describe('échéance et bail entre les lots (revue R1, point 4)', () => {
    test('le bail est prolongé entre deux lots', async () => {
        seedNotifications(3000);
        const seen: number[] = [];
        let t = 0;
        const task = fakeTask({
            run: (ctx) => purgeBatches(ctx, {
                ids: async (take) => (await ctx.db.notification.findMany({ take, orderBy: { id: 'asc' }, select: { id: true } })).map((row) => row.id),
                remove: async (ids) => { seen.push((jobRun('test.job')?.leaseUntil as Date).getTime()); return (await ctx.db.notification.deleteMany({ where: { id: { in: ids } } })).count; },
                remaining: () => ctx.db.notification.count(),
            }),
        });
        await runPurgeTask(task, await makeCtx(deps), { batchSize: 1000, maxBatches: 3, clock: () => (t += 1000) });
        expect(seen.length).toBe(3);
        expect(seen[1]).toBeGreaterThan(seen[0]);
        expect(seen[2]).toBeGreaterThan(seen[1]);
    });

    test('bail perdu entre deux lots : la passe s\'arrête, rien de plus n\'est supprimé, le bail de l\'autre reste', async () => {
        seedNotifications(3000);
        const task = fakeTask({
            run: (ctx) => purgeBatches(ctx, {
                ids: async (take) => (await ctx.db.notification.findMany({ take, orderBy: { id: 'asc' }, select: { id: true } })).map((row) => row.id),
                remove: async (ids) => {
                    const count = (await ctx.db.notification.deleteMany({ where: { id: { in: ids } } })).count;
                    await ctx.db.privacyJobRun.updateMany({ where: { jobId: 'test.job' }, data: { leaseHolder: 'instance-B' } });
                    return count;
                },
                remaining: () => ctx.db.notification.count(),
            }),
        });
        const outcome = await runPurgeTask(task, await makeCtx(deps), { batchSize: 1000, maxBatches: 3, holder: 'instance-A' });
        expect(outcome).toEqual({ status: 'busy' });
        expect(fake.rows('notification').length).toBe(2000);
        expect(jobRun('test.job')?.leaseHolder).toBe('instance-B');
    });

    test('les purges enveloppées respectent la garde : fermée, elles ne suppriment rien', async () => {
        const svc = await makeCtx(deps);
        const old = new Date(svc.now.getTime() - 2 * 400 * DAY_MS);
        fake.seed('aiChatSessionEvent', { id: 'e1', createdAt: old });
        fake.seed('aiThreadEnvelopeEvent', { id: 'e2', createdAt: old });
        fake.seed('aiFeaturePolicyEvent', { id: 'e3', createdAt: old });
        fake.seed('aiChatInboxItem', { id: 'i1', sessionId: 's', consumedAt: old });
        const closed = async (): Promise<boolean> => false;
        expect(await purgeOldSessionEvents(svc, { gate: closed })).toBe(0);
        expect(await purgeOldThreadEnvelopeEvents(svc, { gate: closed })).toBe(0);
        expect(await purgeOldFeaturePolicyEvents(svc, { gate: closed })).toBe(0);
        expect(await purgeConsumedInbox(svc, { gate: closed })).toBe(0);
        expect(await purgeClosedPlanLinks(svc, { gate: closed })).toBe(0);
        expect(fake.rows('aiChatSessionEvent').length + fake.rows('aiThreadEnvelopeEvent').length + fake.rows('aiFeaturePolicyEvent').length + fake.rows('aiChatInboxItem').length).toBe(4);
        expect(await purgeOldSessionEvents(svc)).toBe(1); // sans garde : comme avant
    });

    test('échéance dépassée : une tâche enveloppée ne supprime rien', async () => {
        const svc = await makeCtx(deps);
        fake.seed('aiChatSessionEvent', { id: 'e1', createdAt: new Date(svc.now.getTime() - 400 * DAY_MS) });
        let ticks = 0;
        const task = PURGE_TASKS.find((candidate) => candidate.id === 'ai.sessionEvents');
        if (!task) throw new Error('tâche absente');
        await runPurgeTask(task, svc, { maxRunMs: 1000, clock: () => (ticks++ === 0 ? 0 : 10_000_000) });
        expect(fake.rows('aiChatSessionEvent').length).toBe(1);
    });

    test('runAiRuntimeMaintenance n\'appelle plus aucune purge : le moteur seul purge', () => {
        const source = readFileSync(new URL('../services/aiRuntime/runtimeMaintenance.ts', import.meta.url).pathname, 'utf8');
        const body = source.slice(source.indexOf('export async function runAiRuntimeMaintenance'));
        expect(body.slice(0, body.indexOf('export function startAiRuntimeMaintenance'))).not.toMatch(/await purge/);
    });
});

describe('pas de chevauchement de deux ticks (revue R1, point 5)', () => {
    test('tant qu\'un tick tourne, les suivants de la même instance sont ignorés', async () => {
        let started = 0;
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const counting: ConversationDeps = {
            ...deps,
            db: async () => { started++; await gate; return deps.db(); },
        };
        const timer = startPrivacyPurges([fakeTask()], counting, { firstDelayMs: 1, tickMs: 5 });
        await new Promise((resolve) => setTimeout(resolve, 60));
        clearInterval(timer);
        expect(started).toBe(1);
        release();
        await new Promise((resolve) => setTimeout(resolve, 10));
    });
});

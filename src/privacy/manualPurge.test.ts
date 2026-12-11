import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx, type ServiceCtx } from '../services/aiRuntime/conversationResult.js';
import { ManualPurgeRefused, executePurge, previewPurge, type PurgeOpsDeps } from './manualPurge.js';
import { DAY_MS, makePurgeCtx } from './purgeEngine.js';
import { PURGE_TASKS } from './purgeTasks.js';

/** R3 : aperçu puis exécution d'une purge manuelle, plafonnée au nombre annoncé. */

let fake: FakeDb;
let svc: ServiceCtx;
let ops: PurgeOpsDeps;

beforeEach(async () => {
    fake = new FakeDb();
    const { deps } = makeTestDeps(fake);
    svc = await makeCtx(deps);
    ops = { svc, tasks: PURGE_TASKS };
});

const ago = (days: number): Date => new Date(fake.now().getTime() - days * DAY_MS);
const unread = (id: string, createdAt: Date): void => {
    fake.seed('notification', { id, userId: 'u', type: 'MESSAGE', title: 't', body: 'b', isRead: false, createdAt });
};
const code = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
        return 'no_error';
    } catch (error) {
        return error instanceof ManualPurgeRefused ? error.code : `autre:${String(error)}`;
    }
};

describe('aperçu', () => {
    test("compte ce qui est échu sans rien supprimer, et journalise", async () => {
        unread('a', ago(200));
        unread('b', ago(190));
        unread('c', ago(10));
        const preview = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        expect(preview.count).toBe(2);
        expect(fake.rows('notification').length).toBe(3);
        expect(preview.previewToken).toContain('.');
        expect(fake.rows('privacyAdminLog').map((row) => [row.action, row.count])).toEqual([['purge.preview', 2]]);
    });

    test('estimation de taille : nombre × moyenne de la dernière mesure', async () => {
        unread('a', ago(200));
        fake.seed('privacySizeSnapshot', { dataTypeId: 'notifications', rows: 5, avgRowBytes: 300, estimatedBytes: 1500n, measuredAt: ago(1) });
        expect((await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin')).estimatedBytes).toBe(300);
    });

    test('type inconnu, type sans purge, org pour un type qui n\'en a pas', async () => {
        expect(await code(previewPurge(ops, { dataTypeId: 'nimporte', orgId: null }, 'admin'))).toBe('unknown_type');
        expect(await code(previewPurge(ops, { dataTypeId: 'e2ee.identity', orgId: null }, 'admin'))).toBe('not_purgeable');
        fake.seed('organization', { id: 'o', ownerId: 'x', name: 'o' });
        expect(await code(previewPurge(ops, { dataTypeId: 'notifications', orgId: 'o' }, 'admin'))).toBe('org_not_supported');
    });

    test('jamais la reprise des effacements de comptes', async () => {
        expect(await code(previewPurge(ops, { dataTypeId: 'privacy.tombstones', orgId: null }, 'admin'))).toBe('no_error');
        fake.seed('deletedSubject', { subjectHash: 'h', deletedAt: ago(100) });
        const preview = await previewPurge(ops, { dataTypeId: 'privacy.tombstones', orgId: null }, 'admin');
        expect(preview.count).toBe(1);
    });
});

describe("aperçu : garde propre à la boucle de purge", () => {
    test("même si la barrière laissait passer, un contexte « aperçu » ne supprime rien", async () => {
        unread('a', ago(200));
        const task = PURGE_TASKS.find((candidate) => candidate.id === 'notifications')!;
        const ctx = { ...makePurgeCtx(svc), dryRun: true };
        expect(await ctx.gate()).toBe(true);
        expect(await task.run(ctx, { days: 35 })).toEqual({ deleted: 0, backlog: 1 });
        expect(fake.rows('notification').length).toBe(1);
    });
});

describe('exécution', () => {
    test('supprime ce qui a été annoncé, journalise le motif et le nombre', async () => {
        unread('a', ago(200));
        unread('b', ago(190));
        unread('c', ago(10));
        const { previewToken } = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        const result = await executePurge(ops, { previewToken, reason: 'demande de la personne' }, 'admin');
        expect(result).toEqual({ deleted: 2, remaining: 0 });
        expect(fake.rows('notification').map((row) => row.id)).toEqual(['c']);
        const log = fake.rows('privacyAdminLog').find((row) => row.action === 'purge.execute');
        expect(log).toMatchObject({ actorId: 'admin', dataTypeId: 'notifications', reason: 'demande de la personne', count: 2 });
    });

    test("ne supprime JAMAIS plus que le nombre annoncé : ce qui devient échu après l'aperçu reste", async () => {
        unread('a', ago(200));
        const { previewToken } = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        unread('later-1', ago(300));
        unread('later-2', ago(300));
        const result = await executePurge(ops, { previewToken, reason: 'nettoyage' }, 'admin');
        expect(result.deleted).toBe(1);
        expect(fake.rows('notification').length).toBe(2);
    });

    test("la date de coupure est figée : une ligne qui franchit le seuil entre l'aperçu et l'exécution reste", async () => {
        unread('edge', ago(179));
        const preview = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        expect(preview.count).toBe(0);
        fake.advance(3 * DAY_MS);
        // Aperçu à 0 : rien à exécuter.
        expect(await code(executePurge(ops, { previewToken: preview.previewToken, reason: 'test' }, 'admin'))).toBe('nothing_to_purge');
        expect(fake.rows('notification').length).toBe(1);
    });

    test('refus : jeton falsifié, jeton d\'une autre personne, motif absent, jeton réutilisé', async () => {
        unread('a', ago(200));
        const { previewToken } = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        const forged = `${previewToken}x`;
        expect(await code(executePurge(ops, { previewToken: forged, reason: 'ok ok' }, 'admin'))).toBe('invalid_preview');
        expect(await code(executePurge(ops, { previewToken, reason: 'ok ok' }, 'autre'))).toBe('invalid_preview');
        expect(await code(executePurge(ops, { previewToken, reason: '' }, 'admin'))).toBe('reason_required');
        expect(fake.rows('notification').length).toBe(1);
        expect(await code(executePurge(ops, { previewToken, reason: 'ok ok' }, 'admin'))).toBe('no_error');
        // Rejoué : le jeton est à usage unique.
        expect(await code(executePurge(ops, { previewToken, reason: 'encore' }, 'admin'))).toBe('invalid_preview');
    });

    test('un jeton de durée ne sert pas à purger', async () => {
        const { signPreview } = await import('./previewToken.js');
        const { token } = signPreview({ kind: 'retention', actorId: 'admin', dataTypeId: 'notifications', orgId: null, count: 5, days: 10 }, svc.now);
        expect(await code(executePurge(ops, { previewToken: token, reason: 'oui oui' }, 'admin'))).toBe('invalid_preview');
    });

    test('un bail pris par une autre instance : refus « busy », rien supprimé', async () => {
        unread('a', ago(200));
        const { previewToken } = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        fake.seed('privacyJobRun', { jobId: 'notifications', leaseHolder: 'autre', leaseUntil: new Date(fake.now().getTime() + 60_000) });
        expect(await code(executePurge(ops, { previewToken, reason: 'oui oui' }, 'admin'))).toBe('busy');
        expect(fake.rows('notification').length).toBe(1);
    });

    test("plafond partagé entre les clauses d'une tâche (notifications : 3 clauses)", async () => {
        // 2 non lues échues, annoncées ; puis 5 lues échues apparaissent (autre clause) : elles ne doivent pas partir.
        unread('a', ago(200));
        unread('b', ago(200));
        const { previewToken } = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        for (let i = 0; i < 5; i++) fake.seed('notification', { id: `r${i}`, userId: 'u', type: 'MESSAGE', title: 't', body: 'b', isRead: true, readAt: ago(60), createdAt: ago(61) });
        const result = await executePurge(ops, { previewToken, reason: 'plafond' }, 'admin');
        expect(result.deleted).toBe(2);
        expect(fake.rows('notification').length).toBe(5);
    });

    test('jeton à usage unique : même avec de nouvelles lignes échues, un second usage ne supprime rien', async () => {
        unread('a', ago(200));
        const { previewToken } = await previewPurge(ops, { dataTypeId: 'notifications', orgId: null }, 'admin');
        await executePurge(ops, { previewToken, reason: 'premier usage' }, 'admin');
        unread('b', ago(200));
        expect(await code(executePurge(ops, { previewToken, reason: 'second usage' }, 'admin'))).toBe('invalid_preview');
        expect(fake.rows('notification').map((row) => row.id)).toEqual(['b']);
    });

    test("durées figées : si un réglage change entre l'aperçu et l'exécution, l'exécution refuse", async () => {
        const { setRetention } = await import('./retentionAdmin.js');
        fake.seed('organization', { id: 'o1', ownerId: 'x', name: 'o1' });
        fake.seed('aiActionPlan', { id: 'p', orgId: 'o1', status: 'done', userId: 'u', sessionId: 's', updatedAt: ago(40) });
        const { previewToken, count } = await previewPurge(ops, { dataTypeId: 'ai.actionPlans', orgId: null }, 'admin');
        expect(count).toBe(1);
        await setRetention(ops, { dataTypeId: 'ai.actionPlans', orgId: 'o1', days: 90, reason: 'allonger cette org' }, 'ref');
        expect(await code(executePurge(ops, { previewToken, reason: 'trop tard' }, 'admin'))).toBe('retention_changed');
        expect(fake.rows('aiActionPlan').length).toBe(1);
        // Un jeton refusé pour changement de durées n'est pas consommé : un nouvel aperçu repart de zéro.
        expect((await previewPurge(ops, { dataTypeId: 'ai.actionPlans', orgId: null }, 'admin')).count).toBe(0);
    });

    test('un jeton sans empreinte de durées est refusé', async () => {
        const { signPreview } = await import('./previewToken.js');
        const { token } = signPreview({ kind: 'purge', actorId: 'admin', dataTypeId: 'notifications', orgId: null, count: 1, cutoff: svc.now.toISOString() }, svc.now);
        expect(await code(executePurge(ops, { previewToken: token, reason: 'sans plan' }, 'admin'))).toBe('retention_changed');
    });
});

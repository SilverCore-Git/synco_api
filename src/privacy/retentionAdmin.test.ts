import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx, type ServiceCtx } from '../services/aiRuntime/conversationResult.js';
import type { PurgeOpsDeps } from './manualPurge.js';
import { DAY_MS } from './purgeEngine.js';
import { PURGE_TASKS } from './purgeTasks.js';
import { RetentionRefused, describeOrgRetention, describeRetention, resetRetention, setRetention } from './retentionAdmin.js';

/** R3 : durées réglables (seul `ai.actionPlans` l'est : 30 j, 7 à 365). */

let fake: FakeDb;
let svc: ServiceCtx;
let ops: PurgeOpsDeps;

beforeEach(async () => {
    fake = new FakeDb();
    const { deps } = makeTestDeps(fake);
    svc = await makeCtx(deps);
    ops = { svc, tasks: PURGE_TASKS };
    fake.seed('organization', { id: 'o1', ownerId: 'x', name: 'o1' });
});

const TYPE = 'ai.actionPlans';
const ago = (days: number): Date => new Date(fake.now().getTime() - days * DAY_MS);
const plan = (id: string, orgId: string, updatedAt: Date): void => {
    fake.seed('aiActionPlan', { id, orgId, status: 'done', userId: 'u', sessionId: 's', updatedAt });
};
const code = async (promise: Promise<unknown>): Promise<string> => {
    try {
        await promise;
        return 'no_error';
    } catch (error) {
        return error instanceof RetentionRefused ? error.code : `autre:${String(error)}`;
    }
};

describe('lecture', () => {
    test('durée du catalogue, bornes, aucune surcharge', async () => {
        const view = await describeRetention(svc, TYPE);
        expect(view).toMatchObject({ catalogDays: 30, minDays: 7, maxDays: 365, effectiveDays: 30, global: null, orgs: [], orgOverridable: true });
    });

    test('type inconnu', async () => {
        expect(await code(describeRetention(svc, 'zzz'))).toBe('unknown_type');
    });
});

describe('réglage', () => {
    test('allonger s\'écrit directement, journalisé, et change la durée effective', async () => {
        const result = await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 60, reason: 'demande du client' }, 'ref');
        expect(result).toEqual({ status: 'saved', days: 60 });
        expect((await describeRetention(svc, TYPE)).effectiveDays).toBe(60);
        expect(fake.rows('privacyAdminLog').find((row) => row.action === 'retention.set')).toMatchObject({ actorId: 'ref', dataTypeId: TYPE, reason: 'demande du client' });
    });

    test("raccourcir demande d'abord l'aperçu, rien n'est écrit tant que non confirmé", async () => {
        plan('p-20', 'o1', ago(20));
        plan('p-5', 'o1', ago(5));
        const first = await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 10, reason: 'raccourcir' }, 'ref');
        expect(first.status).toBe('preview_required');
        if (first.status !== 'preview_required') return;
        expect(first.count).toBe(1);
        expect(fake.rows('privacyRetentionOverride')).toEqual([]);
        const confirmed = await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 10, reason: 'raccourcir', previewToken: first.previewToken }, 'ref');
        expect(confirmed).toEqual({ status: 'saved', days: 10 });
        expect(fake.rows('privacyRetentionOverride').length).toBe(1);
    });

    test("le jeton de confirmation ne vaut que pour la durée, l'org et la personne annoncées", async () => {
        const first = await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 10, reason: 'raccourcir' }, 'ref');
        if (first.status !== 'preview_required') throw new Error('aperçu attendu');
        const other = await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 8, reason: 'raccourcir', previewToken: first.previewToken }, 'ref');
        expect(other.status).toBe('preview_required');
        const wrongActor = await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 10, reason: 'raccourcir', previewToken: first.previewToken }, 'autre');
        expect(wrongActor.status).toBe('preview_required');
        const wrongOrg = await setRetention(ops, { dataTypeId: TYPE, orgId: 'o1', days: 10, reason: 'raccourcir', previewToken: first.previewToken }, 'ref');
        expect(wrongOrg.status).toBe('preview_required');
        expect(fake.rows('privacyRetentionOverride')).toEqual([]);
    });

    test('réglage par org : durée de cette org seulement', async () => {
        await setRetention(ops, { dataTypeId: TYPE, orgId: 'o1', days: 90, reason: 'org spécifique' }, 'ref');
        expect((await describeOrgRetention(svc, TYPE, 'o1')).effectiveDays).toBe(90);
        expect((await describeOrgRetention(svc, TYPE, 'o2')).effectiveDays).toBe(30);
        expect((await describeRetention(svc, TYPE)).orgs.map((row) => [row.orgId, row.days])).toEqual([['o1', 90]]);
    });

    test('aperçu par org : seulement les plans de cette org', async () => {
        plan('a', 'o1', ago(20));
        plan('b', 'o2', ago(20));
        const first = await setRetention(ops, { dataTypeId: TYPE, orgId: 'o1', days: 10, reason: 'raccourcir' }, 'ref');
        expect(first.status === 'preview_required' ? first.count : -1).toBe(1);
    });

    test('refus : hors bornes, non entier, motif, type non réglable, type décidé, org inconnue', async () => {
        expect(await code(setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 6, reason: 'trop court' }, 'ref'))).toBe('out_of_bounds');
        expect(await code(setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 366, reason: 'trop long' }, 'ref'))).toBe('out_of_bounds');
        expect(await code(setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 12.5, reason: 'décimal' }, 'ref'))).toBe('days_invalid');
        expect(await code(setRetention(ops, { dataTypeId: TYPE, orgId: null, days: '30', reason: 'chaîne' }, 'ref'))).toBe('days_invalid');
        expect(await code(setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 40, reason: '' }, 'ref'))).toBe('reason_required');
        expect(await code(setRetention(ops, { dataTypeId: 'notifications', orgId: null, days: 40, reason: 'décidée' }, 'ref'))).toBe('not_adjustable');
        expect(await code(setRetention(ops, { dataTypeId: 'zzz', orgId: null, days: 40, reason: 'inconnue' }, 'ref'))).toBe('unknown_type');
        expect(await code(setRetention(ops, { dataTypeId: TYPE, orgId: 'inconnue', days: 40, reason: 'org inconnue' }, 'ref'))).toBe('unknown_org');
        expect(fake.rows('privacyRetentionOverride')).toEqual([]);
    });

    test('un second réglage met à jour la même ligne', async () => {
        await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 60, reason: 'premier' }, 'ref');
        await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 90, reason: 'second' }, 'ref');
        expect(fake.rows('privacyRetentionOverride').map((row) => row.days)).toEqual([90]);
    });
});

describe('retour à la durée du catalogue', () => {
    test('supprime un réglage plus court que le catalogue (la durée s\'allonge : aucun aperçu), journalise', async () => {
        fake.seed('privacyRetentionOverride', { dataTypeId: TYPE, orgId: 'o1', days: 20, setById: 'x', reason: 'ancien' });
        expect(await resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: 'retour' }, 'ref')).toEqual({ status: 'reset', removed: 1 });
        expect((await describeOrgRetention(svc, TYPE, 'o1')).effectiveDays).toBe(30);
        expect(fake.rows('privacyAdminLog').some((row) => row.action === 'retention.reset')).toBe(true);
        expect(await code(resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: '' }, 'ref'))).toBe('reason_required');
    });

    test('PC126 : retirer un réglage qui RACCOURCIT la durée passe par l\'aperçu (jeton dont days = durée résultante)', async () => {
        await setRetention(ops, { dataTypeId: TYPE, orgId: 'o1', days: 90, reason: 'org spécifique' }, 'ref');
        plan('p-60', 'o1', ago(60));
        plan('p-20', 'o1', ago(20));
        const first = await resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: 'retour' }, 'ref');
        expect(first.status).toBe('preview_required');
        if (first.status !== 'preview_required') return;
        expect(first).toMatchObject({ count: 1, currentDays: 90, newDays: 30 });
        expect(fake.rows('privacyRetentionOverride').length).toBe(1);
        // Un jeton pour une autre durée, ou d'une autre personne, ne confirme pas.
        const { signPreview } = await import('./previewToken.js');
        const wrong = signPreview({ kind: 'retention', actorId: 'ref', dataTypeId: TYPE, orgId: 'o1', count: 1, days: 45 }, svc.now).token;
        expect((await resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: 'retour', previewToken: wrong }, 'ref')).status).toBe('preview_required');
        expect((await resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: 'retour', previewToken: first.previewToken }, 'autre')).status).toBe('preview_required');
        expect(fake.rows('privacyRetentionOverride').length).toBe(1);
        const done = await resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: 'retour', previewToken: first.previewToken }, 'ref');
        expect(done).toEqual({ status: 'reset', removed: 1 });
        expect(fake.rows('privacyRetentionOverride')).toEqual([]);
    });

    test('PC126 : retirer le réglage global qui raccourcit passe aussi par l\'aperçu ; un réglage plus court se retire sans aperçu', async () => {
        await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 60, reason: 'allonger' }, 'ref');
        expect((await resetRetention(ops, { dataTypeId: TYPE, orgId: null, reason: 'retour' }, 'ref')).status).toBe('preview_required');
        // Un réglage plus COURT que le catalogue : le retirer allonge la durée, aucun aperçu.
        fake.rows('privacyRetentionOverride').length = 0;
        const short = await setRetention(ops, { dataTypeId: TYPE, orgId: 'o1', days: 10, reason: 'raccourcir' }, 'ref');
        if (short.status !== 'preview_required') throw new Error('aperçu attendu');
        await setRetention(ops, { dataTypeId: TYPE, orgId: 'o1', days: 10, reason: 'raccourcir', previewToken: short.previewToken }, 'ref');
        expect(await resetRetention(ops, { dataTypeId: TYPE, orgId: 'o1', reason: 'retour' }, 'ref')).toEqual({ status: 'reset', removed: 1 });
    });

    test('les aperçus de durée sont journalisés (retention.preview)', async () => {
        await setRetention(ops, { dataTypeId: TYPE, orgId: null, days: 10, reason: 'raccourcir' }, 'ref');
        expect(fake.rows('privacyAdminLog').map((row) => row.action)).toEqual(['retention.preview']);
        expect(fake.rows('privacyAdminLog')[0]).toMatchObject({ actorId: 'ref', dataTypeId: TYPE, reason: 'raccourcir' });
    });
});

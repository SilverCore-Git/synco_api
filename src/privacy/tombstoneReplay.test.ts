import { describe, expect, test } from 'bun:test';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { replayTombstones } from './tombstoneReplay.js';
import { subjectHash } from './subjectHash.js';

describe('rejeu des tombstones après restauration (R2)', () => {
    const setup = () => {
        const fake = new FakeDb();
        for (let i = 0; i < 2500; i++) fake.seed('user', { id: `u${String(i).padStart(5, '0')}` });
        for (const id of ['u00007', 'u01999', 'u02400', 'absent']) fake.seed('deletedSubject', { subjectHash: subjectHash(id), deletedAt: fake.now() });
        return fake;
    };

    test('aperçu : trouve les comptes restaurés, n’efface rien, ne rapporte que des empreintes', async () => {
        const fake = setup();
        const erased: string[] = [];
        const report = await replayTombstones(fake.asDb(), async (id) => { erased.push(id); }, { apply: false });
        expect(report.tombstones).toBe(4);
        expect(report.scannedUsers).toBe(2500);
        expect(report.matched.sort()).toEqual(['u00007', 'u01999', 'u02400'].map(subjectHash).sort());
        expect(erased).toEqual([]);
        expect(JSON.stringify(report)).not.toContain('u0');
    });

    test('--apply : chaque compte passe par le service ; refus et échecs rapportés sans arrêter la suite', async () => {
        const fake = setup();
        const erased: string[] = [];
        const report = await replayTombstones(fake.asDb(), async (id) => {
            if (id === 'u01999') throw Object.assign(new Error('refus'), { refusal: 'org_owner' });
            if (id === 'u02400') throw new TypeError('panne');
            erased.push(id);
        }, { apply: true, isRefusal: (e) => (e as { refusal?: string }).refusal ?? null });
        expect(erased).toEqual(['u00007']);
        expect(report.erased).toEqual([subjectHash('u00007')]);
        expect(report.refused).toEqual([{ hash: subjectHash('u01999'), code: 'org_owner' }]);
        expect(report.failed).toEqual([{ hash: subjectHash('u02400'), error: 'TypeError' }]);
    });

    test('sans tombstone : aucun compte lu', async () => {
        const fake = new FakeDb();
        fake.seed('user', { id: 'u' });
        expect((await replayTombstones(fake.asDb(), async () => {}, { apply: true })).scannedUsers).toBe(0);
    });
});

import { describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { deleteUserPolicyRows } from './featurePolicyCleanup.js';

// Suppression de compte et expulsion : lignes de politique de la personne (RGPD, 07 §10), sur la base en mémoire.

function world(): FakeDb {
    const fake = new FakeDb();
    for (const orgId of ['o1', 'o2']) {
        for (const userId of ['u1', 'u2']) {
            fake.seed('aiFeaturePolicyMember', { orgId, feature: 'autonomous_mode', userId });
            fake.seed('aiFeatureOptIn', { orgId, userId, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });
        }
    }
    return fake;
}

describe('deleteUserPolicyRows', () => {
    test('suppression du compte : lignes de liste et opt-in de la personne partent dans toutes les orgs, pas celles des autres', async () => {
        const fake = world();
        await deleteUserPolicyRows(fake.asDb(), 'u1');
        expect(fake.rows('aiFeaturePolicyMember').map((r) => r.userId)).toEqual(['u2', 'u2']);
        expect(fake.rows('aiFeatureOptIn').map((r) => r.userId)).toEqual(['u2', 'u2']);
    });

    test('expulsion : seulement l org visée', async () => {
        const fake = world();
        await deleteUserPolicyRows(fake.asDb(), 'u1', 'o1');
        expect(fake.rows('aiFeaturePolicyMember').map((r) => [r.orgId, r.userId])).toEqual([['o1', 'u2'], ['o2', 'u1'], ['o2', 'u2']]);
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(3);
    });
});

import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { deleteMemoryOf, deleteMemoryOfOrg, deleteMemoryOfUser } from './memoryLifecycle.js';

// Effacements explicites de la mémoire (15 §4.6) : aucun @relation vers User ni Organization, donc rien ne part tout seul.

let fake: FakeDb;
const seed = (userId: string, orgId: string, id: string): void => {
    fake.seed('aiMemoryKey', { userId, orgId, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
    fake.seed('aiMemoryCounter', { userId, orgId, lastMkVersion: 1 });
    fake.seed('aiMemoryEntry', { id, userId, orgId, mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt: new Date() });
};
const counters = () => fake.rows('aiMemoryCounter').map((c) => `${c.userId}@${c.orgId}`).sort();
const left = () => ({ entries: fake.rows('aiMemoryEntry').map((e) => e.id).sort(), keys: fake.rows('aiMemoryKey').map((k) => `${k.userId}@${k.orgId}`).sort() });

beforeEach(() => {
    fake = new FakeDb();
    seed('a', 'o1', 'a-o1');
    seed('a', 'o2', 'a-o2');
    seed('b', 'o1', 'b-o1');
});

describe('effacements explicites', () => {
    test('départ de l\'org : souvenirs et clé de la personne dans CETTE org seulement ; le compteur de versions reste', async () => {
        await deleteMemoryOf(fake.asDb(), 'o1', 'a');
        expect(counters()).toEqual(['a@o1', 'a@o2', 'b@o1']);
        expect(left()).toEqual({ entries: ['a-o2', 'b-o1'], keys: ['a@o2', 'b@o1'] });
    });

    test('suppression du compte : toutes ses orgs, jamais celles des autres ; son réglage aussi', async () => {
        fake.seed('aiMemoryPreference', { userId: 'a', disabled: true });
        fake.seed('aiMemoryPreference', { userId: 'b', disabled: true });
        await deleteMemoryOfUser(fake.asDb(), 'a');
        expect(fake.rows('aiMemoryPreference').map((p) => p.userId)).toEqual(['b']);
        expect(counters()).toEqual(['b@o1']);
        expect(left()).toEqual({ entries: ['b-o1'], keys: ['b@o1'] });
    });

    test('suppression de l\'org : tous ses souvenirs et toutes ses clés', async () => {
        await deleteMemoryOfOrg(fake.asDb(), 'o1');
        expect(counters()).toEqual(['a@o2']);
        expect(left()).toEqual({ entries: ['a-o2'], keys: ['a@o2'] });
    });
});

describe('câblage des effacements (fichiers que les tests ne peuvent pas exécuter sans base)', () => {
    const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

    test('revokeOrgMembership efface la mémoire DANS sa transaction, après les lignes de politique', () => {
        const src = read('services/membershipRevocation.ts');
        const tx = src.slice(src.indexOf('export async function revokeOrgMembership'));
        const optIn = tx.indexOf('tx.aiFeatureOptIn.deleteMany');
        const memory = tx.indexOf('deleteMemoryOf(tx, orgId, userId)');
        const end = tx.indexOf('REVOCATION_TX_TIMEOUT_MS');
        expect(optIn).toBeGreaterThan(0);
        expect(memory).toBeGreaterThan(optIn);
        expect(memory).toBeLessThan(end);
    });

    test('suppression de l\'org : la mémoire part dans la transaction de deleteOrganizationWithPolicies, avant l\'org', () => {
        const src = read('services/aiRuntime/featurePolicyCleanup.ts');
        const tx = src.slice(src.indexOf('deleteOrganizationWithPolicies'), src.indexOf('deleteUserPolicyRows'));
        expect(tx.indexOf('aiMemoryEntry.deleteMany')).toBeGreaterThan(0);
        expect(tx.indexOf('aiMemoryKey.deleteMany')).toBeGreaterThan(0);
        expect(tx.indexOf('aiMemoryCounter.deleteMany')).toBeGreaterThan(0);
        expect(tx.indexOf('aiMemoryKey.deleteMany')).toBeLessThan(tx.indexOf('organization.delete'));
    });

    test('suppression du compte : deleteMemoryOfUser dans la transaction locale', () => {
        const src = read('privacy/accountDeletion.ts');
        expect(src.slice(src.indexOf('async function deleteLocalRows'))).toContain('deleteMemoryOfUser(tx, userId)');
    });
});

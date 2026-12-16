import { describe, expect, test } from 'bun:test';
import getPermission, { invalidateAllPermissions, invalidateUserPermissions } from './getPermission.js';

// Cache de droits (30 s) : une cible sans organisation se met en cache (refus) sans toucher la base.

describe('cache de droits', () => {
    test('invalidateAllPermissions vide les entrées de tout le monde, pas seulement d\'un utilisateur (revue M5)', async () => {
        invalidateAllPermissions();
        await getPermission('u1', {});
        await getPermission('u2', {});
        await getPermission('u3', { spaceId: undefined, threadId: undefined });
        invalidateUserPermissions('u1');
        expect(invalidateAllPermissions()).toBe(2);
        expect(invalidateAllPermissions()).toBe(0);
    });
});

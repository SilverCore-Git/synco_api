import { beforeEach, describe, expect, test } from 'bun:test';
import type { PermissionResult } from '@/utils/getPermission.js';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { listSpaceMemberKeys, type SpaceMemberKeysDeps } from './spaceMemberKeysService.js';

// Logique de GET /api/spaces/:spaceId/members-keys extraite en service (L03d, Q23 b) : réponses
// et contrôles inchangés pour la route HTTP.

let fake: FakeDb;
let deps: SpaceMemberKeysDeps;

beforeEach(() => {
    fake = new FakeDb();
    seedWorld(fake);
    deps = {
        db: async () => fake.asDb(),
        async getPermission(userId, { spaceId }) {
            const orgId = fake.rows('workSpace').find((s) => s.id === spaceId)?.orgId;
            const m = fake.rows('orgMember').find((r) => r.userId === userId && r.organizationId === orgId);
            return m ? ({ role: String(m.role), isOwner: false, canWrite: true, isTargetOwner: false, permissions: {} } as unknown as PermissionResult) : null;
        },
    };
});

describe('listSpaceMemberKeys', () => {
    test('membres de l’espace avec leurs clés publiques', async () => {
        expect(await listSpaceMemberKeys(W.A, W.S1, deps)).toEqual({ ok: true, data: [{ id: W.A, publicKey: `pk-${W.A}`, publicSignKey: `spk-${W.A}` }] });
    });

    test('hors de l’org → 403 Unauthorized ; espace inconnu → 403 (pas de permission), comme la route', async () => {
        expect(await listSpaceMemberKeys(W.C, W.S1, deps)).toEqual({ ok: false, status: 403, error: 'Unauthorized' });
        expect(await listSpaceMemberKeys(W.A, 'nope', deps)).toEqual({ ok: false, status: 403, error: 'Unauthorized' });
    });

    test('permission accordée mais espace absent → 404 Workspace not found', async () => {
        const d = { ...deps, getPermission: async () => ({}) as PermissionResult };
        expect(await listSpaceMemberKeys(W.A, 'nope', d)).toEqual({ ok: false, status: 404, error: 'Workspace not found' });
    });
});

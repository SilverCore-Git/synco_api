import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_KINDS, configAllowed, configMetaSchema, configRequirement, firstForbiddenConfigAction, type ConfigMeta } from './actionPlanConfig.js';
import type { PermissionResult } from '@/utils/getPermission.js';

// Vecteurs L17-conf (copie de synco_ai_runtime/docs/plan/vectors/org-config-kinds.json) : table des permissions des
// kinds de configuration et cas rejoués (refus au dépôt du plan, 15 §13.3 point 1).

interface Vectors {
    permissions: Record<string, { permissions?: string[]; policy?: string; onlyWhenEnabled?: boolean }>;
    permissionCases: Array<{ name: string; config: ConfigMeta; user: { isOwner: boolean; permissions: string[] }; allowedPolicies: string[]; expect: 'allowed' | 'permission_required' }>;
}
const V = JSON.parse(readFileSync(join(import.meta.dir, '../../../tests/vectors/org-config/org-config-kinds.json'), 'utf8')) as Vectors;

const permOf = (u: { isOwner: boolean; permissions: string[] }): Pick<PermissionResult, 'isOwner' | 'permissions'> => ({
    isOwner: u.isOwner,
    permissions: Object.fromEntries(u.permissions.map((p) => [p, true])) as unknown as PermissionResult['permissions'],
});

describe('kinds de configuration : permission au dépôt (vecteur org-config-kinds.json)', () => {
    test('la table du vecteur couvre exactement les dix kinds', () => {
        expect(Object.keys(V.permissions).sort()).toEqual([...CONFIG_KINDS].sort());
        for (const kind of CONFIG_KINDS) {
            const want = V.permissions[kind];
            const meta = (kind === 'ai.self.opt_in' ? { kind, feature: 'web_access', enabled: true } : { kind }) as ConfigMeta;
            const got = configRequirement(meta);
            if (want.permissions) expect(got).toEqual({ permissions: want.permissions as never });
            else if (want.policy) expect(got).toEqual({ policy: (want.policy === '$feature' ? 'web_access' : want.policy) as never });
            else expect(got).toEqual({ none: true });
        }
    });

    for (const c of V.permissionCases) {
        test(c.name, async () => {
            const meta = configMetaSchema.parse(c.config);
            const got = await configAllowed(meta, permOf(c.user), async (f) => c.allowedPolicies.includes(f));
            expect(got ? 'allowed' : 'permission_required').toBe(c.expect);
        });
    }

    test('sans appartenance à l’org : refus, quel que soit le kind', async () => {
        for (const kind of CONFIG_KINDS) {
            const meta = (kind === 'ai.self.opt_in' ? { kind, feature: 'autonomous_mode', enabled: false } : { kind }) as ConfigMeta;
            expect(await configAllowed(meta, null, async () => true)).toBe(false);
        }
    });

    test('première action refusée dans l’ordre de n ; politique lue une seule fois', async () => {
        let reads = 0;
        const n = await firstForbiddenConfigAction(
            [{ n: 3, config: { kind: 'org.ai.policy.update' } }, { n: 1 }, { n: 2, config: { kind: 'personal_provider.upsert' } }, { n: 4, config: { kind: 'personal_provider.key.set' } }],
            permOf({ isOwner: false, permissions: [] }),
            async () => { reads++; return true; },
        );
        expect(n).toBe(3);
        expect(reads).toBe(1);
    });

    test('métadonnée stricte : opt-in sans fonctionnalité, kind inconnu ou champ en plus refusés', () => {
        expect(configMetaSchema.safeParse({ kind: 'ai.self.opt_in' }).success).toBe(false);
        expect(configMetaSchema.safeParse({ kind: 'ai.self.opt_in', feature: 'subagents', enabled: true }).success).toBe(false);
        expect(configMetaSchema.safeParse({ kind: 'server.call' }).success).toBe(false);
        expect(configMetaSchema.safeParse({ kind: 'org.ai.key.set', provider: 'openai' }).success).toBe(false);
    });
});

import { describe, expect, test } from 'bun:test';
import { ORG_MEMBER_LIMIT } from '@/config/orgLimits.js';
import { isUnconsumed, orgMemberLimitBody } from './orgMemberLimit.js';

// Sans base : le décompte lui-même est couvert par orgMemberLimit.db.test.ts.

describe('limite de membres (PC30) — sans base', () => {
    test('la limite vaut 1 000', () => {
        expect(ORG_MEMBER_LIMIT).toBe(1000);
    });

    test('forme exacte du refus : 409 { error: "org_member_limit", limit: 1000 }', () => {
        expect(orgMemberLimitBody()).toEqual({ error: 'org_member_limit', limit: 1000 });
        expect(orgMemberLimitBody(3)).toEqual({ error: 'org_member_limit', limit: 3 });
    });

    test('une invitation consommée (uses >= maxUses) ne compte plus, une illimitée oui', () => {
        expect(isUnconsumed({ uses: 0, maxUses: 1 })).toBe(true);
        expect(isUnconsumed({ uses: 1, maxUses: 1 })).toBe(false);
        expect(isUnconsumed({ uses: 5, maxUses: null })).toBe(true);
    });
});

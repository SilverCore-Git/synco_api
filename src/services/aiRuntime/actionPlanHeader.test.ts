import { describe, expect, spyOn, test } from 'bun:test';
import type { Request } from 'express';
import { parsePlanHeader } from './actionPlanSchemas.js';
import { recordPlanOutputFromRequest } from './actionPlanHeader.js';

// En-tête X-Synco-Plan (12 §8.5) : forme stricte `<planId>/<n>` ; sans en-tête valide, aucune lecture de base.

describe('X-Synco-Plan', () => {
    test.each([
        ['5b1c2d3e-4f50-4a61-8b72-938495a6b7c8/3', { planId: '5b1c2d3e-4f50-4a61-8b72-938495a6b7c8', n: 3 }],
        ['p/100', { planId: 'p', n: 100 }],
    ])('forme valide %s', (value, expected) => {
        expect(parsePlanHeader(value)).toEqual(expected);
    });

    test.each([undefined, '', 'p', 'p/', '/3', 'p/0', 'p/101', 'p/03', 'p/-1', 'p/1/2', 'p q/1', 'a'.repeat(65) + '/1', 'p/1 '])('forme refusée %p', (value) => {
        expect(parsePlanHeader(value)).toBeNull();
    });

    test('en-tête absent, malformé ou requête sans utilisateur : rien à faire, aucune erreur journalisée', async () => {
        const err = spyOn(console, 'error').mockImplementation(() => {});
        const req = (header: string | undefined, user: boolean) => ({ header: () => header, user: user ? { sub: 'u' } : undefined }) as unknown as Request;
        await recordPlanOutputFromRequest(req(undefined, true), { id: 'x' });
        await recordPlanOutputFromRequest(req('mauvais', true), { id: 'x' });
        await recordPlanOutputFromRequest(req('p/1', false), { id: 'x' });
        expect(err).not.toHaveBeenCalled();
        err.mockRestore();
    });
});

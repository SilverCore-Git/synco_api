import { describe, expect, test } from 'bun:test';
import { PREVIEW_TTL_MS, signPreview, verifyPreview } from './previewToken.js';

const NOW = new Date('2026-12-01T10:00:00.000Z');
const claims = { kind: 'purge' as const, actorId: 'admin', dataTypeId: 'notifications', orgId: null, count: 12, cutoff: NOW.toISOString() };

describe("jeton d'aperçu", () => {
    test('un jeton valide rend ce qui a été annoncé', () => {
        const { token } = signPreview(claims, NOW);
        expect(verifyPreview(token, 'purge', 'admin', NOW)).toMatchObject({ dataTypeId: 'notifications', count: 12, cutoff: NOW.toISOString() });
    });

    test('refusé : autre personne, autre usage, expiré, falsifié, forme invalide', () => {
        const { token } = signPreview(claims, NOW);
        expect(verifyPreview(token, 'purge', 'autre', NOW)).toBeNull();
        expect(verifyPreview(token, 'retention', 'admin', NOW)).toBeNull();
        expect(verifyPreview(token, 'purge', 'admin', new Date(NOW.getTime() + PREVIEW_TTL_MS + 1))).toBeNull();
        const [payload, signature] = token.split('.');
        const forged = Buffer.from(JSON.stringify({ ...claims, count: 999_999, exp: NOW.getTime() + PREVIEW_TTL_MS })).toString('base64url');
        expect(verifyPreview(`${forged}.${signature}`, 'purge', 'admin', NOW)).toBeNull();
        expect(verifyPreview(`${payload}.`, 'purge', 'admin', NOW)).toBeNull();
        expect(verifyPreview(undefined, 'purge', 'admin', NOW)).toBeNull();
        expect(verifyPreview(`${token}.x`, 'purge', 'admin', NOW)).toBeNull();
    });

    test('valable exactement 10 minutes', () => {
        const { token, expiresAt } = signPreview(claims, NOW);
        expect(expiresAt.getTime() - NOW.getTime()).toBe(10 * 60_000);
        expect(verifyPreview(token, 'purge', 'admin', expiresAt)).not.toBeNull();
    });
});

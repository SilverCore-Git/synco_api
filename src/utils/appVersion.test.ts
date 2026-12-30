import { afterEach, describe, expect, test } from 'bun:test';
import { appTooOldBody, isAppTooOld, normalizeAppVersion, requiredAppVersion } from './appVersion.js';

const before = process.env.APP_REQUIRED_VERSION;
afterEach(() => {
    if (before === undefined) delete process.env.APP_REQUIRED_VERSION;
    else process.env.APP_REQUIRED_VERSION = before;
});

describe('version exigée de l\'app (D59)', () => {
    test('réglage absent ou illisible : aucun refus, même sans version annoncée', () => {
        for (const v of [undefined, '', 'abc', '1.2']) {
            if (v === undefined) delete process.env.APP_REQUIRED_VERSION; else process.env.APP_REQUIRED_VERSION = v;
            expect(requiredAppVersion()).toBe('0.0.0');
            expect(isAppTooOld(undefined)).toBe(false);
            expect(isAppTooOld('0.0.1')).toBe(false);
        }
    });
    test('version absente, illisible ou répétée : refusée', () => {
        for (const v of [undefined, null, '', 'abc', '1.12', ['1.13.0', '1.13.0'], 1]) expect(isAppTooOld(v, '1.12.0')).toBe(true);
    });
    test('comparaison numérique', () => {
        for (const v of ['1.11.9', '1.9.0', '0.99.0', 'v1.11.2']) expect(isAppTooOld(v, '1.12.0')).toBe(true);
        for (const v of ['1.12.0', '1.12.1', '1.100.0', '2.0.0', 'v1.12.0+abc']) expect(isAppTooOld(v, '1.12.0')).toBe(false);
    });
    test('normalisation et corps de la réponse', () => {
        expect(normalizeAppVersion(' v1.02.3-beta ')).toBe('1.2.3');
        process.env.APP_REQUIRED_VERSION = '1.12.0';
        expect(appTooOldBody()).toMatchObject({ code: 'APP_TOO_OLD', requiredVersion: '1.12.0' });
    });
});

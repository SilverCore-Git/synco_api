import { describe, expect, test } from 'bun:test';
import { clampOfficeModule, isOfficeModuleOn, readActiveModules } from './officeModule.js';

describe('module Office (bêta)', () => {
    test('actif seulement si disponible, allumé et le module Fichiers actif', () => {
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: { office: true } })).toBe(true);
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: { office: true, files: true } })).toBe(true);
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: { office: false } })).toBe(false);
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: {} })).toBe(false);
        expect(isOfficeModuleOn({ features: ['files'], activeModules: { office: true } })).toBe(false);
    });

    test('éteint si le module Fichiers est retiré ou éteint', () => {
        expect(isOfficeModuleOn({ features: ['office'], activeModules: { office: true } })).toBe(false);
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: { office: true, files: false } })).toBe(false);
    });

    test('seul le booléen true allume le module', () => {
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: { office: 'true' } })).toBe(false);
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: { office: 1 } })).toBe(false);
    });

    test('activeModules ancien format (chaîne JSON) et valeurs absentes', () => {
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: '{"office":true}' })).toBe(true);
        expect(isOfficeModuleOn({ features: ['files', 'office'], activeModules: 'pas du json' })).toBe(false);
        expect(isOfficeModuleOn({ features: null, activeModules: null })).toBe(false);
        expect(isOfficeModuleOn(null)).toBe(false);
        expect(readActiveModules('[1,2]')).toEqual({});
    });

    test("clampOfficeModule : la valeur enregistrée ne dépasse jamais ce que l'administrateur autorise", () => {
        expect(clampOfficeModule(['files', 'office'], { office: true })).toBe(true);
        expect(clampOfficeModule(['files', 'office'], {})).toBe(false);
        expect(clampOfficeModule(['files'], { office: true })).toBe(false);
        expect(clampOfficeModule(['files', 'office'], { office: true, files: false })).toBe(false);
        expect(clampOfficeModule(null, { office: true })).toBe(false);
    });
});

import { describe, expect, test } from 'bun:test';
import { isWhiteboardModuleOn } from './whiteboardModule.js';

describe('module Tableau blanc', () => {
    test('actif seulement si disponible (features) ET allumé (activeModules)', () => {
        expect(isWhiteboardModuleOn({ features: ['whiteboard'], activeModules: { whiteboard: true } })).toBe(true);
        expect(isWhiteboardModuleOn({ features: ['whiteboard'], activeModules: { whiteboard: false } })).toBe(false);
        expect(isWhiteboardModuleOn({ features: ['whiteboard'], activeModules: {} })).toBe(false);
        expect(isWhiteboardModuleOn({ features: ['todo'], activeModules: { whiteboard: true } })).toBe(false);
    });
    test('activeModules ancien format (chaîne JSON) et valeurs absentes', () => {
        expect(isWhiteboardModuleOn({ features: ['whiteboard'], activeModules: '{"whiteboard":true}' })).toBe(true);
        expect(isWhiteboardModuleOn({ features: ['whiteboard'], activeModules: 'pas du json' })).toBe(false);
        expect(isWhiteboardModuleOn({ features: null, activeModules: null })).toBe(false);
        expect(isWhiteboardModuleOn(null)).toBe(false);
    });
});

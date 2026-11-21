import { describe, expect, test } from 'bun:test';
import { DISPLAY_NAME_MAX, safeDisplayName } from './runtimeDirectory.js';

// PC17 (L03d) : nom d'affichage servi au dashboard du runtime — jamais l'e-mail.
describe('safeDisplayName', () => {
    test('nom, puis pseudo ; jamais une adresse e-mail', () => {
        expect(safeDisplayName({ name: 'Alice Martin', pseudo: 'alice', email: 'a@x.fr' })).toBe('Alice Martin');
        expect(safeDisplayName({ name: 'a@x.fr', pseudo: 'alice', email: 'a@x.fr' })).toBe('alice');
        expect(safeDisplayName({ name: 'A@X.FR', pseudo: null, email: 'a@x.fr' })).toBeNull();
        expect(safeDisplayName({ name: 'autre@ailleurs.fr', pseudo: '', email: 'a@x.fr' })).toBeNull();
        expect(safeDisplayName({ name: '   ', pseudo: undefined, email: null })).toBeNull();
    });

    test('caractères de contrôle neutralisés, longueur bornée', () => {
        expect(safeDisplayName({ name: 'Al\u0000ice\nMartin ' })).toBe('Al ice Martin');
        expect(Array.from(safeDisplayName({ name: 'é'.repeat(500) })!)).toHaveLength(DISPLAY_NAME_MAX);
    });
});

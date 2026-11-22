import { describe, expect, test } from 'bun:test';
import { DATA_CATALOG } from './catalog.js';
import {
    applyToPage,
    BLOCK_END,
    DATA_BLOCK_START,
    PageMarkerError,
    PROCESSORS_BLOCK_START,
    publicDataTypes,
    publicProcessors,
    renderDataSection,
    renderProcessorsSection,
    renderStandalone,
    TO_VALIDATE,
} from './publicPage.js';

describe('page RGPD publique (privacy:page)', () => {
    test('une ligne par type contenant une donnée personnelle', () => {
        const section = renderDataSection();
        const rows = section.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Donnée |'));
        expect(rows.length).toBe(publicDataTypes().length);
        expect(publicDataTypes().length).toBe(DATA_CATALOG.filter((entry) => entry.personal !== 'none').length);
        expect(section).toContain('| Notifications | Vous prévenir |');
        expect(section).toContain('Lues : 35 jours · non lues : 180 jours');
        expect(section).not.toContain("Limites du compte");
    });

    test('toute base légale non relue porte la marque du juriste', () => {
        for (const line of renderDataSection().split('\n').filter((candidate) => candidate.startsWith('| ') && !candidate.startsWith('| Donnée |'))) {
            expect(line.split(' | ')[2]).toContain(TO_VALIDATE);
        }
    });

    test('prestataires publics utilisés seulement, composants internes exclus', () => {
        const ids = publicProcessors().map((processor) => processor.id);
        expect(ids).toContain('fcm');
        expect(ids).toContain('ui_avatars');
        expect(ids).not.toContain('cdn');
        expect(ids).not.toContain('keyguard');
        expect(renderProcessorsSection()).toContain('| Google Firebase (FCM) |');
    });

    test('les barres verticales sont échappées', () => {
        const [first] = DATA_CATALOG;
        const section = renderDataSection([{ ...first, label: 'a | b' }]);
        expect(section).toContain('a \\| b');
    });

    test('mise à jour d\'une page : seuls les blocs GÉNÉRÉ changent', () => {
        const page = [
            '# Titre',
            'Texte rédigé.',
            `${DATA_BLOCK_START} : extrait. -->`,
            '| ancien |',
            BLOCK_END,
            'Entre les deux.',
            `${PROCESSORS_BLOCK_START} -->`,
            '| ancien |',
            BLOCK_END,
            'Fin.',
        ].join('\n');
        const updated = applyToPage(page);
        expect(updated).not.toContain('| ancien |');
        expect(updated).toContain('Texte rédigé.');
        expect(updated).toContain('Entre les deux.');
        expect(updated.endsWith('Fin.')).toBe(true);
        expect(applyToPage(updated)).toBe(updated);
    });

    test('marqueur absent : erreur explicite, rien d\'écrit', () => {
        expect(() => applyToPage('# Sans marqueur')).toThrow(PageMarkerError);
    });

    test('sortie autonome réutilisable comme page', () => {
        const standalone = renderStandalone();
        expect(applyToPage(standalone)).toBe(standalone);
    });
});

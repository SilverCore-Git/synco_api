import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_CATALOG } from './catalog.js';
import {
    applyToPage,
    BLOCK_END,
    DATA_BLOCK_START,
    findInternalMarks,
    PageMarkerError,
    PROCESSORS_BLOCK_START,
    publicDataTypes,
    PENDING_PURGE_MENTION,
    publicProcessors,
    renderDataSection,
    renderProcessorsSection,
    renderStandalone,
    retentionText,
    TO_VALIDATE,
} from './publicPage.js';

describe('page RGPD publique (privacy:page)', () => {
    test('une ligne par type contenant une donnée personnelle', () => {
        const section = renderDataSection();
        const rows = section.split('\n').filter((line) => line.startsWith('| ') && !line.startsWith('| Donnée |'));
        expect(rows.length).toBe(publicDataTypes().length);
        expect(publicDataTypes().length).toBe(DATA_CATALOG.filter((entry) => entry.personal !== 'none').length);
        expect(section).toContain('| Notifications | Vous prévenir |');
        // R1 : la purge des notifications tourne, la durée est un fait ; celle des rapports d'activité reste « prévue ».
        expect(section).toContain('| Lues : 35 jours · non lues : 180 jours |');
        expect(section).not.toContain('Durée prévue : lues : 35 jours');
        expect(section).toContain('Durée prévue : tant que le rapport est actif ; 90 jours après sa date de fin (suppression automatique en cours de mise en place)');
        expect(section).not.toContain("Limites du compte");
    });

    test('une purge non active ne produit jamais une durée présentée comme acquise', () => {
        const rows = renderDataSection().split('\n');
        for (const entry of publicDataTypes()) {
            const pending = entry.purgeStatus === 'missing' || entry.purgeStatus === 'not_scheduled' || entry.purgeStatus === 'planned';
            const line = rows.find((candidate) => candidate.startsWith(`| ${entry.label} |`));
            expect(line, entry.id).toBeDefined();
            const duration = line?.split(' | ')[3] ?? '';
            if (pending) {
                expect(duration.startsWith('Durée prévue : '), entry.id).toBe(true);
                expect(duration, entry.id).toContain(PENDING_PURGE_MENTION);
            } else {
                expect(duration, entry.id).not.toContain(PENDING_PURGE_MENTION);
            }
        }
        const [first] = DATA_CATALOG;
        for (const purgeStatus of ['missing', 'not_scheduled', 'planned'] as const) {
            expect(retentionText({ ...first, purgeStatus })).toContain(PENDING_PURGE_MENTION);
        }
        expect(retentionText({ ...first, purgeStatus: 'running' })).toBe(first.retention.summary);
    });

    test('toute base légale non relue porte la marque du juriste', () => {
        for (const line of renderDataSection().split('\n').filter((candidate) => candidate.startsWith('| ') && !candidate.startsWith('| Donnée |'))) {
            expect(line.split(' | ')[2]).toContain(TO_VALIDATE);
        }
    });

    test('prestataires publics utilisés seulement, composants internes exclus', () => {
        const ids = publicProcessors().map((processor) => processor.id);
        expect(ids).toContain('fcm');
        expect(ids).not.toContain('ui_avatars');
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

    test('marques internes repérées, sans doublon', () => {
        expect(findInternalMarks('a [À VÉRIFIER : x] b [À VALIDER PAR UN JURISTE] c [À VALIDER PAR UN JURISTE] [DATE]')).toEqual([
            '[À VÉRIFIER : x]',
            '[À VALIDER PAR UN JURISTE]',
        ]);
        expect(findInternalMarks('| Notifications | Vous prévenir |')).toEqual([]);
    });

    test('privacy:page refuse un texte publié qui garde une marque ; --draft les garde visibles', () => {
        const script = new URL('../../scripts/privacy-page.ts', import.meta.url).pathname;
        const dir = mkdtempSync(join(tmpdir(), 'privacy-page-'));
        try {
            const out = join(dir, 'page.md');
            const refused = Bun.spawnSync([process.execPath, script, '--out', out]);
            expect(refused.exitCode).toBe(1);
            const stderr = refused.stderr.toString();
            expect(stderr).toContain('[À VALIDER PAR UN JURISTE]');
            expect(stderr).toContain('[À VÉRIFIER');
            expect(() => readFileSync(out)).toThrow();

            const draft = Bun.spawnSync([process.execPath, script, '--draft', '--out', out]);
            expect(draft.exitCode).toBe(0);
            expect(readFileSync(out, 'utf8')).toBe(renderStandalone());
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

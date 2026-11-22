/**
 * Génère les parties « catalogue » de la page RGPD publique depuis src/privacy/catalog.ts
 * (conception C2_page_rgpd_site.md, lot R0). Aucune base de données n'est lue.
 *
 *   bun run privacy:page                      → les deux blocs, sur la sortie standard
 *   bun run privacy:page --out page.md        → les deux blocs, dans page.md
 *   bun run privacy:page --update page.md     → remplace les blocs GÉNÉRÉ d'une page existante,
 *                                               le texte rédigé à la main reste intact
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { applyToPage, PageMarkerError, renderStandalone } from '../src/privacy/publicPage.js';

function usage(): never {
    console.error('usage : bun run privacy:page [--out <fichier.md> | --update <page.md>]');
    process.exit(2);
}

const [flag, path, ...rest] = process.argv.slice(2);
if (rest.length > 0) usage();

if (flag === undefined) {
    process.stdout.write(renderStandalone());
} else if (flag === '--out' && path) {
    writeFileSync(path, renderStandalone());
    console.error(`écrit : ${path}`);
} else if (flag === '--update' && path) {
    try {
        writeFileSync(path, applyToPage(readFileSync(path, 'utf8')));
        console.error(`mis à jour : ${path}`);
    } catch (error) {
        if (error instanceof PageMarkerError) {
            console.error(error.message);
            process.exit(1);
        }
        throw error;
    }
} else {
    usage();
}

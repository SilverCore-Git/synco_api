/**
 * Génère les parties « catalogue » de la page RGPD publique depuis src/privacy/catalog.ts
 * (conception C2_page_rgpd_site.md, lot R0). Aucune base de données n'est lue.
 *
 *   bun run privacy:page [--draft]                    → les deux blocs, sur la sortie standard
 *   bun run privacy:page [--draft] --out page.md      → les deux blocs, dans page.md
 *   bun run privacy:page [--draft] --update page.md   → remplace les blocs GÉNÉRÉ d'une page
 *                                                       existante, le texte rédigé reste intact
 *
 * Sans `--draft`, le texte produit ne doit contenir AUCUNE marque interne ([À VÉRIFIER …],
 * [À VALIDER PAR UN JURISTE]) : sinon rien n'est écrit, la liste des marques part sur la sortie
 * d'erreur et le code de sortie vaut 1. `--draft` les garde visibles, pour la relecture.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { applyToPage, findInternalMarks, PageMarkerError, renderStandalone } from '../src/privacy/publicPage.js';

function usage(): never {
    console.error('usage : bun run privacy:page [--draft] [--out <fichier.md> | --update <page.md>]');
    process.exit(2);
}

const args = process.argv.slice(2);
const draft = args.includes('--draft');
const [flag, path, ...rest] = args.filter((arg) => arg !== '--draft');
if (rest.length > 0) usage();
if (flag !== undefined && (flag !== '--out' && flag !== '--update' || !path)) usage();

let text: string;
try {
    text = flag === '--update' && path ? applyToPage(readFileSync(path, 'utf8')) : renderStandalone();
} catch (error) {
    if (error instanceof PageMarkerError) {
        console.error(error.message);
        process.exit(1);
    }
    throw error;
}

const marks = findInternalMarks(text);
if (!draft && marks.length > 0) {
    console.error(`privacy:page : ${marks.length} marque(s) interne(s), rien n'est écrit (--draft pour un brouillon) :`);
    for (const mark of marks) console.error(`  ${mark}`);
    process.exit(1);
}

if (flag === undefined) {
    process.stdout.write(text);
} else if (path) {
    writeFileSync(path, text);
    console.error(`${flag === '--update' ? 'mis à jour' : 'écrit'} : ${path}${draft ? ' (brouillon)' : ''}`);
}

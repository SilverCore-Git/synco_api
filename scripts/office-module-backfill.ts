/**
 * Module « Office » (bêta) : les organisations créées avant lui n'ont pas `office` dans `features`, la carte du module
 * est donc verrouillée dans leurs paramètres. Ce script le rend disponible, sans l'allumer : pendant la bêta,
 * l'organisation choisit de l'essayer (Paramètres › Modules). Une valeur déjà présente dans `activeModules` est gardée.
 *
 *   bun run office:module-backfill            → aperçu : comptes seulement (rien n'est modifié)
 *   bun run office:module-backfill --apply    → écrit
 *
 * Idempotent, sans SQL brut. La sortie ne contient que des nombres. Code de sortie 1 si une ligne a échoué.
 */

import { prisma } from '../src/lib/prisma.js';
import { OFFICE_MODULE, readActiveModules } from '../src/middleware/officeModule.js';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--apply')) {
    console.error('usage : bun run office:module-backfill [--apply]');
    process.exit(2);
}
const apply = args.includes('--apply');

const orgs = await prisma.organization.findMany({
    where: { NOT: { features: { has: OFFICE_MODULE } } },
    select: { id: true, activeModules: true },
});

let updated = 0;
let failed = 0;
for (const org of orgs) {
    // Copie : on écrit toujours un objet, même si l'ancien format était une chaîne JSON.
    const modules = { ...readActiveModules(org.activeModules) };
    if (!(OFFICE_MODULE in modules)) modules[OFFICE_MODULE] = false;
    if (!apply) continue;
    try {
        await prisma.organization.update({
            where: { id: org.id },
            data: { features: { push: OFFICE_MODULE }, activeModules: modules as object },
        });
        updated++;
    } catch {
        failed++;
    }
}

console.log(JSON.stringify({ mode: apply ? 'apply' : 'apercu', organisationsConcernees: orgs.length, misesAJour: updated, echecs: failed }, null, 2));
await prisma.$disconnect();
process.exit(failed > 0 ? 1 : 0);

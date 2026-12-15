/**
 * Module « Tableau blanc » : les organisations créées avant lui n'ont pas `whiteboard` dans `features`, la carte du
 * module est donc verrouillée dans leurs paramètres. Ce script l'ajoute et allume le module (comportement d'avant :
 * le tableau blanc était disponible partout), sauf si l'organisation l'a déjà explicitement éteint.
 *
 *   bun run whiteboard:module-backfill            → aperçu : comptes seulement (rien n'est modifié)
 *   bun run whiteboard:module-backfill --apply    → écrit
 *
 * Idempotent, sans SQL brut. La sortie ne contient que des nombres. Code de sortie 1 si une ligne a échoué.
 */

import { prisma } from '../src/lib/prisma.js';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--apply')) {
    console.error('usage : bun run whiteboard:module-backfill [--apply]');
    process.exit(2);
}
const apply = args.includes('--apply');

// Ancien format possible : activeModules stocké en chaîne JSON. On le lit, on écrit toujours un objet.
const readModules = (raw: unknown): Record<string, unknown> => {
    if (typeof raw === 'string') {
        try {
            const parsed = JSON.parse(raw);
            return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
        } catch {
            return {};
        }
    }
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
};

const orgs = await prisma.organization.findMany({
    where: { NOT: { features: { has: 'whiteboard' } } },
    select: { id: true, activeModules: true },
});

let updated = 0;
let failed = 0;
for (const org of orgs) {
    const modules = readModules(org.activeModules);
    if (!('whiteboard' in modules)) modules.whiteboard = true;
    if (!apply) continue;
    try {
        await prisma.organization.update({
            where: { id: org.id },
            data: { features: { push: 'whiteboard' }, activeModules: modules as object },
        });
        updated++;
    } catch {
        failed++;
    }
}

console.log(JSON.stringify({ mode: apply ? 'apply' : 'apercu', organisationsConcernees: orgs.length, misesAJour: updated, echecs: failed }, null, 2));
await prisma.$disconnect();
process.exit(failed > 0 ? 1 : 0);

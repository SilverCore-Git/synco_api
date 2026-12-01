/**
 * Rattrape l'index de recherche chiffré d'avant le lot R7 (empreinte de resourceId, entrées de messages supprimés).
 *
 *   bun run privacy:search-index-backfill            → aperçu : comptes seulement (rien n'est modifié)
 *   bun run privacy:search-index-backfill --apply    → écrit
 *
 * À lancer APRÈS `prisma db push` (colonnes resourceIdHash et keyVersion). Idempotent, par lots, sans SQL brut.
 * La sortie ne contient que des nombres. Code de sortie 1 si une ligne a échoué.
 */

import { prisma } from '../src/lib/prisma.js';
import { backfillSearchIndex } from '../src/privacy/searchIndexBackfill.js';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--apply')) {
    console.error('usage : bun run privacy:search-index-backfill [--apply]');
    process.exit(2);
}
const apply = args.includes('--apply');
const report = await backfillSearchIndex(prisma, { apply });
console.log(JSON.stringify({ mode: apply ? 'apply' : 'apercu', ...report }, null, 2));
await prisma.$disconnect();
process.exit(report.failed > 0 ? 1 : 0);

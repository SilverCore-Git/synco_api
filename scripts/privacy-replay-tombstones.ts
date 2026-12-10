/**
 * Rejoue les effacements de comptes après une restauration de sauvegarde (R2, C2 §12).
 *
 *   bun run privacy:replay-tombstones            → aperçu : nombre de comptes à effacer (rien n'est modifié)
 *   bun run privacy:replay-tombstones --apply    → efface ces comptes par le service unique (accountDeletion.ts)
 *
 * À lancer sur la base restaurée AVANT la remise en service. Keycloak est restauré à part : sa
 * suppression est tentée « au mieux » (un compte déjà absent n'arrête rien). La sortie ne contient
 * que des empreintes. Code de sortie 1 si un effacement a échoué ou a été refusé.
 */

import { AccountDeletionRefused, defaultAccountDeletionDeps, deleteAccount } from '../src/privacy/accountDeletion.js';
import { replayTombstones } from '../src/privacy/tombstoneReplay.js';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--apply')) {
    console.error('usage : bun run privacy:replay-tombstones [--apply]');
    process.exit(2);
}
const apply = args.includes('--apply');

const deps = await defaultAccountDeletionDeps();
const report = await replayTombstones(deps.db, async (userId) => {
    await deleteAccount(userId, { identity: 'best_effort' }, deps);
}, {
    apply,
    isRefusal: (error) => (error instanceof AccountDeletionRefused ? error.code : null),
});

console.log(JSON.stringify({ mode: apply ? 'apply' : 'apercu', ...report }, null, 2));
await deps.db.$disconnect();
process.exit(report.failed.length > 0 || report.refused.length > 0 ? 1 : 0);

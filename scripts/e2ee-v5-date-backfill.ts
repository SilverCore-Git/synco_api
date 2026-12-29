/**
 * Comptes déjà en E2EE v5 avant la colonne `e2eeV5At` (création ou réinitialisation pendant les phases P2 et P3) : sans
 * cette date, le serveur les compterait comme retardataires à l'échéance. À lancer après `prisma db push`, avant
 * d'ouvrir la migration.
 *
 *   bun run e2ee:v5-date-backfill            → aperçu : comptes seulement (rien n'est modifié)
 *   bun run e2ee:v5-date-backfill --apply    → écrit
 *
 * Marque aussi `pq` les copies de clés de salon et d'espace déjà scellées en ML-KEM. Idempotent, sans SQL brut ; la
 * sortie ne contient que des nombres.
 */
import { prisma } from '../src/lib/prisma.js';
import { e2eeVersionOf } from '../src/utils/e2eeVersion.js';
import { isPqSealed } from '../src/utils/sealFormat.js';

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--apply')) {
    console.error('usage : bun run e2ee:v5-date-backfill [--apply]');
    process.exit(2);
}
const apply = args.includes('--apply');
const BATCH = 500;

/** Parcourt une table par lots triés par identifiant ; rend les identifiants retenus. */
async function scan<T extends { id: string }>(page: (after: string | undefined) => Promise<T[]>, keep: (row: T) => boolean, write: (ids: string[]) => Promise<unknown>): Promise<number> {
    let found = 0;
    let after: string | undefined;
    for (;;) {
        const rows = await page(after);
        const ids = rows.filter(keep).map((r) => r.id);
        found += ids.length;
        if (apply && ids.length) await write(ids);
        if (rows.length < BATCH) return found;
        after = rows[rows.length - 1]!.id;
    }
}

const comptes = await scan(
    (a) => prisma.user.findMany({ where: { e2eeV5At: null, pinSalt: { not: null }, ...(a ? { id: { gt: a } } : {}) }, orderBy: { id: 'asc' }, take: BATCH, select: { id: true, pinSalt: true, publicKey: true, publicSignKey: true } }),
    (u) => e2eeVersionOf(u.pinSalt, u.publicKey, u.publicSignKey) === 'v5',
    (ids) => prisma.user.updateMany({ where: { id: { in: ids } }, data: { e2eeV5At: new Date() } }),
);
const copiesSalons = await scan(
    (a) => prisma.threadKey.findMany({ where: { pq: false, ...(a ? { id: { gt: a } } : {}) }, orderBy: { id: 'asc' }, take: BATCH, select: { id: true, encryptedKey: true } }),
    (k) => isPqSealed(k.encryptedKey),
    (ids) => prisma.threadKey.updateMany({ where: { id: { in: ids } }, data: { pq: true } }),
);
const copiesEspaces = await scan(
    (a) => prisma.workspaceKey.findMany({ where: { pq: false, ...(a ? { id: { gt: a } } : {}) }, orderBy: { id: 'asc' }, take: BATCH, select: { id: true, encryptedKey: true } }),
    (k) => isPqSealed(k.encryptedKey),
    (ids) => prisma.workspaceKey.updateMany({ where: { id: { in: ids } }, data: { pq: true } }),
);

console.log(JSON.stringify({ mode: apply ? 'apply' : 'apercu', comptes, copiesSalons, copiesEspaces }, null, 2));
await prisma.$disconnect();

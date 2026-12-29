import type { prisma as Prisma } from '@/lib/prisma.js';
import { migrationDeadlinePassed } from '@/utils/e2eeMigration.js';

/**
 * Échéance de la migration v5 (D11, D46) : passé 30 jours, un compte qui n'est pas en v5 ne reçoit plus de copie de clé
 * de salon ni d'espace, quel que soit le chemin (création, ajout, partage, rotation). Il reste membre ; une fois migré,
 * l'appareil d'un autre membre lui scelle la clé (distribution habituelle). Les MP ne sont pas concernés (D47).
 */
type Db = Pick<typeof Prisma, 'user'>;

/** Parmi `userIds`, ceux qui ne doivent plus recevoir de clé. Toujours vide avant l'échéance (aucune requête). */
export async function excludedFromNewKeys(db: Db, userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0 || !migrationDeadlinePassed()) return new Set();
    const rows = await db.user.findMany({ where: { id: { in: userIds }, e2eeV5At: null }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
}

/** Copies à écrire : celles des comptes exclus sont écartées sans erreur (le client a pu les sceller avant l'échéance). */
export async function allowedCopies<T extends { userId: string }>(db: Db, copies: T[]): Promise<T[]> {
    const out = await excludedFromNewKeys(db, copies.map((c) => c.userId));
    return out.size === 0 ? copies : copies.filter((c) => !out.has(c.userId));
}

/** Réponse à un compte exclu qui voudrait tirer lui-même une clé : il ne pourrait pas la lire. */
export const V5_REQUIRED_FOR_KEYS = 'Passez à la nouvelle version du chiffrement de bout en bout pour continuer.';

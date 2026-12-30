import type { prisma as Prisma } from '@/lib/prisma.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import { migrationDeadlinePassed, migrationOpen } from '@/utils/e2eeMigration.js';
import { canonicalEncryptionKey } from '@/utils/identitySig.js';
import { excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';

/**
 * Clé d'équipe du SAV et E2EE v5 (D14, spéc §13 E4). Le serveur ne voit aucune clé privée : il dit seulement au
 * super-administrateur quand en créer une nouvelle version, et refuse une version RSA une fois la migration ouverte.
 */

/** Octets signés par le super-admin pour une version (synco_app supportCrypto.ts `staffKeySignedBytes`). */
export function staffKeySignedBytes(version: number, publicKey: string): Uint8Array | null {
    const key = canonicalEncryptionKey(publicKey);
    return key ? new TextEncoder().encode(`synco-support-staff-key-v1|${version}|${key.canonical}`) : null;
}

export const isPqStaffKey = (publicKey: string): boolean => canonicalEncryptionKey(publicKey)?.generation === 'v5';

/** Copie de la clé d'équipe scellée en ML-KEM (`v2.…`) ; `v1.…` est du RSA. */
const isPqShare = (share: string): boolean => share.startsWith('v2.');

/**
 * Faut-il une nouvelle version ? Oui quand la version courante est en RSA, ou a été copiée en RSA pour un membre, et que
 * plus personne n'en a besoin sous cette forme : toute l'équipe est en v5, ou l'échéance est passée.
 */
export async function staffKeyUpgradeDue(db: typeof Prisma, staffIds: string[], current: { version: number; publicKey: string }): Promise<boolean> {
    if (!migrationOpen()) return false;
    const late = await db.user.findMany({ where: { id: { in: staffIds }, publicKey: { not: null }, e2eeV5At: null }, select: { id: true } });
    if (late.some((u) => u.id === SUPER_ADMIN_ID)) return false;
    if (late.length > 0 && !migrationDeadlinePassed()) return false;
    if (!isPqStaffKey(current.publicKey)) return true;
    const shares = await db.supportStaffKeyShare.findMany({ where: { version: current.version }, select: { encryptedPrivateKey: true } });
    return shares.some((s) => !isPqShare(s.encryptedPrivateKey));
}

/** Membres de l'équipe à qui la clé doit être copiée : ceux qui ont une clé publique, sans les retardataires à l'échéance. */
export async function staffKeyRecipients(db: typeof Prisma, staffIds: string[]): Promise<Array<{ id: string; publicKey: string }>> {
    const rows = await db.user.findMany({ where: { id: { in: staffIds }, publicKey: { not: null } }, select: { id: true, publicKey: true } });
    const out = await excludedFromNewKeys(db, rows.map((r) => r.id));
    return rows.filter((r) => !out.has(r.id)).map((r) => ({ id: r.id, publicKey: r.publicKey as string }));
}

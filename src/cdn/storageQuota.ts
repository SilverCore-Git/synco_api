import { prisma } from '@/lib/prisma.js';

/**
 * Réservation de quota de stockage par organisation.
 *
 * Le contrôle précédent (SUM(size) puis écriture) laissait passer deux
 * uploads concurrents qui, chacun sous la limite, la dépassaient ensemble.
 * Ici, le calcul et la réservation se font sous un verrou par organisation,
 * et les octets réservés par les uploads en cours comptent comme utilisés
 * jusqu'à ce que leur ligne StoredFile existe (release()).
 *
 * État en mémoire : valable pour un seul processus API. Un déploiement
 * multi-processus devra déplacer `reserved` dans un stockage partagé.
 */

const reserved = new Map<string, bigint>();
const locks = new Map<string, Promise<unknown>>();

function withOrgLock<T>(orgId: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(orgId) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(fn);
    const tail = run.catch(() => {});
    locks.set(orgId, tail);
    tail.then(() => {
        if (locks.get(orgId) === tail) locks.delete(orgId);
    });
    return run;
}

export type ReleaseReservation = () => void;

/**
 * Réserve `bytes` octets pour l'organisation. Renvoie une fonction de
 * libération (idempotente), ou null si le quota serait dépassé.
 * maxStorage <= 0 signifie « illimité ».
 */
export function reserveStorage(orgId: string, maxStorage: bigint, bytes: bigint): Promise<ReleaseReservation | null> {
    if (maxStorage <= 0n) {
        return Promise.resolve(() => {});
    }

    return withOrgLock(orgId, async () => {
        const agg = await prisma.storedFile.aggregate({
            where: { orgId },
            _sum: { size: true },
        });
        const pending = reserved.get(orgId) ?? 0n;
        const used = (agg._sum.size ?? 0n) + pending;

        if (used + bytes > maxStorage) {
            return null;
        }

        reserved.set(orgId, pending + bytes);

        let released = false;
        return () => {
            if (released) return;
            released = true;
            const remaining = (reserved.get(orgId) ?? 0n) - bytes;
            if (remaining > 0n) reserved.set(orgId, remaining);
            else reserved.delete(orgId);
        };
    });
}

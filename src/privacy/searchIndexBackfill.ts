import type { prisma } from '@/lib/prisma.js';

/**
 * Rattrapage de l'index de recherche chiffré après le lot R7 (idempotent, par lots, sans SQL brut).
 *
 * Pour chaque entrée sans empreinte (`resourceIdHash` nul, créée avant R7) :
 * - une entrée MESSAGE dont le message n'existe plus est supprimée (c'était la fuite : l'entrée d'un message supprimé
 *   restait) ;
 * - sinon `resourceId` est réécrit à l'identique : prisma-field-encryption recalcule alors l'empreinte.
 * Relançable à volonté : une entrée déjà traitée n'est plus sélectionnée.
 */

type Db = Pick<typeof prisma, 'encryptedSearchIndex' | 'message'>;

export interface BackfillReport { scanned: number; hashed: number; orphansDeleted: number; failed: number }

export async function backfillSearchIndex(db: Db, options: { apply: boolean; batchSize?: number } = { apply: false }): Promise<BackfillReport> {
    const batchSize = options.batchSize ?? 200;
    const report: BackfillReport = { scanned: 0, hashed: 0, orphansDeleted: 0, failed: 0 };
    let cursor: string | undefined;
    for (;;) {
        const batch = await db.encryptedSearchIndex.findMany({
            // Pas de `cursor` Prisma : la dernière ligne du lot vient de recevoir son empreinte et ne passe plus
            // le filtre, si bien que `cursor + skip: 1` sauterait une vraie ligne à chaque lot.
            where: { resourceIdHash: null, ...(cursor ? { id: { gt: cursor } } : {}) },
            orderBy: { id: 'asc' },
            take: batchSize,
            select: { id: true, threadId: true, type: true, resourceId: true },
        });
        if (batch.length === 0) break;
        cursor = batch[batch.length - 1]!.id;
        const messageIds = batch.filter((r) => r.type === 'MESSAGE' && r.threadId).map((r) => r.resourceId);
        const alive = new Set((await db.message.findMany({ where: { id: { in: messageIds } }, select: { id: true } })).map((m) => m.id));
        for (const row of batch) {
            report.scanned++;
            try {
                if (row.type === 'MESSAGE' && row.threadId && !alive.has(row.resourceId)) {
                    if (options.apply) await db.encryptedSearchIndex.delete({ where: { id: row.id } });
                    report.orphansDeleted++;
                } else {
                    if (options.apply) await db.encryptedSearchIndex.update({ where: { id: row.id }, data: { resourceId: row.resourceId } });
                    report.hashed++;
                }
            } catch {
                report.failed++;
            }
        }
        // En aperçu rien n'est écrit : le curseur suffit à avancer. En application, les lignes traitées sortent du filtre.
    }
    return report;
}

import type { prisma } from '@/lib/prisma.js';

/**
 * Verrou de ligne sans SQL brut : un `updateMany` qui touche la ligne (valeur inchangée) la verrouille jusqu'à la fin de
 * la transaction. Tout retrait, toute écriture chiffrée et tout commit d'un salon passent d'abord par ici : un commit et un
 * retrait (ou une écriture) ne se croisent plus, et chacun relit l'état de l'autre APRÈS l'avoir attendu (READ COMMITTED).
 * La suppression d'un message le prend aussi (revue L20 SR4), pour se sérialiser avec l'écriture de l'index.
 * Rend `false` si le salon n'existe pas.
 */
export async function lockThreadRow(db: Pick<typeof prisma, 'thread'>, threadId: string): Promise<boolean> {
    const r = await db.thread.updateMany({ where: { id: threadId }, data: { keyVersion: { increment: 0 } } });
    return r.count === 1;
}

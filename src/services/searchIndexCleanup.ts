import type { prisma } from '@/lib/prisma.js';
import { lockThreadRow } from './keyRotation/rowLocks.js';

/**
 * Effacement serveur de l'index de recherche chiffré (lot R7, PC130).
 *
 * L'entrée d'une ressource est retrouvée par l'empreinte de `resourceId` (champ `resourceIdHash`, calculé par
 * prisma-field-encryption) : `where: { resourceId }` est réécrit par l'extension en filtre sur l'empreinte. Le serveur
 * lisait déjà `resourceId` (chiffré par SA clé) : aucune clé client n'est nécessaire, donc tous les chemins de
 * suppression (socket, modérateur, agent) effacent l'index, sans dépendre d'un client.
 */

type IndexDb = Pick<typeof prisma, 'encryptedSearchIndex'>;
type MessageIndexDb = IndexDb & Pick<typeof prisma, 'message' | 'thread'>;

/** Supprime les entrées d'index d'un message (une par membre qui l'a indexé, avant R7). */
export function deleteIndexForMessage(db: IndexDb, threadId: string, messageId: string) {
    return db.encryptedSearchIndex.deleteMany({ where: { threadId, resourceId: messageId } });
}

/** Supprime tout l'index d'un salon (`threadId` n'est pas une relation : aucune cascade ne s'en charge). */
export function deleteIndexForThread(db: IndexDb, threadId: string) {
    return db.encryptedSearchIndex.deleteMany({ where: { threadId } });
}

/**
 * Rotation du salon : les entrées chiffrées sous une version inférieure à `currentVersion` (ou d'avant R7, sans
 * version) ne se déchiffrent plus avec la clé courante ; les clients réindexent sous la nouvelle clé.
 */
export function deleteStaleIndexForThread(db: IndexDb, threadId: string, currentVersion: number) {
    return db.encryptedSearchIndex.deleteMany({
        where: { threadId, OR: [{ keyVersion: { lt: currentVersion } }, { keyVersion: null }] },
    });
}

/**
 * Supprime un message ET son index dans la même transaction (à appeler avec le client de transaction) : point
 * d'entrée unique de toute suppression de message (socket, route modérateur, outil de l'agent).
 *
 * Revue L20 SR4 : prend d'abord le verrou de la ligne du salon, celui que l'écriture d'index tient pendant son contrôle
 * d'existence puis sa création (`inGuardedWrite('thread', …)`, `searchIndexRouter.ts`). Les deux transactions se
 * sérialisent : soit l'index est écrit avant et la suppression l'efface, soit la suppression passe avant et l'écriture
 * ne trouve plus le message. Même ordre de verrous que l'écriture d'un message (salon, puis message).
 */
export async function deleteMessageAndIndex(db: MessageIndexDb, threadId: string, messageId: string): Promise<void> {
    await lockThreadRow(db, threadId);
    await db.message.delete({ where: { id: messageId } });
    await deleteIndexForMessage(db, threadId, messageId);
}

import { prisma } from '../lib/prisma.js';
import type { Db } from './aiRuntime/conversationDeps.js';

/**
 * Note qu'un envoi push a réussi pour ces jetons (`lastUsedAt`). La purge des jetons inutilisés (R1,
 * `push.staleTokens`) s'appuie dessus : sans cette écriture, un appareil actif ne serait jamais « vu ».
 * Ne lève jamais : un échec d'écriture ne doit pas faire échouer l'envoi déjà réussi.
 */
export async function markTokensUsed(tokens: readonly string[], db: Db = prisma, now: Date = new Date()): Promise<void> {
  if (!tokens.length) return;
  try {
    await db.notificationToken.updateMany({ where: { token: { in: [...tokens] } }, data: { lastUsedAt: now } });
  } catch (error) {
    console.error('[push] lastUsedAt non écrit :', error instanceof Error ? error.name : 'error');
  }
}

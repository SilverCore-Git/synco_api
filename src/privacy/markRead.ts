import type { Db } from '../services/aiRuntime/conversationDeps.js';
import { markReadData } from './earlyDeletion.js';

/**
 * Marque UNE notification lue, à la première lecture seulement : `readAt` est l'ancre de la purge des lues
 * (PC68), une seconde lecture ne doit jamais la repousser. Renvoie vrai si la notification existe (déjà lue ou non).
 */
export async function markNotificationRead(db: Pick<Db, 'notification'>, where: { id: string; userId?: string }, now: Date = new Date()): Promise<boolean> {
    const { count } = await db.notification.updateMany({ where: { ...where, isRead: false }, data: markReadData(now) });
    if (count > 0) return true;
    return (await db.notification.count({ where })) > 0;
}

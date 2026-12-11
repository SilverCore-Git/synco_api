/**
 * Suppressions anticipées synchrones (PC50 : supprimer DÈS que ce n'est plus utile), sans dépendance
 * à la base pour rester testables. Les services appellent ces fonctions ; `earlyDeletion.test.ts` les fige.
 */

/** Données d'une notification qu'on marque comme lue : `readAt` est l'ancre de la purge des lues (PC68). */
export function markReadData(now: Date = new Date()): { isRead: true; readAt: Date } {
    return { isRead: true, readAt: now };
}

/** Ce qu'on garde de l'expéditeur d'un message webhook : rien une fois le message traité (anti-abus terminé). */
export function webhookSenderMeta(
    status: 'pending' | 'processed' | 'failed',
    meta: { senderIp?: string; userAgent?: string },
): { senderIp?: string; userAgent?: string } {
    return status === 'processed' ? {} : { senderIp: meta.senderIp, userAgent: meta.userAgent };
}

/** Effacement de l'IP et du user-agent au passage à « traité » (mise à jour du message déjà créé). */
export const PROCESSED_WEBHOOK_CLEARED = { senderIp: null, userAgent: null } as const;

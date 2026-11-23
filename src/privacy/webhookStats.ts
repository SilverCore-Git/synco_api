import type { Db } from '../services/aiRuntime/conversationDeps.js';
import { DAY_MS, catalogDays, catalogVariantDays } from './purgeEngine.js';

/**
 * Statistiques d'un webhook sur la fenêtre que la purge conserve (catalogue `webhook.inbound`) : les messages
 * traités ne vivent que 7 jours, ceux en échec (ou restés en attente) 30 jours. Chaque appel compte une seule
 * ligne (créée en attente puis mise à jour, jamais dupliquée) ; la fenêtre est rendue pour que l'écran l'affiche.
 */
export async function computeWebhookStats(db: Pick<Db, 'webhookMessage'>, webhookId: string, now: Date = new Date()): Promise<{
    totalCalls: number;
    successCount: number;
    errorCount: number;
    window: { processedDays: number; failedDays: number };
}> {
    const processedDays = catalogDays('webhook.inbound');
    const failedDays = catalogVariantDays('webhook.inbound', 'échec');
    const processedSince = new Date(now.getTime() - processedDays * DAY_MS);
    const failedSince = new Date(now.getTime() - failedDays * DAY_MS);
    const [successCount, errorCount, pendingCount] = await Promise.all([
        db.webhookMessage.count({ where: { webhookId, status: 'processed', receivedAt: { gte: processedSince } } }),
        db.webhookMessage.count({ where: { webhookId, status: 'failed', receivedAt: { gte: failedSince } } }),
        db.webhookMessage.count({ where: { webhookId, status: 'pending', receivedAt: { gte: failedSince } } }),
    ]);
    return { totalCalls: successCount + errorCount + pendingCount, successCount, errorCount, window: { processedDays, failedDays } };
}

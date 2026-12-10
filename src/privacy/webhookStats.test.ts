import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { DAY_MS } from './purgeEngine.js';
import { computeWebhookStats } from './webhookStats.js';

describe('statistiques de webhook : fenêtre rendue, un appel = une ligne (revue R1, point 10)', () => {
    test('7 j pour les traités, 30 j pour les échecs ; la fenêtre est dans la réponse', async () => {
        const fake = new FakeDb();
        const { deps } = makeTestDeps(fake);
        const db = await deps.db();
        const at = (days: number): Date => new Date(fake.now().getTime() - days * DAY_MS);
        const msg = (id: string, status: string, days: number, webhookId = 'w'): void => { fake.seed('webhookMessage', { id, webhookId, rawPayload: {}, status, receivedAt: at(days) }); };
        msg('ok-new', 'processed', 2);
        msg('ok-old', 'processed', 9); // hors fenêtre, pas encore purgé
        msg('ko-mid', 'failed', 20);
        msg('ko-old', 'failed', 31);
        msg('wait', 'pending', 1);
        msg('other', 'processed', 1, 'autre');
        expect(await computeWebhookStats(db, 'w', fake.now())).toEqual({
            totalCalls: 3, successCount: 1, errorCount: 1, window: { processedDays: 7, failedDays: 30 },
        });
    });

    test('logWebhookMessage n\'est plus appelée après le traitement (plus de doublon pending puis processed)', () => {
        const controller = readFileSync(new URL('../controllers/webhooks.ts', import.meta.url).pathname, 'utf8');
        expect(controller).not.toContain('logWebhookMessage');
        expect(controller).toContain('computeWebhookStats(prisma');
    });
});

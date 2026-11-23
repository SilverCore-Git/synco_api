import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { PROCESSED_WEBHOOK_CLEARED, markReadData, webhookSenderMeta } from './earlyDeletion.js';

describe('PC50 : suppression anticipée, sans attendre la purge', () => {
    test('une notification lue porte sa date de lecture (ancre de la purge, PC68)', () => {
        const now = new Date('2026-11-22T10:00:00Z');
        expect(markReadData(now)).toEqual({ isRead: true, readAt: now });
    });

    test('aucun service ne marque une notification lue sans readAt', () => {
        const offenders: string[] = [];
        const walk = (dir: string): void => {
            for (const name of readdirSync(dir)) {
                const path = join(dir, name);
                if (statSync(path).isDirectory()) walk(path);
                else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && /data:\s*\{\s*isRead:\s*true\s*\}/.test(readFileSync(path, 'utf8'))) offenders.push(path);
            }
        };
        walk(new URL('..', import.meta.url).pathname);
        expect(offenders).toEqual([]);
    });

    test('webhook traité : ni IP ni user-agent gardés ; en attente ou en échec : conservés pour l\'anti-abus (jusqu\'à la purge)', () => {
        const meta = { senderIp: '203.0.113.9', userAgent: 'curl/8' };
        expect(webhookSenderMeta('processed', meta)).toEqual({});
        expect(webhookSenderMeta('failed', meta)).toEqual(meta);
        expect(webhookSenderMeta('pending', meta)).toEqual(meta);
        expect(PROCESSED_WEBHOOK_CLEARED).toEqual({ senderIp: null, userAgent: null });
    });

    test('le contrôleur passe le message pending en failed sur erreur, et le logger n\'écrit ni IP ni user-agent dans metadata', () => {
        const controller = readFileSync(new URL('../controllers/webhooks.ts', import.meta.url).pathname, 'utf8');
        expect(controller).toMatch(/pendingMessageId = webhookMessage\.id/);
        expect(controller).toMatch(/status: 'failed', errorMessage: 'processing_failed'/);
        expect(controller).not.toMatch(/logWebhookMessage\(/);
        const logger = readFileSync(new URL('../middleware/webhookLogger.ts', import.meta.url).pathname, 'utf8');
        const metadata = logger.slice(logger.indexOf('const metadata'), logger.indexOf('// Ajouter des infos'));
        expect(metadata).not.toMatch(/userAgent:|ip:/);
    });
});

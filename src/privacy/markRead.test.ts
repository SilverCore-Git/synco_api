import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { FakeDb } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { markNotificationRead } from './markRead.js';

describe('readAt posé à la première lecture seulement (revue R1, point 6)', () => {
    test('une seconde lecture ne repousse pas readAt', async () => {
        const fake = new FakeDb();
        const { deps } = makeTestDeps(fake);
        const db = await deps.db();
        fake.seed('notification', { id: 'n', userId: 'u', type: 'MESSAGE', title: 't', body: 'b' });
        const first = new Date('2026-11-01T10:00:00Z');
        expect(await markNotificationRead(db, { id: 'n', userId: 'u' }, first)).toBe(true);
        expect(await markNotificationRead(db, { id: 'n', userId: 'u' }, new Date('2026-11-20T10:00:00Z'))).toBe(true);
        expect(fake.rows('notification')[0]).toMatchObject({ isRead: true, readAt: first });
    });

    test('notification inconnue ou d\'un autre utilisateur : faux, rien n\'est écrit', async () => {
        const fake = new FakeDb();
        const { deps } = makeTestDeps(fake);
        const db = await deps.db();
        fake.seed('notification', { id: 'n', userId: 'u', type: 'MESSAGE', title: 't', body: 'b' });
        expect(await markNotificationRead(db, { id: 'x' })).toBe(false);
        expect(await markNotificationRead(db, { id: 'n', userId: 'autre' })).toBe(false);
        expect(fake.rows('notification')[0].isRead).toBe(false);
    });

    test('les quatre points d\'entrée (route, service, WebSocket, push) passent par markNotificationRead', () => {
        for (const file of ['routes/notifications.ts', 'services/notificationService.ts', 'websocket/routes/notifications.ts', 'routes/pushActions.ts']) {
            const source = readFileSync(new URL(`../${file}`, import.meta.url).pathname, 'utf8');
            expect(source).toContain('markNotificationRead(prisma');
            expect(source).not.toMatch(/notification\.update\([^)]*markReadData/s);
        }
    });
});

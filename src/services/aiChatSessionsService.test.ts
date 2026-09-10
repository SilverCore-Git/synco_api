import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { prisma } from '@/lib/prisma.js';
import { makePersistence } from './aiChatSessionsService.js';

// Covers E2EE_PLAN.md §7: deriveTitle() must not run (and must not overwrite the title) once a
// session is flagged encryptionScheme — its `content` is opaque ciphertext, not readable text.

const RUN_ID = Date.now();
const ORG_ID = `test-org-title-${RUN_ID}`;
const USER_ID = `test-user-title-${RUN_ID}`;

beforeAll(async () => {
    await prisma.user.create({ data: { id: USER_ID, email: `${USER_ID}@test.local`, name: 'Title Tester' } });
    await prisma.organization.create({ data: { id: ORG_ID, ownerId: USER_ID, name: 'Title Test Org' } });
});

afterAll(async () => {
    await prisma.aiChatSession.deleteMany({ where: { orgId: ORG_ID } });
    await prisma.organization.delete({ where: { id: ORG_ID } }).catch(() => {});
    await prisma.user.delete({ where: { id: USER_ID } }).catch(() => {});
    await prisma.$disconnect();
});

describe('makePersistence / deriveTitle skip for encrypted sessions', () => {
    test('legacy session (no encryptionScheme) still gets its title derived from first user message', async () => {
        const session = await prisma.aiChatSession.create({
            data: { title: 'Nouvelle session', messages: '[]', userId: USER_ID, orgId: ORG_ID },
        });

        await makePersistence(session.id).persist({
            appendMessages: [
                { id: 'm1', role: 'user', content: 'Quelle est la capitale de la France ?', createdAt: new Date().toISOString() },
            ],
            status: 'idle',
            pendingToolCall: null,
        });

        const updated = await prisma.aiChatSession.findUnique({ where: { id: session.id } });
        expect(updated?.title).toBe('Quelle est la capitale de la France ?');
    });

    test('encrypted session keeps its placeholder title instead of deriving one from ciphertext', async () => {
        const session = await prisma.aiChatSession.create({
            data: {
                title: 'Nouvelle session',
                messages: '[]',
                userId: USER_ID,
                orgId: ORG_ID,
                encryptionScheme: 'gateway-aes-gcm-v1',
            },
        });

        await makePersistence(session.id).persist({
            appendMessages: [
                { id: 'm1', role: 'user', content: 'gcm1:c29tZS1vcGFxdWUtY2lwaGVydGV4dA==', createdAt: new Date().toISOString() },
            ],
            status: 'idle',
            pendingToolCall: null,
        });

        const updated = await prisma.aiChatSession.findUnique({ where: { id: session.id } });
        expect(updated?.title).toBe('Nouvelle session');
    });
});

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import express, { Request, Response, NextFunction } from 'express';
import type { Server } from 'http';
import { prisma } from '@/lib/prisma.js';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import aiSessionsRouter from './aiSessions.js';
import aiSessionKeyRouter from './aiSessionKey.js';

// Covers E2EE_PLAN.md §7: encryptionScheme downgrade guard on PATCH /:sessionId, and the
// AiSessionKey permission model (non-member rejected, a member reads only their own key,
// sharing requires the distributor to already hold a key).

const RUN_ID = Date.now();
const ORG_ID = `test-org-${RUN_ID}`;
const OWNER_ID = `test-user-owner-${RUN_ID}`;
const OUTSIDER_ID = `test-user-outsider-${RUN_ID}`;

let server: Server;
let baseUrl: string;

function authedFetch(userId: string, path: string, init: RequestInit = {}) {
    return fetch(`${baseUrl}${path}`, {
        ...init,
        headers: { ...(init.headers || {}), 'content-type': 'application/json', 'x-test-user': userId },
    });
}

async function json(res: globalThis.Response): Promise<any> {
    return res.json();
}

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/api/orgs/:orgId/ai/sessions', aiSessionsRouter);
    app.use('/api/orgs/:orgId/ai/key', aiSessionKeyRouter);

    await new Promise<void>((resolve) => {
        server = app.listen(0, () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    await prisma.user.create({ data: { id: OWNER_ID, email: `${OWNER_ID}@test.local`, name: 'Owner' } });
    await prisma.user.create({ data: { id: OUTSIDER_ID, email: `${OUTSIDER_ID}@test.local`, name: 'Outsider' } });
    await prisma.organization.create({ data: { id: ORG_ID, ownerId: OWNER_ID, name: 'Test Org', features: ['ai'] } });
    await prisma.orgMember.create({ data: { organizationId: ORG_ID, userId: OWNER_ID, role: 'OWNER' } });
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.aiSessionKey.deleteMany({ where: { orgId: ORG_ID } });
    await prisma.aiChatSession.deleteMany({ where: { orgId: ORG_ID } });
    await prisma.orgMember.deleteMany({ where: { organizationId: ORG_ID } });
    await prisma.organization.delete({ where: { id: ORG_ID } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [OWNER_ID, OUTSIDER_ID] } } });
    await prisma.$disconnect();
});

describe('encryptionScheme downgrade guard', () => {
    test('PATCH cannot clear or change encryptionScheme once set', async () => {
        const createRes = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions`, {
            method: 'POST',
            body: JSON.stringify({ title: 'Session', messages: [], encryptionScheme: 'gateway-aes-gcm-v1' }),
        });
        expect(createRes.status).toBe(201);
        const created = await json(createRes);
        expect(created.encryptionScheme).toBe('gateway-aes-gcm-v1');

        const downgrade = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${created.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ encryptionScheme: null }),
        });
        expect(downgrade.status).toBe(400);

        const changeScheme = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${created.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ encryptionScheme: 'something-else' }),
        });
        expect(changeScheme.status).toBe(400);

        const sameScheme = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${created.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ encryptionScheme: 'gateway-aes-gcm-v1', title: 'still encrypted' }),
        });
        expect(sameScheme.status).toBe(200);

        const stillSet = await prisma.aiChatSession.findUnique({ where: { id: created.id } });
        expect(stillSet?.encryptionScheme).toBe('gateway-aes-gcm-v1');
    });

    test('a legacy (unset) session can have encryptionScheme set once', async () => {
        const createRes = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions`, {
            method: 'POST',
            body: JSON.stringify({ title: 'Legacy', messages: [] }),
        });
        const created = await json(createRes);
        expect(created.encryptionScheme).toBeNull();

        const setScheme = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${created.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ encryptionScheme: 'gateway-aes-gcm-v1' }),
        });
        expect(setScheme.status).toBe(200);
        const body = await json(setScheme);
        expect(body.encryptionScheme).toBe('gateway-aes-gcm-v1');
    });

    test('GET list exposes encryptionScheme per item', async () => {
        const res = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions`);
        expect(res.status).toBe(200);
        const list = await json(res);
        expect(list.length).toBeGreaterThan(0);
        for (const item of list) expect('encryptionScheme' in item).toBe(true);
    });
});

// Refonte Synco AI (L03, docs/plan/03 §6, 07 §4) — exige DATABASE_URL (recette).
describe('régime runtime et non-régression des anciennes conversations', () => {
    test('GET list expose le régime et l’état ; une ancienne session reste lisible et modifiable', async () => {
        const legacy = await prisma.aiChatSession.create({
            data: { title: 'Ancienne', messages: JSON.stringify([{ id: 'm1', role: 'user', content: 'clair', createdAt: 'x' }]), userId: OWNER_ID, orgId: ORG_ID },
        });
        const list = await json(await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions`));
        const item = (list as Array<{ id: string }>).find((s) => s.id === legacy.id);
        expect(item).toMatchObject({ regime: null, status: 'idle', runtimeId: null, rev: 0, lastErrorCode: null, awaitingKey: null });
        const one = await json(await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${legacy.id}`));
        expect(one.messages[0].content).toBe('clair');
        const patch = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${legacy.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ messages: [], status: 'awaiting_confirmation', pendingToolCall: { id: 'c' } }),
        });
        expect(patch.status).toBe(200);
    });

    test('régime runtime : PATCH de messages/status/pendingToolCall → 409 runtime_owned, titre accepté', async () => {
        const s = await prisma.aiChatSession.create({
            data: { title: 'gcm1:AAAA', messages: '[]', userId: OWNER_ID, orgId: ORG_ID, regime: 'runtime', encryptionScheme: 'conv-gcm1-v1' },
        });
        for (const body of [{ messages: [] }, { status: 'idle' }, { pendingToolCall: null }]) {
            const r = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${s.id}`, { method: 'PATCH', body: JSON.stringify(body) });
            expect(r.status).toBe(409);
            expect(await json(r)).toEqual({ error: 'runtime_owned' });
        }
        const title = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${s.id}`, { method: 'PATCH', body: JSON.stringify({ title: `gcm1:${'B'.repeat(40)}` }) });
        expect(title.status).toBe(200);
        const back = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${s.id}`, { method: 'PATCH', body: JSON.stringify({ encryptionScheme: 'gateway-aes-gcm-v1' }) });
        expect(back.status).toBe(400);
    });

    test('GET /:id rend tel quel le blob isE2EE (régime client) et un tableau reste un tableau', async () => {
        const blob = { isE2EE: true, ciphertext: 'c', encryptedAesKey: 'k', iv: 'i' };
        const s = await prisma.aiChatSession.create({ data: { title: 'blob', messages: JSON.stringify(blob), userId: OWNER_ID, orgId: ORG_ID } });
        const r = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${s.id}`);
        expect(r.status).toBe(200);
        expect((await json(r)).messages).toEqual(blob);
        const t = await prisma.aiChatSession.create({ data: { title: 'obj', messages: JSON.stringify({ x: 1 }), userId: OWNER_ID, orgId: ORG_ID } });
        expect((await json(await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${t.id}`))).messages).toEqual([]);
        const u = await prisma.aiChatSession.create({ data: { title: 'arr', messages: JSON.stringify([{ role: 'user', content: 'a' }]), userId: OWNER_ID, orgId: ORG_ID } });
        expect((await json(await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions/${u.id}`))).messages).toEqual([{ role: 'user', content: 'a' }]);
    });

    test('POST refuse un schéma inconnu et le régime runtime', async () => {
        const bad = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions`, { method: 'POST', body: JSON.stringify({ encryptionScheme: 'rot13' }) });
        expect(bad.status).toBe(400);
        const rt = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/sessions`, { method: 'POST', body: JSON.stringify({ regime: 'runtime' }) });
        expect(rt.status).toBe(400);
    });

    test('le chiffrement de champ (prisma-field-encryption) couvre l’écriture conditionnée updateMany', async () => {
        const s = await prisma.aiChatSession.create({ data: { title: 'x', messages: '[]', userId: OWNER_ID, orgId: ORG_ID } });
        await prisma.aiChatSession.updateMany({ where: { id: s.id, OR: [{ regime: null }, { regime: { not: 'runtime' } }] }, data: { messages: '["secret"]' } });
        // Client Prisma NON étendu : voit la valeur stockée telle quelle, qui doit être chiffrée.
        const connectionString = process.env.DATABASE_URL!;
        const schema = new URL(connectionString).searchParams.get('schema') || undefined;
        const pool = new pg.Pool({ connectionString });
        const raw = new PrismaClient({ adapter: new PrismaPg(pool, schema ? { schema } : undefined) });
        try {
            const stored = await raw.aiChatSession.findUnique({ where: { id: s.id }, select: { messages: true } });
            expect(stored?.messages).toBeDefined();
            expect(stored?.messages).not.toContain('secret');
            expect(stored?.messages.startsWith('v1.aesgcm256.')).toBe(true);
        } finally {
            await raw.$disconnect();
            await pool.end();
        }
        const read = await prisma.aiChatSession.findUnique({ where: { id: s.id } });
        expect(read?.messages).toBe('["secret"]');
    });
});

describe('AiSessionKey permissions', () => {
    test('non-member of org is rejected', async () => {
        const res = await authedFetch(OUTSIDER_ID, `/api/orgs/${ORG_ID}/ai/key`);
        expect(res.status).toBe(403);
    });

    test('member without a provisioned key gets 404', async () => {
        const res = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/key`);
        expect(res.status).toBe(404);
    });

    test('member can create and read back their own key', async () => {
        const postRes = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/key`, {
            method: 'POST',
            body: JSON.stringify({ encryptedKey: 'rsa-oaep-ciphertext-owner' }),
        });
        expect(postRes.status).toBe(201);

        const getRes = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/key`);
        expect(getRes.status).toBe(200);
        const key = await json(getRes);
        expect(key.encryptedKey).toBe('rsa-oaep-ciphertext-owner');
        expect(key.userId).toBe(OWNER_ID);
    });

    test('sharing to a target requires the distributor to already hold a key, and the target to be a member', async () => {
        await prisma.orgMember.create({ data: { organizationId: ORG_ID, userId: OUTSIDER_ID, role: 'MEMBER' } });

        // Outsider has no key of their own yet -> cannot distribute to the owner
        const forbiddenShare = await authedFetch(OUTSIDER_ID, `/api/orgs/${ORG_ID}/ai/key`, {
            method: 'POST',
            body: JSON.stringify({ encryptedKey: 'x', targetUserId: OWNER_ID }),
        });
        expect(forbiddenShare.status).toBe(403);

        // Owner (who has a key from the previous test) can share with the now-member outsider
        const distributeRes = await authedFetch(OWNER_ID, `/api/orgs/${ORG_ID}/ai/key`, {
            method: 'POST',
            body: JSON.stringify({ encryptedKey: 'rsa-oaep-ciphertext-for-outsider', targetUserId: OUTSIDER_ID }),
        });
        expect(distributeRes.status).toBe(201);

        const outsiderGet = await authedFetch(OUTSIDER_ID, `/api/orgs/${ORG_ID}/ai/key`);
        expect(outsiderGet.status).toBe(200);
        const outsiderKey = await json(outsiderGet);
        expect(outsiderKey.encryptedKey).toBe('rsa-oaep-ciphertext-for-outsider');
        // Never returns another member's row: the outsider only ever sees their own key
        expect(outsiderKey.userId).toBe(OUTSIDER_ID);
    });
});

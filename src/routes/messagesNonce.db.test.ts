import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * REST POST /api/messages et PATCH /api/messages/message/:id : un `nonce` m3/d3 d'auteur non permis est refusé (400),
 * comme l'`iv` des sockets ; un nonce ordinaire passe. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('REST messages : nonce m3/d3', () => {
    const RUN = `l15fn-${Date.now()}`;
    const ORG = `${RUN}-org`, OWN = `${RUN}-own`, SPACE = `${RUN}-sp`, CAT = `${RUN}-cat`, T = `c${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`.padEnd(25, '0').slice(0, 25), M = `${RUN}-m`;
    const RT = 'rt1:7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let base = '';
    const call = (method: string, path: string, body: unknown) =>
        fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': OWN }, body: JSON.stringify(body) });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const { default: router } = await import('@/routes/messages.js');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => { (req as any).user = { sub: req.header('x-test-user') }; next(); });
        app.use('/api/messages', router);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const addr = server.address();
        base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
        await prisma.user.create({ data: { id: OWN, email: `${OWN}@test.local`, name: OWN } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'E', ownerId: OWN, membersId: [OWN] } });
        await prisma.category.create({ data: { id: CAT, index: 0, name: 'C', workspaceId: SPACE, ownerId: OWN, membersId: [OWN] } });
        await prisma.thread.create({ data: { id: T, categoryId: CAT, index: 0, name: 'G', workspaceId: SPACE, ownerId: OWN, membersId: [OWN] } });
        await prisma.message.create({ data: { id: M, threadId: T, senderId: OWN, content: 'c', iv: 'iv', nonce: 'n0' } });
    });

    afterAll(async () => {
        server?.close();
        await prisma.message.deleteMany({ where: { threadId: T } });
        await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: OWN } });
    });

    test('POST : nonce m3 rt1 / d3 non permis / m3 mal formé refusés (400), rien n’est écrit ; nonce ordinaire accepté', async () => {
        const before = await prisma.message.count({ where: { threadId: T } });
        for (const nonce of [`m3.AAAA.c1.${RT}..1`, `d3.AAAA.c1.${RT}..1`, 'm3.mal']) {
            const r = await call('POST', '/api/messages', { threadId: T, content: 'x', nonce });
            expect(r.status).toBe(400);
            expect(((await r.json()) as { error: string }).error).toBe('Format de message refusé.');
        }
        expect(await prisma.message.count({ where: { threadId: T } })).toBe(before);
        expect((await call('POST', '/api/messages', { threadId: T, content: 'x', nonce: 'n_123' })).status).toBe(201);
    });

    test('PATCH : même règle, le nonce stocké ne change pas quand il est refusé', async () => {
        const r = await call('PATCH', `/api/messages/message/${M}`, { content: 'y', nonce: `m3.AAAA.c1.${RT}..1` });
        expect(r.status).toBe(400);
        expect(((await r.json()) as { error: string }).error).toBe('Format de message refusé.');
        expect((await prisma.message.findUnique({ where: { id: M } }))?.nonce).toBe('n0');
        expect((await call('PATCH', `/api/messages/message/${M}`, { content: 'y', nonce: 'n1' })).status).toBe(200);
    });
});

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

// GET /api/dm/:peerId/key?version=n (E2EE v5, D27) : un `d4` cite la version k de la clé de conversation.
mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('@/lib/prisma.js');
const { default: dmKeysRouter } = await import('./dmKeys.js');

const RUN = `dmkv-${Date.now()}`;
const A = `${RUN}-a`;
const B = `${RUN}-b`;
const C = `${RUN}-c`; // hors de l'org
const ORG = `${RUN}-org`;
const [ONE, TWO] = A < B ? [A, B] : [B, A];

let server: Server;
let baseUrl = '';
const get = (user: string, path: string) => fetch(`${baseUrl}/api/dm${path}`, { headers: { 'x-test-user': user } });

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/api/dm', dmKeysRouter);
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    for (const id of [A, B, C]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
    await prisma.organization.create({ data: { id: ORG, ownerId: A, name: 'Org' } });
    for (const userId of [A, B]) await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === A ? 'OWNER' : 'MEMBER' } });
    for (const version of [1, 2]) {
        for (const ownerId of [A, B]) {
            await prisma.dMConversationKey.create({ data: { userOneId: ONE, userTwoId: TWO, ownerId, version, encryptedKey: `${ownerId}-v${version}` } });
        }
    }
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.dMConversationKey.deleteMany({ where: { userOneId: ONE, userTwoId: TWO } });
    await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
    await prisma.organization.deleteMany({ where: { id: ORG } });
    await prisma.user.deleteMany({ where: { id: { in: [A, B, C] } } });
});

describe('GET /api/dm/:peerId/key?version=n', () => {
    test('sans version : la plus récente', async () => {
        const res = await get(A, `/${B}/key`);
        expect(res.status).toBe(200);
        expect(((await res.json()) as any).encryptedKey).toBe(`${A}-v2`);
    });

    test('version demandée : sa propre copie de cette version', async () => {
        const res = await get(A, `/${B}/key?version=1`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as any;
        expect(body.encryptedKey).toBe(`${A}-v1`);
        expect(body.version).toBe(1);
        expect(((await (await get(B, `/${A}/key?version=1`)).json()) as any).encryptedKey).toBe(`${B}-v1`);
    });

    test('version inconnue : 404 ; version invalide : 400 ; hors org : 403', async () => {
        expect((await get(A, `/${B}/key?version=9`)).status).toBe(404);
        expect((await get(A, `/${B}/key?version=0`)).status).toBe(400);
        expect((await get(A, `/${B}/key?version=x`)).status).toBe(400);
        expect((await get(C, `/${A}/key?version=1`)).status).toBe(403);
    });
});

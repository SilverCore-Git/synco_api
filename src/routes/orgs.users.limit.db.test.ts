import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * PC30 de bout en bout : à 1 000 places occupées, les routes d'invitation et d'acceptation répondent
 * `409 { error: 'org_member_limit', limit: 1000 }`. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('limite de 1 000 membres — routes HTTP', () => {
    const RUN = `orglimit-http-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OWNER = `${RUN}-owner`;
    const NEWCOMER = `${RUN}-newcomer`;
    const FILLERS = Array.from({ length: 999 }, (_, i) => `${RUN}-f${i}`);
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';

    const send = (user: string, path: string, body: unknown) =>
        fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': user }, body: JSON.stringify(body) });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const router = (await import('./orgs.users.js')).default;
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api/orgs/users', router);
        await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
        baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        const users = [OWNER, NEWCOMER, ...FILLERS];
        await prisma.user.createMany({ data: users.map((id) => ({ id, email: `${id}@test.local`, name: id })) });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org pleine' } });
        await prisma.orgMember.createMany({
            data: [OWNER, ...FILLERS].map((userId) => ({ organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' })),
        });
    }, 120_000);

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await prisma.orgInvite.deleteMany({ where: { organizationId: ORG } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.delete({ where: { id: ORG } }).catch(() => {});
        await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
        await prisma.$disconnect();
    }, 120_000);

    test('org pleine : lien, invitation nominative et acceptation répondent 409 org_member_limit', async () => {
        // 1 000 membres (propriétaire + 999) : pleine.
        const link = await prisma.orgInvite.create({ data: { code: `${RUN}-link`, organizationId: ORG, creatorId: OWNER, expiresAt: new Date(Date.now() + 3_600_000) } });

        const create = await send(OWNER, '/api/orgs/users/inviteLink/create', { organizationId: ORG, maxUses: 5, expiresInHours: 1 });
        expect(create.status).toBe(409);
        expect(await create.json()).toEqual({ error: 'org_member_limit', limit: 1000 });

        const email = await send(OWNER, '/api/orgs/users/inviteLink/email', { organizationId: ORG, email: 'nouveau@test.local' });
        expect(email.status).toBe(409);
        expect(await email.json()).toEqual({ error: 'org_member_limit', limit: 1000 });

        const accept = await send(NEWCOMER, '/api/orgs/users/inviteLink/accept', { code: link.code });
        expect(accept.status).toBe(409);
        expect(await accept.json()).toEqual({ error: 'org_member_limit', limit: 1000 });
        expect(await prisma.orgMember.count({ where: { organizationId: ORG } })).toBe(1000);
    }, 120_000);
});

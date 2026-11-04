import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

// Partage de la clé d'espace avec les membres qui ne l'ont pas (ajoutés
// après sa création). Base réelle, serveur WebSocket remplacé.
mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    // Stub ajouté pour compatibilité avec les autres fichiers mockant ce même
    // module (voir src/security/support-feature.db.test.ts) : bun:test
    // partage le registre de mocks entre tous les fichiers d'une exécution.
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('@/lib/prisma.js');
const { default: spacesRouter } = await import('./spaces.js');

const RUN = `spk-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const LATE = `${RUN}-late`;       // membre ajouté après la création de la clé
const NOPK = `${RUN}-nopk`;       // membre sans clé publique (E2EE pas encore initialisé)
const OUTSIDER = `${RUN}-out`;    // membre de l'org, pas de l'espace
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;

let server: Server;
let baseUrl = '';
const call = (user: string, path: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}/api/spaces${path}`, { ...init, headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers || {}) } });
const post = (user: string, path: string, body: unknown) => call(user, path, { method: 'POST', body: JSON.stringify(body) });

beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/api/spaces', spacesRouter);
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    for (const [id, publicKey] of [[OWNER, '{"kty":"RSA"}'], [LATE, '{"kty":"RSA","n":"late"}'], [NOPK, null], [OUTSIDER, '{"kty":"RSA"}']] as const) {
        await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey } });
    }
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['files'] } });
    for (const userId of [OWNER, LATE, NOPK, OUTSIDER]) {
        await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
    }
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: [OWNER, LATE, NOPK] } });
    await prisma.workspaceKey.create({ data: { workspaceId: SPACE, userId: OWNER, version: 1, encryptedKey: 'owner-copy' } });
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.workspaceKey.deleteMany({ where: { workspaceId: SPACE } });
    await prisma.workSpace.deleteMany({ where: { id: SPACE } });
    await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
    await prisma.organization.deleteMany({ where: { id: ORG } });
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, LATE, NOPK, OUTSIDER] } } });
    await prisma.$disconnect();
});

describe('première clé d\'un espace', () => {
    test('un simple membre peut l\'amorcer (version 1), pas un non-membre ; jamais de remplacement', async () => {
        const fresh = `${RUN}-fresh`;
        await prisma.workSpace.create({ data: { id: fresh, orgId: ORG, ownerId: OWNER, name: 'Neuf', membersId: [OWNER, LATE] } });
        const keys = [{ userId: LATE, encryptedKey: 'a' }, { userId: OWNER, encryptedKey: 'b' }];

        expect((await post(OUTSIDER, `/${fresh}/key`, { keys, version: 1 })).status).toBe(403);
        expect((await post(LATE, `/${fresh}/key`, { keys, version: 1 })).status).toBe(201);
        expect((await post(LATE, `/${fresh}/key`, { keys, version: 1 })).status).toBe(409);
        expect((await post(LATE, `/${fresh}/key`, { keys, version: 2 })).status).toBe(403);

        await prisma.workspaceKey.deleteMany({ where: { workspaceId: fresh } });
        await prisma.workSpace.delete({ where: { id: fresh } });
    });
});

describe('clé d\'espace non partagée', () => {
    test('GET /key : 404 avec keyExists, pour que le client n\'en génère pas une nouvelle', async () => {
        const res = await call(LATE, `/${SPACE}/key`);
        expect(res.status).toBe(404);
        expect(await res.json()).toMatchObject({ keyExists: true });
    });

    test('un détenteur voit les membres sans clé (avec une clé publique)', async () => {
        const res = await call(OWNER, `/${SPACE}/key/missing`);
        expect(res.status).toBe(200);
        const body = await res.json() as any;
        expect(body.version).toBe(1);
        expect(body.members.map((m: any) => m.id)).toEqual([LATE]);
    });

    test('un membre sans la clé ne peut ni lister ni partager', async () => {
        expect((await call(LATE, `/${SPACE}/key/missing`)).status).toBe(403);
        expect((await post(LATE, `/${SPACE}/key/share`, { version: 1, keys: [{ userId: LATE, encryptedKey: 'forged' }] })).status).toBe(403);
    });

    test('partage refusé vers quelqu\'un hors de l\'espace, ou pour une autre version', async () => {
        expect((await post(OWNER, `/${SPACE}/key/share`, { version: 1, keys: [{ userId: OUTSIDER, encryptedKey: 'x' }] })).status).toBe(400);
        expect((await post(OWNER, `/${SPACE}/key/share`, { version: 2, keys: [{ userId: LATE, encryptedKey: 'x' }] })).status).toBe(403);
    });

    test('partage : copie créée, jamais remplacée ensuite', async () => {
        const res = await post(OWNER, `/${SPACE}/key/share`, { version: 1, keys: [{ userId: LATE, encryptedKey: 'late-copy' }] });
        expect(res.status).toBe(201);
        expect(await res.json()).toMatchObject({ shared: 1 });

        const again = await post(OWNER, `/${SPACE}/key/share`, { version: 1, keys: [{ userId: LATE, encryptedKey: 'other' }] });
        expect(await again.json()).toMatchObject({ shared: 0 });

        const key = await (await call(LATE, `/${SPACE}/key`)).json() as any;
        expect(key).toMatchObject({ version: 1, encryptedKey: 'late-copy' });
        expect(((await (await call(OWNER, `/${SPACE}/key/missing`)).json()) as any).members).toEqual([]);
    });
});

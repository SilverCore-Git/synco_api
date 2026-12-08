import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';

/**
 * Revue L20 SR4 contre une vraie base : une entrée d'index ne survit pas à la suppression concurrente de son message.
 * L'écriture de l'index (routeur réel, garde réelle `inGuardedWrite`) est suspendue juste après son contrôle
 * d'existence ; la suppression (`deleteMessageAndIndex`, transaction séparée) est lancée pendant ce temps, puis
 * l'écriture reprend. Attendu : aucune entrée pour ce message. Échoue si la suppression ne prend pas le verrou du salon.
 * Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;
/** Laisse à la suppression le temps d'atteindre le verrou (attente passive, aucune charge). */
const settle = () => new Promise((r) => setTimeout(r, 300));

run('index de recherche : course avec la suppression du message (base)', () => {
    const RUN = `sr4-${Date.now()}`;
    const ORG = `${RUN}-org`, OWN = `${RUN}-own`, SPACE = `${RUN}-sp`, CAT = `${RUN}-cat`, T = `${RUN}-t`, M = `${RUN}-m`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let base = '';
    let reached!: () => void;
    let release!: () => void;
    const atCheck = new Promise<void>((r) => { reached = r; });
    const gate = new Promise<void>((r) => { release = r; });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const svc = await import('@/services/keyRotation/keyRotationService.js');
        const { createSearchIndexRouter } = await import('./searchIndexRouter.js');
        const access = await import('@/utils/access.js');
        type Guarded = typeof svc.inGuardedWrite;
        // Garde réelle ; seul `message.findFirst` du client de transaction est observé puis suspendu.
        const pausing: Guarded = (kind, ref, keyVersion, write) => svc.inGuardedWrite(kind, ref, keyVersion, (tx, version) => {
            const paused = new Proxy(tx, {
                get(target, prop, receiver) {
                    if (prop !== 'message') return Reflect.get(target, prop, receiver);
                    return new Proxy(target.message, {
                        get(m, p, r) {
                            if (p !== 'findFirst') return Reflect.get(m, p, r);
                            return async (args: Parameters<typeof target.message.findFirst>[0]) => {
                                const found = await target.message.findFirst(args);
                                reached();
                                await gate;
                                return found;
                            };
                        },
                    });
                },
            });
            return write(paused, version);
        });
        const router = createSearchIndexRouter({
            db: prisma,
            requireSpaceAccess: access.requireSpaceAccess,
            requireThreadAccess: access.requireThreadAccess,
            inGuardedWrite: pausing,
        });
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => { req.user = { sub: OWN } as typeof req.user; next(); });
        app.use('/', router);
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
        await prisma.encryptedSearchIndex.deleteMany({ where: { threadId: T } });
        await prisma.message.deleteMany({ where: { threadId: T } });
        await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: OWN } });
    });

    test('indexation suspendue après le contrôle, suppression concurrente : aucune entrée orpheline', async () => {
        const { deleteMessageAndIndex } = await import('@/services/searchIndexCleanup.js');
        const indexing = fetch(`${base}/`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId: SPACE, threadId: T, type: 'MESSAGE', resourceId: M, encryptedBlob: 'b', iv: 'i', keyVersion: 1 }),
        });
        await atCheck;
        const deleting = prisma.$transaction((tx) => deleteMessageAndIndex(tx, T, M));
        await settle();
        release();
        const [res] = await Promise.all([indexing, deleting]);
        expect([201, 404]).toContain(res.status);
        expect(await prisma.message.count({ where: { id: M } })).toBe(0);
        expect(await prisma.encryptedSearchIndex.count({ where: { threadId: T, resourceId: M } })).toBe(0);
    });
});

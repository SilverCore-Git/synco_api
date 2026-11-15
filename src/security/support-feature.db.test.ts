import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Tests de non-régression — SAV intégré (vibe/features/SUPPORT_FEATURE.md).
 *
 * Couvre au minimum les six points demandés :
 *   1. un client ne lit pas le ticket d'un autre ;
 *   2. le client ne reçoit jamais INTERNAL, la clé INTERNAL, ni les tags ;
 *   3. un modérateur reçoit 403 sur /api/admin ;
 *   4. deux claims simultanés → un 409 ;
 *   5. seul le super-admin nomme des modérateurs et crée une version de clé
 *      d'équipe ;
 *   6. les shares ne s'écrasent jamais.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {} },
    // routes/admin.js importe aussi ces trois helpers — admin.ts fait partie
    // du montage de test (point 3 : 403 d'un modérateur sur /api/admin).
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
    default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { prisma } = await import('@/lib/prisma.js');
const { SUPER_ADMIN_ID } = await import('@/config/admin.config.js');
const { deleteSupportTicketNotifications } = await import('@/services/supportService.js');

const RUN = `supportfeat-${Date.now()}`;
const CLIENT_A = `${RUN}-client-a`;
const CLIENT_B = `${RUN}-client-b`;
const MODERATOR = `${RUN}-moderator`;
const MODERATOR_2 = `${RUN}-moderator-2`;
const OUTSIDER = `${RUN}-outsider`;
const USERS = [CLIENT_A, CLIENT_B, MODERATOR, MODERATOR_2, OUTSIDER];

let server: Server;
let baseUrl = '';

const send = (user: string, method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-test-user': user },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

async function createTicket(creatorId: string, staffKeyVersion: number): Promise<string> {
    const res = await send(creatorId, 'POST', '/api/support/tickets', {
        id: crypto.randomUUID(),
        titleCipher: 'cipher', titleIv: 'iv',
        keys: {
            creator: { encryptedKey: 'ek-creator' },
            staff: { encryptedKey: 'ek-staff', staffKeyVersion },
        },
        firstMessage: { content: 'bonjour', nonce: 'nonce' },
    });
    expect(res.status).toBe(201);
    const body = await res.json() as { id: string };
    return body.id;
}

beforeAll(async () => {
    mock.module('@/websocket/ws.js', () => ({
        io: { to: () => ({ emit: () => {} }), emit: () => {} },
        disconnectBannedUser: async () => {},
        notifyOrgBanned: () => {},
        notifyOrgUnbanned: () => {},
    }));

    const { default: supportRouter } = await import('@/routes/support.js');
    const { default: adminMiddleware } = await import('@/middleware/adminMiddleware.js');
    const { default: adminRouter } = await import('@/routes/admin.js');

    const app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/api/support', supportRouter);
    // Le vrai adminRouter (pas un stub) : src/routes/admin.ts importe
    // notifyOrgBanned/notifyOrgUnbanned/disconnectBannedUser depuis
    // websocket/ws.js, et bun:test partage le registre de mocks entre TOUS
    // les fichiers d'une même exécution — chaque fichier de ce dossier qui
    // mocke ws.js doit donc fournir ces trois exports (même stub partout),
    // sinon celui qui "gagne" l'ordre de résolution fait échouer cet import
    // avec une SyntaxError (export manquant), quel que soit l'ordre des
    // appels mock.module() dans CE fichier.
    app.use('/api/admin', adminMiddleware, adminRouter);

    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    for (const id of USERS) {
        await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
    }
    await prisma.moderatorGrant.create({ data: { userId: MODERATOR, grantedBy: SUPER_ADMIN_ID } });
    await prisma.moderatorGrant.create({ data: { userId: MODERATOR_2, grantedBy: SUPER_ADMIN_ID } });

    // Clé d'équipe v1 : posée directement en base (contourne la signature
    // réelle, hors scope de ces tests) pour que la création de ticket passe
    // la vérification "version courante".
    await prisma.supportStaffKey.create({
        data: { version: 1, publicKey: '{"kty":"RSA"}', signature: 'sig', signerId: SUPER_ADMIN_ID },
    });
});

afterAll(async () => {
    server?.close();
    await prisma.supportTicketTag.deleteMany({ where: { tag: { name: { startsWith: RUN } } } });
    await prisma.supportTag.deleteMany({ where: { name: { startsWith: RUN } } });
    // Les tickets créés par POST /tickets ont notifié la VRAIE équipe support
    // (super-admin, admins, modérateurs de la base de dev) : sans ce
    // nettoyage, chaque exécution laissait chez eux des notifications non
    // lues vers des tickets supprimés, impossibles à marquer lues ensuite.
    const tickets = await prisma.supportTicket.findMany({ where: { creatorId: { in: USERS } }, select: { id: true } });
    await deleteSupportTicketNotifications(tickets.map((t) => t.id));
    await prisma.supportTicket.deleteMany({ where: { creatorId: { in: USERS } } });
    await prisma.supportStaffKeyShare.deleteMany({ where: { userId: { in: USERS } } });
    await prisma.supportStaffKey.deleteMany({ where: { signerId: SUPER_ADMIN_ID, version: { in: [1, 2, 3] } } });
    await prisma.moderatorGrant.deleteMany({ where: { userId: { in: USERS } } });
    await prisma.user.deleteMany({ where: { id: { in: USERS } } });
});

describe('1. un client ne lit pas le ticket d\'un autre', () => {
    test('GET /tickets/:id renvoie 404 pour un tiers', async () => {
        const ticketId = await createTicket(CLIENT_A, 1);
        const asOwner = await send(CLIENT_A, 'GET', `/api/support/tickets/${ticketId}`);
        expect(asOwner.status).toBe(200);

        const asOther = await send(CLIENT_B, 'GET', `/api/support/tickets/${ticketId}`);
        expect(asOther.status).toBe(404);
    });

    test('GET /tickets ne liste que les tickets du demandeur', async () => {
        const ticketId = await createTicket(CLIENT_A, 1);
        const res = await send(CLIENT_B, 'GET', '/api/support/tickets');
        const body = await res.json() as { id: string }[];
        expect(body.some((t) => t.id === ticketId)).toBe(false);
    });
});

describe('2. le client ne reçoit jamais INTERNAL, la clé INTERNAL, ni les tags', () => {
    test('GET /tickets/:id (vue client) ne porte ni tags, ni internalStaffKey, ni publicStaffKey', async () => {
        const ticketId = await createTicket(CLIENT_A, 1);
        const res = await send(CLIENT_A, 'GET', `/api/support/tickets/${ticketId}`);
        const body = await res.json() as Record<string, unknown>;
        expect(body).not.toHaveProperty('tags');
        expect(body).not.toHaveProperty('internalStaffKey');
        expect(body).not.toHaveProperty('publicStaffKey');
        expect(body).not.toHaveProperty('creator');
        expect(body).toHaveProperty('myKey');
    });

    test('GET /tickets/:id (vue équipe) porte les tags et les deux clés d\'équipe', async () => {
        const ticketId = await createTicket(CLIENT_A, 1);
        const res = await send(MODERATOR, 'GET', `/api/support/tickets/${ticketId}`);
        const body = await res.json() as Record<string, unknown>;
        expect(body).toHaveProperty('tags');
        expect(body).toHaveProperty('publicStaffKey');
        expect(body).toHaveProperty('internalStaffKey');
        expect(body).not.toHaveProperty('myKey');
    });

    test('GET /tickets/:id/requester est refusé à un client', async () => {
        const ticketId = await createTicket(CLIENT_A, 1);
        const res = await send(CLIENT_A, 'GET', `/api/support/tickets/${ticketId}/requester`);
        expect(res.status).toBe(403);
    });
});

describe('3. un modérateur reçoit 403 sur /api/admin', () => {
    test('GET /api/admin/users refuse un modérateur qui n\'est pas admin', async () => {
        const res = await send(MODERATOR, 'GET', '/api/admin/users');
        expect(res.status).toBe(403);
    });

    test('GET /api/support/me confirme bien le rôle "moderator"', async () => {
        const res = await send(MODERATOR, 'GET', '/api/support/me');
        const body = await res.json() as { role: string };
        expect(body.role).toBe('moderator');
    });
});

describe('4. deux claims simultanés sur le même ticket → un seul gagne, l\'autre reçoit 409', () => {
    test('claim concurrent', async () => {
        // Créateur différent des autres tests : createTicket est déjà appelé
        // 4 fois pour CLIENT_A ailleurs dans ce fichier, et la limite de 5
        // créations par heure (§5) ferait échouer cette création-ci avec 429
        // plutôt que de tester ce qu'on veut ici.
        const ticketId = await createTicket(CLIENT_B, 1);
        const [resA, resB] = await Promise.all([
            send(MODERATOR, 'POST', `/api/support/tickets/${ticketId}/claim`, { priority: 'NORMAL' }),
            send(MODERATOR_2, 'POST', `/api/support/tickets/${ticketId}/claim`, { priority: 'HIGH' }),
        ]);
        const statuses = [resA.status, resB.status].sort();
        expect(statuses).toEqual([200, 409]);
    });
});

describe('5. seul le super-admin nomme des modérateurs et crée une version de clé d\'équipe', () => {
    test('POST /api/admin/moderators/:id refuse un non-super-admin', async () => {
        const res = await send(MODERATOR, 'POST', `/api/admin/moderators/${OUTSIDER}`, {});
        expect(res.status).toBe(403);
    });

    test('POST /api/admin/moderators/:id réussit pour le super-admin', async () => {
        const res = await send(SUPER_ADMIN_ID, 'POST', `/api/admin/moderators/${OUTSIDER}`, {});
        expect(res.status).toBe(200);
        const grant = await prisma.moderatorGrant.findUnique({ where: { userId: OUTSIDER } });
        expect(grant).not.toBeNull();
    });

    test('POST /api/support/staff-key refuse un non-super-admin', async () => {
        const res = await send(MODERATOR, 'POST', '/api/support/staff-key', {
            version: 2, publicKey: 'pk', signature: 'sig', shares: [],
        });
        expect(res.status).toBe(403);
    });
});

describe('6. les shares de clé d\'équipe ne s\'écrasent jamais', () => {
    test('POST /api/support/staff-key/shares conserve la première valeur écrite', async () => {
        // Le modérateur doit lui-même détenir déjà la version 1 pour pouvoir
        // la redistribuer (preuve de détention légitime).
        await prisma.supportStaffKeyShare.create({
            data: { version: 1, userId: MODERATOR, encryptedPrivateKey: 'self-copy', createdBy: SUPER_ADMIN_ID },
        });

        const first = await send(MODERATOR, 'POST', '/api/support/staff-key/shares', {
            shares: [{ version: 1, userId: MODERATOR_2, encryptedPrivateKey: 'premiere-valeur' }],
        });
        expect(first.status).toBe(200);

        const second = await send(MODERATOR, 'POST', '/api/support/staff-key/shares', {
            shares: [{ version: 1, userId: MODERATOR_2, encryptedPrivateKey: 'valeur-ecrasante' }],
        });
        expect(second.status).toBe(200);

        const stored = await prisma.supportStaffKeyShare.findUnique({
            where: { version_userId: { version: 1, userId: MODERATOR_2 } },
        });
        expect(stored?.encryptedPrivateKey).toBe('premiere-valeur');
    });
});

describe('7. suppression d\'un ticket', () => {
    test('DELETE /tickets/:id : refusé au client, permis au modérateur, notifications comprises', async () => {
        const ticketId = await createTicket(CLIENT_B, 1); // CLIENT_A a déjà atteint la limite horaire
        // POST /tickets a notifié l'équipe (MODERATOR compris).
        const notifWhere = { data: { path: ['ticketId'], equals: ticketId } };
        expect(await prisma.notification.count({ where: { ...notifWhere, userId: MODERATOR } })).toBeGreaterThan(0);

        const asClient = await send(CLIENT_B, 'DELETE', `/api/support/tickets/${ticketId}`);
        expect(asClient.status).toBe(403);
        expect(await prisma.supportTicket.count({ where: { id: ticketId } })).toBe(1);

        const asModerator = await send(MODERATOR, 'DELETE', `/api/support/tickets/${ticketId}`);
        expect(asModerator.status).toBe(200);
        expect(await prisma.supportTicket.count({ where: { id: ticketId } })).toBe(0);
        expect(await prisma.supportMessage.count({ where: { ticketId } })).toBe(0);
        expect(await prisma.notification.count({ where: notifWhere })).toBe(0);

        const again = await send(MODERATOR, 'DELETE', `/api/support/tickets/${ticketId}`);
        expect(again.status).toBe(404);
    });
});

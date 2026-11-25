import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Outils support côté demandeur (L15j) contre une vraie base. « Sans la permission » : un ticket d'un AUTRE (ou le
 * canal interne) doit échouer comme la route. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
    default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils support (demandeur)', () => {
    const RUN = `l15j-${Date.now()}`;
    const ME = `${RUN}-me`;
    const OTHER = `${RUN}-other`;
    const MODO = `${RUN}-modo`;
    const ORG = `${RUN}-org`;
    const USERS = [ME, OTHER, MODO];
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';

    const route = (user: string, method: string, path: string) =>
        fetch(`${baseUrl}/api/support${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user } });

    const callTool = async (name: string, userId: string, args: Record<string, unknown>) => {
        const { getToolSpec } = await import('@/services/ai/toolRegistry.js');
        const spec = getToolSpec(name);
        if (!spec?.execute) throw new Error(`outil absent : ${name}`);
        return spec.execute({ orgId: ORG, userId, args });
    };

    let seq = 0;
    const ticket = (creatorId: string, extra: Record<string, unknown> = {}) => {
        const id = crypto.randomUUID();
        seq += 1;
        return prisma.supportTicket.create({
            data: {
                id, creatorId, titleCipher: 'chiffré', titleIv: 'iv', lastMessageAt: new Date(Date.now() - seq * 1000),
                keys: { create: [{ kind: 'PUBLIC', userId: creatorId, encryptedKey: 'ek', creatorId }, { kind: 'INTERNAL', staffKeyVersion: 1, encryptedKey: 'INTERNAL-SECRET' }] },
                messages: { create: [
                    { channel: 'PUBLIC', senderId: creatorId, content: 'public', nonce: 'n' },
                    { channel: 'INTERNAL', senderId: MODO, content: 'NOTE-INTERNE', nonce: 'n' },
                ] },
                ...extra,
            },
        });
    };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const { default: router } = await import('@/routes/support.js');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api/support', router);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
        for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id === MODO ? 'Modo <untrusted>' : id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OTHER, name: 'Org' } });
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const { deleteSupportTicketNotifications } = await import('@/services/supportService.js');
        const tickets = await prisma.supportTicket.findMany({ where: { creatorId: { in: USERS } }, select: { id: true } });
        await deleteSupportTicketNotifications(tickets.map(t => t.id));
        await prisma.supportTicket.deleteMany({ where: { creatorId: { in: USERS } } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: USERS } } });
        await prisma.$disconnect();
    });

    test('list_support_tickets : mes tickets seulement, sans canal interne, clé ni notes', async () => {
        const mine = await ticket(ME);
        const theirs = await ticket(OTHER);
        const r = await callTool('list_support_tickets', ME, {});
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const data = r.data as { tickets: Array<{ id: string }>; truncated: boolean };
        expect(data.tickets.some(t => t.id === mine.id)).toBe(true);
        expect(data.tickets.some(t => t.id === theirs.id)).toBe(false);
        const json = JSON.stringify(r.data);
        expect(json).not.toContain('INTERNAL-SECRET');
        expect(json).not.toContain('NOTE-INTERNE');
        expect(json).not.toContain('chiffré');
        expect(json).not.toContain('ek');
    });

    test('list_support_tickets : filtre ouvert / clos, nom du modérateur seul', async () => {
        const open = await ticket(ME, { status: 'IN_PROGRESS', assigneeId: MODO });
        const done = await ticket(ME, { status: 'CLOSED', closedAt: new Date() });
        const asOpen = await callTool('list_support_tickets', ME, { status: 'open' });
        const asClosed = await callTool('list_support_tickets', ME, { status: 'closed' });
        if (!asOpen.ok || !asClosed.ok) throw new Error('liste en échec');
        const o = (asOpen.data as { tickets: Array<{ id: string; assignee: { name: string } | null }> }).tickets;
        const c = (asClosed.data as { tickets: Array<{ id: string }> }).tickets;
        expect(o.some(t => t.id === open.id)).toBe(true);
        expect(o.some(t => t.id === done.id)).toBe(false);
        expect(c.some(t => t.id === done.id)).toBe(true);
        expect(o.find(t => t.id === open.id)?.assignee).toEqual({ name: 'Modo <untrusted>' });
    });

    test('list_support_tickets : borné, truncated au-delà de 50', async () => {
        const many = await prisma.user.create({ data: { id: `${RUN}-many`, email: `${RUN}-many@test.local`, name: 'many' } });
        USERS.push(many.id);
        await prisma.supportTicket.createMany({
            data: Array.from({ length: 52 }, () => ({ id: crypto.randomUUID(), creatorId: many.id, status: 'CLOSED' as const })),
        });
        const r = await callTool('list_support_tickets', many.id, {});
        if (!r.ok) throw new Error('liste en échec');
        const data = r.data as { tickets: unknown[]; truncated: boolean };
        expect(data.tickets.length).toBe(50);
        expect(data.truncated).toBe(true);
    });

    test('close_support_ticket : sans être le demandeur, échoue comme la route (404), rien n\'est changé', async () => {
        const t = await ticket(OTHER);
        const viaRoute = await route(ME, 'POST', `/tickets/${t.id}/close`);
        expect(viaRoute.status).toBe(404);
        const r = await callTool('close_support_ticket', ME, { ticketId: t.id });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(404);
        expect((await prisma.supportTicket.findUnique({ where: { id: t.id } }))?.status).toBe('PENDING');
    });

    test('close puis reopen : mon ticket, événements journalisés', async () => {
        const t = await ticket(ME);
        const closed = await callTool('close_support_ticket', ME, { ticketId: t.id });
        expect(closed.ok).toBe(true);
        if (closed.ok) expect(closed.data).toMatchObject({ id: t.id, status: 'CLOSED' });
        expect((await callTool('close_support_ticket', ME, { ticketId: t.id })).ok).toBe(false); // déjà clos
        const reopened = await callTool('reopen_support_ticket', ME, { ticketId: t.id });
        expect(reopened.ok).toBe(true);
        if (reopened.ok) expect(reopened.data).toMatchObject({ id: t.id, status: 'PENDING', closedAt: null });
        const types = (await prisma.supportTicketEvent.findMany({ where: { ticketId: t.id } })).map(e => e.type).sort();
        expect(types).toEqual(['CLOSED_BY_CLIENT', 'REOPENED_BY_CLIENT']);
    });

    test('reopen_support_ticket : ticket d\'un autre = 404 comme la route ; ticket ouvert = 409', async () => {
        const t = await ticket(OTHER, { status: 'CLOSED', closedAt: new Date() });
        expect((await route(ME, 'POST', `/tickets/${t.id}/reopen`)).status).toBe(404);
        const r = await callTool('reopen_support_ticket', ME, { ticketId: t.id });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(404);
        expect((await prisma.supportTicket.findUnique({ where: { id: t.id } }))?.status).toBe('CLOSED');
        const open = await ticket(ME);
        const again = await callTool('reopen_support_ticket', ME, { ticketId: open.id });
        expect(again.ok).toBe(false);
        if (!again.ok) expect(again.status).toBe(409);
    });

    test('paramètres invalides : 400', async () => {
        const r = await callTool('close_support_ticket', ME, { ticketId: '' });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(400);
    });

    test('support:load-more sans before : page la plus récente du canal PUBLIC, sans rejoindre la salle', async () => {
        const { default: register } = await import('@/websocket/routes/support.js');
        const handlers = new Map<string, (...a: any[]) => Promise<void>>();
        const joined: string[] = [];
        const fake = (userId: string) => ({
            data: { userId }, rooms: new Set<string>(),
            on: (e: string, h: (...a: any[]) => Promise<void>) => { handlers.set(e, h); },
            join: (r: string) => { joined.push(r); }, leave: () => {},
        });
        const t = await ticket(ME);
        const call = async (userId: string, payload: Record<string, unknown>) => {
            handlers.clear();
            register({} as never, fake(userId) as never);
            let out: any;
            await handlers.get('support:load-more')!(payload, (r: unknown) => { out = r; });
            return out;
        };
        const page = await call(ME, { ticketId: t.id, channel: 'PUBLIC' });
        expect(page.messages.map((m: { content: string }) => m.content)).toEqual(['public']);
        expect(JSON.stringify(page)).not.toContain('NOTE-INTERNE');
        expect(joined).toEqual([]);
        expect((await call(OTHER, { ticketId: t.id, channel: 'PUBLIC' })).error).toBeDefined();
        expect((await call(ME, { ticketId: t.id, channel: 'INTERNAL' })).error).toBeDefined();
        expect((await call(ME, { ticketId: t.id, channel: 'PUBLIC', before: 42 })).error).toBe('Payload invalide.');
    });

    test('recordSupportPlanOutput : en-tête mal formé, plan inconnu ou ticket d\'un autre ne lèvent rien', async () => {
        const { recordSupportPlanOutput } = await import('@/services/supportService.js');
        const t = await ticket(OTHER);
        await recordSupportPlanOutput(ME, 'pas-un-plan', { ticketId: t.id, id: t.id });
        await recordSupportPlanOutput(ME, undefined, { ticketId: t.id, id: t.id });
        await recordSupportPlanOutput(ME, 'inconnu/1', { ticketId: t.id, id: t.id });
        expect(true).toBe(true);
    });
});

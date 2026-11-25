import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Sockets `send-message` / `edit-message` (L15f) : branchés sur messagesService.ts. Ignoré sans DATABASE_URL.
 * Non-régression : l'envoi et la modification d'un utilisateur marchent comme avant (accusé, diffusion, droits) ;
 * nouveau : un `iv` m3 d'auteur `rt1:` est refusé, un `iv` m3 d'auteur `ai` passe.
 */

const emitted: Array<{ room: string; event: string }> = [];
mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: (room: string) => ({ emit: (event: string) => { emitted.push({ room, event }); } }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('sockets send-message / edit-message', () => {
    const RUN = `l15fs-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OWN = `${RUN}-own`;
    const MEM = `${RUN}-mem`;
    const SPACE = `${RUN}-space`;
    const CAT = `${RUN}-cat`;
    const T = `${RUN}-t`;
    const M = `${RUN}-m`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
    const errors: unknown[] = [];

    const socketFor = (userId: string) => ({
        data: { userId }, rooms: new Set<string>(), join: () => {}, leave: () => {},
        on: (ev: string, fn: (...a: any[]) => Promise<unknown>) => { handlers.set(ev, fn); },
        emit: (ev: string, msg: unknown) => { if (ev === 'error') errors.push(msg); },
        to: () => ({ emit: () => {} }),
    });
    const attach = async (userId: string) => {
        errors.length = 0;
        const mod = await import('./thread.js');
        mod.default({ to: () => ({ emit: () => {} }), emit: () => {} } as never, socketFor(userId) as never);
    };
    const m3 = (author: string) => `m3.AAAA.c1.${author}..1`;
    const send = (iv: string, plan?: string) => new Promise<any>(async (resolve) => {
        await handlers.get('send-message')!({ threadId: T, content: 'x', iv, nonce: '', context: 'workspace', plan }, resolve);
        setTimeout(() => resolve(undefined), 200);
    });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        for (const id of [OWN, MEM]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEM, role: 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Espace', ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.thread.create({ data: { id: T, categoryId: CAT, index: 0, name: 'Général', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.message.create({ data: { id: M, threadId: T, senderId: OWN, content: 'c', iv: 'iv', nonce: '' } });
    });

    afterAll(async () => {
        await prisma.message.deleteMany({ where: { threadId: T } });
        await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, MEM] } } });
    });

    test('envoi ordinaire : accusé de réception et diffusion new-message', async () => {
        await attach(OWN);
        emitted.length = 0;
        const ack = await send('iv-ancien');
        expect(ack.id).toBeTruthy();
        expect(ack.sender.id).toBe(OWN);
        await new Promise((r) => setTimeout(r, 100));
        expect(emitted.some((e) => e.room === `thread:${T}` && e.event === 'new-message')).toBe(true);
    });

    test('envoi sans accès : refusé comme avant', async () => {
        await attach(`${RUN}-nobody`);
        const ack = await send('iv-ancien');
        expect(ack.error).toBe('Accès refusé');
        expect(errors).toContain('Accès refusé au salon.');
    });

    test('iv m3 d\'auteur rt1 : refusé, rien n\'est écrit', async () => {
        await attach(OWN);
        const before = await prisma.message.count({ where: { threadId: T } });
        const ack = await send(m3('rt1:7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f'));
        expect(ack.error).toBe('Format de message refusé.');
        expect(errors).toContain('Format de message refusé.');
        expect(await prisma.message.count({ where: { threadId: T } })).toBe(before);
    });

    test('iv m3 d\'auteur ai : accepté', async () => {
        await attach(OWN);
        const ack = await send(m3('ai'));
        expect(ack.id).toBeTruthy();
    });

    test('nonce m3/d3 d\'auteur non permis : refusé, rien n\'est écrit ; nonce ai ou ordinaire accepté', async () => {
        await attach(OWN);
        const before = await prisma.message.count({ where: { threadId: T } });
        const send2 = (nonce: string) => new Promise<any>(async (resolve) => {
            await handlers.get('send-message')!({ threadId: T, content: 'x', iv: 'iv-ancien', nonce, context: 'workspace' }, resolve);
            setTimeout(() => resolve(undefined), 200);
        });
        const RT = 'rt1:7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f';
        for (const nonce of [m3(RT), 'm3.mal', `d3.AAAA.c1.${RT}..1`]) {
            const ack = await send2(nonce);
            expect(ack.error).toBe('Format de message refusé.');
        }
        expect(await prisma.message.count({ where: { threadId: T } })).toBe(before);
        expect((await send2(m3('ai'))).id).toBeTruthy();
        expect((await send2('n_123')).id).toBeTruthy();
    });

    test('modification : l\'auteur modifie, un autre membre est refusé, un iv rt1 est refusé', async () => {
        await attach(OWN);
        emitted.length = 0;
        await handlers.get('edit-message')!({ id: M, content: 'nouveau', iv: 'iv2' });
        expect((await prisma.message.findUnique({ where: { id: M } }))?.content).toBe('nouveau');
        expect(emitted.some((e) => e.event === 'edit-message')).toBe(true);

        await handlers.get('edit-message')!({ id: M, content: 'rt', iv: m3('rt1:7d3f2c1e-8a4b-4c6d-9e0f-1a2b3c4d5e6f') });
        expect(errors).toContain('Format de message refusé.');
        expect((await prisma.message.findUnique({ where: { id: M } }))?.content).toBe('nouveau');

        await attach(MEM);
        await handlers.get('edit-message')!({ id: M, content: 'pirate', iv: 'iv3' });
        expect(errors).toContain('Interdit.');
        expect((await prisma.message.findUnique({ where: { id: M } }))?.content).toBe('nouveau');
    });
});

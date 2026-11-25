import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Outils IA du domaine `messages` (L15f), contre une vraie base. Ignoré sans DATABASE_URL.
 * Pour chaque outil mutant : un utilisateur SANS le droit échoue comme la route ou le socket (même service, même
 * statut) et rien n'est modifié ; un identifiant d'une autre org est refusé ; les MP restent hors du runtime (EX-13).
 */

const emitted: Array<{ room: string; event: string }> = [];
mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: (room: string) => ({ emit: (event: string) => { emitted.push({ room, event }); } }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils messages, réactions, MP', () => {
    const RUN = `l15f-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OTHER_ORG = `${RUN}-other`;
    const OWN = `${RUN}-own`;
    const MEM = `${RUN}-mem`;
    const OUT = `${RUN}-out`;
    const SPACE = `${RUN}-space`;
    const OSPACE = `${RUN}-ospace`;
    const CAT = `${RUN}-cat`;
    const OCAT = `${RUN}-ocat`;
    const T = `${RUN}-t`;
    const PRIV = `${RUN}-priv`;
    const OT = `${RUN}-ot`;
    const M_OWN = `${RUN}-m-own`;
    const M_MEM = `${RUN}-m-mem`;
    const M_PRIV = `${RUN}-m-priv`;
    const M_OTHER = `${RUN}-m-other`;
    const DM_OWN = `${RUN}-dm-own`;
    const DM_OUT = `${RUN}-dm-out`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let tool: (name: string) => NonNullable<ReturnType<typeof import('../toolRegistry.js').getToolSpec>>;
    let svc: typeof import('../../messagesService.js');
    let rsvc: typeof import('../../reactionsService.js');

    const call = async (name: string, userId: string, args: unknown, opts: { orgId?: string; runtime?: boolean } = {}) => {
        const spec = tool(name);
        return spec.execute!({ orgId: opts.orgId ?? ORG, userId, args: spec.parameters.parse(args), runtime: opts.runtime });
    };
    const denied = (r: { ok: boolean; status?: number }, status: number) => {
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(status);
    };
    const exists = async (id: string) => (await prisma.message.findUnique({ where: { id }, select: { id: true } })) !== null;

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const reg = await import('../toolRegistry.js');
        svc = await import('../../messagesService.js');
        rsvc = await import('../../reactionsService.js');
        tool = (n) => { const t = reg.getToolSpec(n); if (!t) throw new Error(n); return t; };
        for (const id of [OWN, MEM, OUT]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG } });
        await prisma.organization.create({ data: { id: OTHER_ORG, ownerId: OUT, name: OTHER_ORG } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEM, role: 'MEMBER' } });
        await prisma.orgMember.create({ data: { organizationId: OTHER_ORG, userId: OUT, role: 'OWNER' } });
        // OWN est aussi membre de l'autre org : un identifiant de cette org doit être refusé dans ORG.
        await prisma.orgMember.create({ data: { organizationId: OTHER_ORG, userId: OWN, role: 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Espace', ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.workSpace.create({ data: { id: OSPACE, orgId: OTHER_ORG, name: 'Autre', ownerId: OUT, membersId: [OUT, OWN] } });
        await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.category.create({ data: { id: OCAT, index: 0, name: 'Cat', workspaceId: OSPACE, ownerId: OUT, membersId: [OUT, OWN] } });
        await prisma.thread.create({ data: { id: T, categoryId: CAT, index: 0, name: 'Général', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.thread.create({ data: { id: PRIV, categoryId: CAT, index: 1, name: 'Privé', isPrivate: true, workspaceId: SPACE, ownerId: OWN, membersId: [OWN] } });
        await prisma.thread.create({ data: { id: OT, categoryId: OCAT, index: 0, name: 'Ailleurs', workspaceId: OSPACE, ownerId: OUT, membersId: [OUT, OWN] } });
        await prisma.message.create({ data: { id: M_OWN, threadId: T, senderId: OWN, content: 'c', iv: 'iv', nonce: '' } });
        await prisma.message.create({ data: { id: M_MEM, threadId: T, senderId: MEM, content: 'c', iv: 'iv', nonce: '' } });
        await prisma.message.create({ data: { id: M_PRIV, threadId: PRIV, senderId: OWN, content: 'c', iv: 'iv', nonce: '' } });
        await prisma.message.create({ data: { id: M_OTHER, threadId: OT, senderId: OWN, content: 'c', iv: 'iv', nonce: '' } });
        await prisma.dMMessage.create({ data: { id: DM_OWN, senderId: OWN, recipientId: MEM, content: 'c', nonce: 'n' } });
        await prisma.dMMessage.create({ data: { id: DM_OUT, senderId: OUT, recipientId: OWN, content: 'c', nonce: 'n' } });
    });

    afterAll(async () => {
        await prisma.dMMessage.deleteMany({ where: { id: { in: [DM_OWN, DM_OUT] } } });
        await prisma.message.deleteMany({ where: { threadId: { in: [T, PRIV, OT] } } });
        await prisma.thread.deleteMany({ where: { workspaceId: { in: [SPACE, OSPACE] } } });
        await prisma.category.deleteMany({ where: { workspaceId: { in: [SPACE, OSPACE] } } });
        await prisma.workSpace.deleteMany({ where: { id: { in: [SPACE, OSPACE] } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, OTHER_ORG] } } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, MEM, OUT] } } });
        await prisma.$disconnect();
    });

    test('registre : risques, politiques, MP en device_only (EX-13)', () => {
        const expectSpec = (n: string, risk: string, policy: string, runtime: string, category: string) => {
            const t = tool(n);
            expect([t.risk, t.defaultPolicy, t.runtime, t.category]).toEqual([risk, policy, runtime, category] as never);
        };
        expectSpec('read_thread_messages', 'R0', 'auto', 'yes', 'client');
        expectSpec('get_message', 'R0', 'auto', 'yes', 'client');
        expectSpec('send_message', 'R1', 'ask', 'yes', 'client');
        expectSpec('edit_message', 'R2', 'ask', 'yes', 'client');
        expectSpec('forward_message', 'R1', 'ask', 'yes', 'client');
        expectSpec('delete_message', 'R3', 'ask', 'yes', 'server');
        expectSpec('add_reaction', 'R1', 'ask', 'yes', 'server');
        expectSpec('remove_reaction', 'R2', 'ask', 'yes', 'server');
        expectSpec('list_reactions', 'R0', 'auto', 'yes', 'server');
        expectSpec('list_recent_dms', 'R0', 'auto', 'device_only', 'server');
        expectSpec('read_dm', 'R0', 'auto', 'device_only', 'client');
        expectSpec('send_dm', 'R1', 'ask', 'device_only', 'client');
        expectSpec('edit_dm', 'R2', 'ask', 'device_only', 'client');
        expectSpec('delete_dm', 'R3', 'ask', 'device_only', 'server');
        // Diffusion bornée : 10 mentions au plus par appel.
        const ids = (n: number) => Array.from({ length: n }, (_, i) => `u${i}`);
        expect(tool('send_message').parameters.safeParse({ threadId: 't', text: 'x', mentionUserIds: ids(10) }).success).toBe(true);
        expect(tool('send_message').parameters.safeParse({ threadId: 't', text: 'x', mentionUserIds: ids(11) }).success).toBe(false);
    });

    test('manifeste généré sans erreur pour le domaine', async () => {
        const { buildToolManifest } = await import('../toolManifest.js');
        const { toolRegistry } = await import('../toolRegistry.js');
        const entries = buildToolManifest(toolRegistry.filter(t => t.domain === 'messages'));
        expect(entries.length).toBe(14);
    });

    test('delete_message : sans MESSAGE_DELETE, échoue comme la route (403) et rien n’est supprimé', async () => {
        const viaRoute = await svc.deleteThreadMessage(MEM, M_OWN);
        const viaTool = await call('delete_message', MEM, { messageId: M_OWN });
        denied(viaTool, 403);
        expect(viaRoute.ok ? 0 : viaRoute.status).toBe(403);
        expect(await exists(M_OWN)).toBe(true);
    });

    test('delete_message : ex-membre du salon, même auteur du message : refusé (accès au salon avant la permission)', async () => {
        const ID = `${RUN}-m-former`;
        // MEM n'est pas membre du salon privé : il en a été retiré après y avoir écrit.
        await prisma.message.create({ data: { id: ID, threadId: PRIV, senderId: MEM, content: 'c', iv: 'iv', nonce: '' } });
        const r = await svc.deleteThreadMessage(MEM, ID);
        denied(r, 403);
        expect(await exists(ID)).toBe(true);
    });

    test('delete_message : message d’une autre org refusé, même pour son auteur', async () => {
        denied(await call('delete_message', OWN, { messageId: M_OTHER }), 403);
        expect(await exists(M_OTHER)).toBe(true);
    });

    test('delete_message : le propriétaire de l’org modère, diffusion au salon', async () => {
        emitted.length = 0;
        const r = await call('delete_message', OWN, { messageId: M_MEM });
        expect(r.ok).toBe(true);
        expect(await exists(M_MEM)).toBe(false);
        expect(emitted).toContainEqual({ room: `thread:${T}`, event: 'delete-message' });
    });

    test('add_reaction : sans accès au salon privé, échoue comme la route (403)', async () => {
        expect(await rsvc.canAccessMessageThread(MEM, M_PRIV)).toBe(false);
        denied(await call('add_reaction', MEM, { target: 'message', messageId: M_PRIV, emoji: '👍' }), 403);
        expect(await prisma.messageReaction.count({ where: { messageId: M_PRIV } })).toBe(0);
    });

    test('add_reaction : message d’une autre org refusé', async () => {
        denied(await call('add_reaction', OWN, { target: 'message', messageId: M_OTHER, emoji: '👍' }), 403);
    });

    test('add_reaction : jamais de bascule ; remove_reaction retire la mienne seulement', async () => {
        const a = await call('add_reaction', MEM, { target: 'message', messageId: M_OWN, emoji: '👍' });
        expect(a.ok && (a.data as { action: string }).action).toBe('added');
        const b = await call('add_reaction', MEM, { target: 'message', messageId: M_OWN, emoji: '👍' });
        expect(b.ok && (b.data as { action: string }).action).toBe('unchanged');
        expect(await prisma.messageReaction.count({ where: { messageId: M_OWN, userId: MEM } })).toBe(1);
        denied(await call('remove_reaction', OWN, { target: 'message', messageId: M_OWN, emoji: '👍' }), 404);
        const l = await call('list_reactions', OWN, { target: 'message', messageId: M_OWN });
        expect(l.ok && (l.data as { reactions: Array<{ count: number }> }).reactions[0]!.count).toBe(1);
        expect((await call('remove_reaction', MEM, { target: 'message', messageId: M_OWN, emoji: '👍' })).ok).toBe(true);
        expect(await prisma.messageReaction.count({ where: { messageId: M_OWN } })).toBe(0);
    });

    test('réaction à un MP : refusée au runtime (EX-13), à un non-participant, et hors org', async () => {
        denied(await call('add_reaction', MEM, { target: 'dm', messageId: DM_OWN, emoji: '👍' }, { runtime: true }), 403);
        denied(await call('add_reaction', OUT, { target: 'dm', messageId: DM_OWN, emoji: '👍' }, { orgId: OTHER_ORG }), 403);
        // OWN participe à DM_OUT, mais OUT n'est pas membre de ORG.
        denied(await call('list_reactions', OWN, { target: 'dm', messageId: DM_OUT }), 403);
        expect(await prisma.dMMessageReaction.count({ where: { dmMessageId: { in: [DM_OWN, DM_OUT] } } })).toBe(0);
        expect((await call('add_reaction', MEM, { target: 'dm', messageId: DM_OWN, emoji: '👍' })).ok).toBe(true);
        expect((await call('remove_reaction', MEM, { target: 'dm', messageId: DM_OWN, emoji: '👍' })).ok).toBe(true);
    });

    test('list_recent_dms : interlocuteurs membres de l’org seulement, sans contenu', async () => {
        const r = await call('list_recent_dms', OWN, {});
        expect(r.ok).toBe(true);
        const dms = (r as { data: { dms: Array<{ userId: string }> } }).data.dms;
        expect(dms.map(d => d.userId)).toEqual([MEM]);
        expect(JSON.stringify(r)).not.toContain('"content"');
        // Le service de la route garde tous les interlocuteurs (comportement inchangé).
        expect((await svc.listRecentDms(OWN)).map(d => d.userId).sort()).toEqual([MEM, OUT].sort());
    });

    test('delete_dm : le destinataire ne peut pas supprimer (comme le socket), ni le runtime', async () => {
        denied(await call('delete_dm', MEM, { dmMessageId: DM_OWN }), 403);
        denied(await call('delete_dm', OWN, { dmMessageId: DM_OWN }, { runtime: true }), 403);
        expect(await prisma.dMMessage.count({ where: { id: DM_OWN } })).toBe(1);
        emitted.length = 0;
        expect((await call('delete_dm', OWN, { dmMessageId: DM_OWN })).ok).toBe(true);
        expect(await prisma.dMMessage.count({ where: { id: DM_OWN } })).toBe(0);
        expect(emitted.some(e => e.event === 'dm:delete-message')).toBe(true);
    });
});

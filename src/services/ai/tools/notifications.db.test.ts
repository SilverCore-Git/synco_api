import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Outils Notifications et statut (L15e) contre une vraie base. Ce sont des gestes personnels : « sans permission »
 * veut dire ici « sur la notification, le salon ou l'espace d'un autre ». Ignoré sans DATABASE_URL.
 */

const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
mock.module('@/websocket/ws.js', () => ({
    io: {
        to: (room: string) => ({ emit: (event: string, payload: unknown) => { emitted.push({ room, event, payload }); } }),
        emit: () => {}, in: () => ({ socketsLeave: () => {} }),
    },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
    default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
mock.module('@/cdn/cdnClient.js', () => ({
    revokeUserTickets: async () => true,
    abortCdnUpload: async () => true,
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils Notifications et statut', () => {
    const RUN = `l15e-${Date.now()}`;
    const ME = `${RUN}-me`;
    const OTHER = `${RUN}-other`;
    const OUTSIDER = `${RUN}-outsider`;
    const ORG = `${RUN}-org`;
    const ORG2 = `${RUN}-org2`;
    const SPACE = `${RUN}-space`;
    const SPACE_PRIVATE = `${RUN}-space-p`;
    const THREAD = `${RUN}-thread`;
    const THREAD_OTHER_ORG = `${RUN}-thread2`;
    const THREAD_PRIVATE = `${RUN}-thread-p`;
    const THREAD_B = `${RUN}-thread-b`;
    const SPACE_B = `${RUN}-space-b`;
    const CAT = `${RUN}-cat`;
    const CAT2 = `${RUN}-cat2`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';

    const route = (user: string, method: string, path: string, body?: unknown) =>
        fetch(`${baseUrl}/api/notifications${path}`, {
            method,
            headers: { 'content-type': 'application/json', 'x-test-user': user },
            body: body === undefined ? undefined : JSON.stringify(body),
        });

    const callTool = async (name: string, userId: string, args: Record<string, unknown>, orgId = ORG) => {
        const { getToolSpec } = await import('@/services/ai/toolRegistry.js');
        const spec = getToolSpec(name);
        if (!spec?.execute) throw new Error(`outil absent : ${name}`);
        return spec.execute({ orgId, userId, args });
    };

    const notif = (userId: string, extra: Record<string, unknown> = {}) =>
        prisma.notification.create({ data: { userId, type: 'CUSTOM', title: 'T', body: 'B', ...extra } });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const { default: router } = await import('@/routes/notifications.js');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api/notifications', router);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

        for (const id of [ME, OTHER, OUTSIDER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OTHER, name: 'Org' } });
        await prisma.organization.create({ data: { id: ORG2, ownerId: OTHER, name: 'Org2' } });
        for (const userId of [ME, OTHER]) await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OTHER ? 'OWNER' : 'MEMBER' } });
        await prisma.orgMember.create({ data: { organizationId: ORG2, userId: OTHER, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OTHER, name: 'S', membersId: [OTHER, ME] } });
        await prisma.workSpace.create({ data: { id: SPACE_PRIVATE, orgId: ORG, ownerId: OTHER, name: 'SP', membersId: [OTHER] } });
        await prisma.category.create({ data: { id: CAT, index: 0, name: 'C', ownerId: OTHER, organizationId: ORG } });
        await prisma.category.create({ data: { id: CAT2, index: 0, name: 'C2', ownerId: OTHER, organizationId: ORG2 } });
        await prisma.thread.create({ data: { id: THREAD, categoryId: CAT, index: 0, name: 'general', ownerId: OTHER, organizationId: ORG, membersId: [ME, OTHER] } });
        await prisma.thread.create({ data: { id: THREAD_PRIVATE, categoryId: CAT, index: 1, name: 'prive', ownerId: OTHER, organizationId: ORG, isPrivate: true, membersId: [OTHER] } });
        // ME est aussi membre de l'org B, avec accès à un salon et un espace de B.
        await prisma.orgMember.create({ data: { organizationId: ORG2, userId: ME, role: 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE_B, orgId: ORG2, ownerId: OTHER, name: 'SB', membersId: [OTHER, ME] } });
        await prisma.thread.create({ data: { id: THREAD_B, categoryId: CAT2, index: 1, name: 'b', ownerId: OTHER, organizationId: ORG2, membersId: [ME, OTHER] } });
        await prisma.thread.create({ data: { id: THREAD_OTHER_ORG, categoryId: CAT2, index: 0, name: 'ailleurs', ownerId: OTHER, organizationId: ORG2, membersId: [OTHER] } });
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const users = [ME, OTHER, OUTSIDER];
        await prisma.notification.deleteMany({ where: { userId: { in: users } } });
        await prisma.thread.deleteMany({ where: { id: { in: [THREAD, THREAD_PRIVATE, THREAD_OTHER_ORG, THREAD_B] } } });
        await prisma.category.deleteMany({ where: { id: { in: [CAT, CAT2] } } });
        await prisma.workSpace.deleteMany({ where: { id: { in: [SPACE, SPACE_PRIVATE, SPACE_B] } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, ORG2] } } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG, ORG2] } } });
        await prisma.user.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });

    test('list_notifications : mes notifications seulement, bornées, sans le JSON brut', async () => {
        const mine = await notif(ME, { data: { threadId: 'th1', secret: 'x', nested: { a: 1 } } });
        await notif(OTHER, { title: 'privée' });
        const out = await callTool('list_notifications', ME, {});
        expect(out.ok).toBe(true);
        if (!out.ok) return;
        const data = out.data as { notifications: Array<{ id: string; context: Record<string, string> }>; total: number; unreadCount: number; truncated: boolean };
        expect(data.notifications.map(n => n.id)).toContain(mine.id);
        expect(data.notifications.every(n => !JSON.stringify(n).includes('privée'))).toBe(true);
        expect(data.notifications.find(n => n.id === mine.id)!.context).toEqual({ threadId: 'th1' });
        expect(data.truncated).toBe(false);

        for (let i = 0; i < 3; i++) await notif(ME);
        const page = await callTool('list_notifications', ME, { limit: 2 });
        expect(page.ok && (page.data as { notifications: unknown[]; truncated: boolean }).notifications.length).toBe(2);
        expect(page.ok && (page.data as { truncated: boolean }).truncated).toBe(true);
        const unread = await callTool('list_notifications', ME, { unreadOnly: true });
        expect(unread.ok && (unread.data as { notifications: Array<{ isRead: boolean }> }).notifications.every(n => !n.isRead)).toBe(true);
    });

    test('mark_notifications_read ids : la notification d\'un autre est refusée comme par la route, rien n\'est touché', async () => {
        const theirs = await notif(OTHER);
        const res = await route(ME, 'PATCH', `/${theirs.id}/read`);
        const out = await callTool('mark_notifications_read', ME, { ids: [theirs.id] });
        expect(res.status).toBe(403);
        expect(out.ok).toBe(false);
        // Statut uniforme (404) pour l'inconnu comme pour l'étranger : l'outil ne révèle pas l'existence.
        if (!out.ok) expect(out.status).toBe(404);
        expect((await prisma.notification.findUnique({ where: { id: theirs.id } }))!.isRead).toBe(false);
    });

    test('mark_notifications_read ids : mélange, seules les miennes sont marquées', async () => {
        const a = await notif(ME);
        const theirs = await notif(OTHER);
        const out = await callTool('mark_notifications_read', ME, { ids: [a.id, theirs.id, 'inconnue'] });
        expect(out.ok && (out.data as { count: number }).count).toBe(1);
        const row = await prisma.notification.findUnique({ where: { id: a.id } });
        expect(row!.isRead).toBe(true);
        expect(row!.readAt).not.toBeNull();
        expect((await prisma.notification.findUnique({ where: { id: theirs.id } }))!.isRead).toBe(false);
    });

    test('mark_notifications_read : une relecture ne repousse pas readAt', async () => {
        const a = await notif(ME);
        await callTool('mark_notifications_read', ME, { ids: [a.id] });
        const first = (await prisma.notification.findUnique({ where: { id: a.id } }))!.readAt!;
        await new Promise(r => setTimeout(r, 20));
        const again = await callTool('mark_notifications_read', ME, { ids: [a.id] });
        expect(again.ok).toBe(true);
        expect((await prisma.notification.findUnique({ where: { id: a.id } }))!.readAt!.getTime()).toBe(first.getTime());
    });

    test('mark_notifications_read par salon et par correspondant : les miennes seulement', async () => {
        const t1 = await notif(ME, { data: { threadId: `${RUN}-tt` } });
        const t2 = await notif(ME, { data: { threadId: `${RUN}-autre` } });
        const tOther = await notif(OTHER, { data: { threadId: `${RUN}-tt` } });
        const d1 = await notif(ME, { data: { dmUserId: `${RUN}-peer` } });
        const byThread = await callTool('mark_notifications_read', ME, { threadId: `${RUN}-tt` });
        expect(byThread.ok && (byThread.data as { count: number }).count).toBe(1);
        const byPeer = await callTool('mark_notifications_read', ME, { peerId: `${RUN}-peer` });
        expect(byPeer.ok && (byPeer.data as { count: number }).count).toBe(1);
        const read = async (id: string) => (await prisma.notification.findUnique({ where: { id } }))!.isRead;
        expect([await read(t1.id), await read(d1.id), await read(t2.id), await read(tOther.id)]).toEqual([true, true, false, false]);
    });

    test('mark_notifications_read all : les miennes seulement ; deux critères refusés', async () => {
        const mine = await notif(ME);
        const theirs = await notif(OTHER);
        const both = await callTool('mark_notifications_read', ME, { all: true, threadId: 'x' });
        expect(both.ok).toBe(false);
        if (!both.ok) expect(both.status).toBe(400);
        expect((await prisma.notification.findUnique({ where: { id: mine.id } }))!.isRead).toBe(false);
        const out = await callTool('mark_notifications_read', ME, { all: true });
        expect(out.ok).toBe(true);
        expect((await prisma.notification.findUnique({ where: { id: mine.id } }))!.isRead).toBe(true);
        expect((await prisma.notification.findUnique({ where: { id: theirs.id } }))!.isRead).toBe(false);
    });

    test('dismiss_notification : celle d\'un autre est refusée comme par la route, la mienne est supprimée', async () => {
        const theirs = await notif(OTHER);
        const res = await route(ME, 'DELETE', `/${theirs.id}`);
        const out = await callTool('dismiss_notification', ME, { id: theirs.id });
        expect(res.status).toBe(403);
        expect(out.ok).toBe(false);
        expect(await prisma.notification.count({ where: { id: theirs.id } })).toBe(1);
        const mine = await notif(ME);
        expect((await callTool('dismiss_notification', ME, { id: mine.id })).ok).toBe(true);
        expect(await prisma.notification.count({ where: { id: mine.id } })).toBe(0);
        expect((await callTool('dismiss_notification', ME, { id: mine.id })).ok).toBe(false);
    });

    const mutesOf = async (userId: string) => {
        const u = await prisma.user.findUnique({ where: { id: userId }, select: { notificationPreferences: true } });
        return (u?.notificationPreferences ?? {}) as { mutedThreads?: Record<string, string | null>; mutedSpaces?: Record<string, string | null> };
    };

    test('set_mutes : salon et espace accessibles, jusqu\'à une date ou sans fin, puis réactivation', async () => {
        const until = new Date(Date.now() + 3600_000).toISOString();
        const out = await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD, muted: true, until }, { kind: 'space', id: SPACE, muted: true }] });
        expect(out.ok && out.data).toEqual({ muted: 2, unmuted: 0 });
        const prefs = await mutesOf(ME);
        expect(prefs.mutedThreads![THREAD]).toBe(until);
        expect(prefs.mutedSpaces![SPACE]).toBeNull();
        const off = await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD, muted: false }, { kind: 'space', id: SPACE, muted: false }] });
        expect(off.ok && off.data).toEqual({ muted: 0, unmuted: 2 });
        const after = await mutesOf(ME);
        expect(after.mutedThreads![THREAD]).toBeUndefined();
        expect(after.mutedSpaces![SPACE]).toBeUndefined();
    });

    test('set_mutes : salon d\'une autre org, salon privé ou espace sans y être, inconnu : refusés, rien n\'est écrit', async () => {
        for (const t of [
            { kind: 'thread', id: THREAD_OTHER_ORG }, { kind: 'thread', id: THREAD_PRIVATE },
            { kind: 'space', id: SPACE_PRIVATE }, { kind: 'thread', id: 'inconnu' },
        ]) {
            const out = await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD, muted: true }, { ...t, muted: true }] });
            expect(out.ok).toBe(false);
            if (!out.ok) expect(out.status).toBe(404);
        }
        const prefs = await mutesOf(ME);
        expect(prefs.mutedThreads?.[THREAD]).toBeUndefined();
        expect(prefs.mutedThreads?.[THREAD_OTHER_ORG]).toBeUndefined();
    });

    test('set_mutes : membre des deux orgs, sourdine depuis l\'org A sur un salon ou un espace de l\'org B : refusée', async () => {
        for (const t of [{ kind: 'thread', id: THREAD_B }, { kind: 'space', id: SPACE_B }]) {
            const out = await callTool('set_mutes', ME, { targets: [{ ...t, muted: true }] }, ORG);
            expect(out.ok).toBe(false);
            if (!out.ok) expect(out.status).toBe(404);
        }
        expect((await mutesOf(ME)).mutedThreads?.[THREAD_B]).toBeUndefined();
        // Depuis l'org B, le même geste réussit : c'est bien l'org de la conversation qui décide.
        const ok = await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD_B, muted: true }] }, ORG2);
        expect(ok.ok).toBe(true);
        await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD_B, muted: false }] }, ORG2);
    });

    test('set_mutes : un non-membre de l\'org est refusé', async () => {
        const out = await callTool('set_mutes', OUTSIDER, { targets: [{ kind: 'thread', id: THREAD, muted: true }] });
        expect(out.ok).toBe(false);
    });

    test('set_mutes : échéance passée ou à plus d\'un an refusée ; la route reste inchangée', async () => {
        const past = await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD, muted: true, until: new Date(Date.now() - 1000).toISOString() }] });
        expect(past.ok).toBe(false);
        const far = await callTool('set_mutes', ME, { targets: [{ kind: 'thread', id: THREAD, muted: true, until: new Date(Date.now() + 400 * 86400_000).toISOString() }] });
        expect(far.ok).toBe(false);
        const res = await route(ME, 'PUT', '/mutes', { kind: 'thread', id: THREAD, muted: true, duration: '8h' });
        expect(res.status).toBe(200);
        const until = (await mutesOf(ME)).mutedThreads![THREAD]!;
        expect(Date.parse(until) - Date.now()).toBeGreaterThan(7.9 * 3600_000);
        const forever = await route(ME, 'PUT', '/mutes', { kind: 'thread', id: THREAD, muted: true });
        expect(forever.status).toBe(200);
        expect((await mutesOf(ME)).mutedThreads![THREAD]).toBeNull();
        await route(ME, 'PUT', '/mutes', { kind: 'thread', id: THREAD, muted: false });
        expect((await mutesOf(ME)).mutedThreads![THREAD]).toBeUndefined();
    });

    test('notify_me : une notification pour soi seul, texte nettoyé, limitée par heure', async () => {
        const before = await prisma.notification.count({ where: { userId: OTHER } });
        const out = await callTool('notify_me', ME, { title: '  Appeler\n Paul‮  ', body: 'ligne1\nligne2' });
        expect(out.ok).toBe(true);
        if (!out.ok) return;
        const row = await prisma.notification.findUnique({ where: { id: (out.data as { id: string }).id } });
        expect(row!.userId).toBe(ME);
        expect(row!.senderId).toBe(ME);
        expect(row!.type).toBe('CUSTOM');
        expect(row!.title).toBe('Rappel Synco AI : Appeler Paul');
        expect(row!.body).toBe('ligne1 ligne2');
        expect(await prisma.notification.count({ where: { userId: OTHER } })).toBe(before);

        const bad = await callTool('notify_me', ME, { title: 'x', userId: OTHER });
        expect(bad.ok).toBe(false);
        const empty = await callTool('notify_me', ME, { title: '​ \n' });
        expect(empty.ok).toBe(false);

        // 20 par heure : 1 créée ci-dessus, 19 de plus passent, la suivante est refusée.
        for (let i = 0; i < 19; i++) expect((await callTool('notify_me', ME, { title: `r${i}` })).ok).toBe(true);
        const over = await callTool('notify_me', ME, { title: 'trop' });
        expect(over.ok).toBe(false);
        if (!over.ok) expect(over.status).toBe(429);
        // Supprimer les rappels ne rend pas le quota : le compteur est propre, pas la liste des notifications.
        await prisma.notification.deleteMany({ where: { userId: ME } });
        const afterDelete = await callTool('notify_me', ME, { title: 'encore' });
        expect(afterDelete.ok).toBe(false);
        // Le plafond est par utilisateur.
        expect((await callTool('notify_me', OTHER, { title: 'à moi' })).ok).toBe(true);
    });

    test('notify_me : appels simultanés, jamais plus que le plafond ; liens et domaines neutralisés', async () => {
        const U = OUTSIDER;
        const results = await Promise.all(Array.from({ length: 30 }, (_, i) => callTool('notify_me', U, { title: `p${i}` })));
        expect(results.filter(r => r.ok).length).toBeLessThanOrEqual(20);
        expect(await prisma.notification.count({ where: { userId: U } })).toBe(results.filter(r => r.ok).length);

        await prisma.user.update({ where: { id: U }, data: { notificationPreferences: {} } });
        const out = await callTool('notify_me', U, { title: 'Voir https://evil.example/x?a=1', body: 'aller sur www.evil.fr ou evil.com/pay, écrire à a@b.fr' });
        expect(out.ok).toBe(true);
        if (!out.ok) return;
        const row = await prisma.notification.findUnique({ where: { id: (out.data as { id: string }).id } });
        expect(row!.title).toBe('Rappel Synco AI : Voir [lien retiré]');
        expect(row!.body).not.toMatch(/evil/);
        expect(row!.body).toContain('[lien retiré]');
    });

    test('set_my_status : sans connexion, seule la préférence est écrite, rien n\'est diffusé ; le message n\'est pas touché', async () => {
        emitted.length = 0;
        const msg = await callTool('set_my_status_message', ME, { message: '  En\nréunion  ', until: new Date(Date.now() + 3600_000).toISOString() });
        expect(msg.ok && msg.data).toMatchObject({ message: 'En réunion' });
        const out = await callTool('set_my_status', ME, { status: 'dnd' });
        expect(out.ok).toBe(true);
        if (out.ok) expect(out.data).toMatchObject({ status: 'offline' });
        const data = (await prisma.user.findUnique({ where: { id: ME }, select: { data: true } }))!.data as Record<string, unknown>;
        expect(data.lastStatus).toBe('dnd');
        expect(data.statusMessage).toBe('En réunion');
        expect(emitted.length).toBe(0);
        const cleared = await callTool('set_my_status_message', ME, { clear: true });
        expect(cleared.ok).toBe(true);
        expect(((await prisma.user.findUnique({ where: { id: ME }, select: { data: true } }))!.data as Record<string, unknown>).statusMessage).toBeNull();
        // Un argument de message n'est plus admis par set_my_status.
        expect((await callTool('set_my_status', ME, { status: 'online', message: 'x' })).ok).toBe(false);
    });

    test('set_my_status : connecté, le statut est diffusé aux organisations du membre ; away et invisible traduits', async () => {
        const presence = await import('@/services/presence.js');
        const { io } = await import('@/websocket/ws.js');
        const socket = { id: `${RUN}-sock`, data: { userId: ME }, rooms: new Set([`org:${ORG}`]) };
        await presence.registerConnection(io as never, socket as never);
        emitted.length = 0;
        const away = await callTool('set_my_status', ME, { status: 'away' });
        expect(away.ok && (away.data as { status: string }).status).toBe('idle');
        expect(emitted).toContainEqual({ room: `org:${ORG}`, event: 'user-status-changed', payload: { userId: ME, status: 'idle' } });
        expect(emitted.every(e => e.room === `org:${ORG}` || e.room === `org:${ORG2}`)).toBe(true);
        const inv = await callTool('set_my_status', ME, { status: 'invisible' });
        expect(inv.ok && (inv.data as { status: string }).status).toBe('offline');
        const prefs = (await prisma.user.findUnique({ where: { id: ME }, select: { data: true } }))!.data as Record<string, unknown>;
        expect(prefs.lastStatus).toBe('offline');
        await presence.unregisterConnection(io as never, socket as never);
    });

    test('set_my_status_message : vide après nettoyage, échéance passée, lointaine ou sans message, deux modes : refusés', async () => {
        const before = (await prisma.user.findUnique({ where: { id: OTHER }, select: { data: true } }))!.data;
        const cases: Array<Record<string, unknown>> = [
            { message: '\u200b\n ' },
            { message: 'x', until: new Date(Date.now() - 1000).toISOString() },
            { until: new Date(Date.now() + 3600_000).toISOString() },
            { message: 'x', until: new Date(Date.now() + 40 * 86400_000).toISOString() },
            { message: 'x'.repeat(201) },
            { message: 'x', clear: true },
            {},
        ];
        for (const args of cases) expect((await callTool('set_my_status_message', OTHER, args)).ok).toBe(false);
        expect((await callTool('set_my_status', OTHER, { status: 'idle' })).ok).toBe(false);
        expect((await prisma.user.findUnique({ where: { id: OTHER }, select: { data: true } }))!.data).toEqual(before);
    });

    test('set_my_status_message : un message trop long mais valide est tronqué à 100 caractères', async () => {
        const out = await callTool('set_my_status_message', OTHER, { message: 'é'.repeat(150) });
        expect(out.ok && (out.data as { message: string }).message.length).toBe(100);
    });

    test('lecture par les autres membres : liste blanche de User.data, message échu absent', async () => {
        const { publicUserData } = await import('@/services/presence.js');
        const past = new Date(Date.now() - 1000).toISOString();
        const shown = publicUserData({ status: 'offline', lastStatus: 'offline', workspaceOrder: ['x'], statusMessage: 'Absent', statusMessageUntil: past });
        expect(shown).toEqual({ status: 'offline' });
        const live = publicUserData({ status: 'online', lastStatus: 'dnd', secret: 1, statusMessage: 'Là' });
        expect(live).toEqual({ status: 'online', statusMessage: 'Là' });
    });
});

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Outils du domaine Tâches (L15a) contre une vraie base : sans la permission, l'outil échoue exactement
 * comme la route (même statut, même message). Ignoré sans DATABASE_URL. Données sous un préfixe unique.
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
mock.module('@/cdn/cdnClient.js', () => ({
    revokeUserTickets: async () => true,
    abortCdnUpload: async () => true,
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils Tâches : refus identiques à ceux des routes', () => {
    const RUN = `l15a-${Date.now()}`;
    const OWNER = `${RUN}-owner`;
    const MEMBER = `${RUN}-member`;
    const OUTSIDER = `${RUN}-outsider`;
    const ORG = `${RUN}-org`;
    const ORG_OFF = `${RUN}-off`;
    const TASK = `${RUN}-task`;
    const LIST = `${RUN}-list`;
    const TAG = `${RUN}-tag`;
    const FILE = `${RUN}-file`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';

    const route = (user: string, method: string, path: string, body?: unknown) =>
        fetch(`${baseUrl}/api/tasks/${path}`, {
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

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const { default: tasksRouter } = await import('@/routes/tasks.js');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) (req as Request & { user?: { sub: string } }).user = { sub };
            next();
        });
        app.use('/api/tasks', tasksRouter);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

        for (const id of [OWNER, MEMBER, OUTSIDER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['todo'], activeModules: { todo: true } } });
        await prisma.organization.create({ data: { id: ORG_OFF, ownerId: OWNER, name: 'Off', features: ['todo'], activeModules: { todo: false } } });
        for (const userId of [OWNER, MEMBER]) {
            await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        }
        await prisma.orgMember.create({ data: { organizationId: ORG_OFF, userId: OWNER, role: 'OWNER' } });
        await prisma.todoList.create({ data: { id: LIST, title: 'Liste', organizationId: ORG, creatorId: OWNER } });
        await prisma.task.create({ data: { id: TASK, title: 'Tâche', organizationId: ORG, creatorId: OWNER } });
        await prisma.tag.create({ data: { id: TAG, name: 'Étiquette', organizationId: ORG, creatorId: OWNER } });
        await prisma.storedFile.create({
            data: {
                id: FILE, originalName: 'f.txt', mimeType: 'text/plain', size: 1n, blobId: `${RUN}-blob`, hash: 'h',
                encryptedFileKey: 'k', keyVersion: 1, iv: 'iv', ownerId: OWNER, orgId: ORG,
            },
        });
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const orgs = { in: [ORG, ORG_OFF] };
        await prisma.taskFileLink.deleteMany({ where: { taskId: TASK } });
        await prisma.storedFile.deleteMany({ where: { id: FILE } });
        await prisma.task.deleteMany({ where: { organizationId: orgs } });
        await prisma.todoList.deleteMany({ where: { organizationId: orgs } });
        await prisma.tag.deleteMany({ where: { organizationId: orgs } });
        await prisma.orgMember.deleteMany({ where: { organizationId: orgs } });
        await prisma.organization.deleteMany({ where: { id: orgs } });
        await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER, OUTSIDER] } } });
        await prisma.$disconnect();
    });

    interface Case { tool: string; args: () => Record<string, unknown>; method: string; path: () => string; body?: () => unknown; }
    const cases: Case[] = [
        { tool: 'create_task', args: () => ({ title: 'x' }), method: 'POST', path: () => `${ORG}/tasks`, body: () => ({ title: 'x' }) },
        { tool: 'create_task', args: () => ({ title: 'x', listId: LIST }), method: 'POST', path: () => `${ORG}/lists/${LIST}/tasks`, body: () => ({ title: 'x' }) },
        { tool: 'update_task', args: () => ({ taskId: TASK, title: 'y' }), method: 'PUT', path: () => `${ORG}/tasks/${TASK}`, body: () => ({ title: 'y' }) },
        { tool: 'complete_task', args: () => ({ taskId: TASK }), method: 'PUT', path: () => `${ORG}/tasks/${TASK}`, body: () => ({ status: 'DONE' }) },
        { tool: 'delete_task', args: () => ({ taskId: TASK }), method: 'DELETE', path: () => `${ORG}/tasks/${TASK}` },
        { tool: 'reorder_my_tasks', args: () => ({ order: [TASK] }), method: 'PUT', path: () => `${ORG}/task-order`, body: () => ({ orderedTaskIds: [TASK] }) },
        { tool: 'create_task_list', args: () => ({ title: 'L' }), method: 'POST', path: () => `${ORG}/lists`, body: () => ({ title: 'L' }) },
        { tool: 'update_task_list', args: () => ({ listId: LIST, title: 'L2' }), method: 'PUT', path: () => `${ORG}/lists/${LIST}`, body: () => ({ title: 'L2' }) },
        { tool: 'delete_task_list', args: () => ({ listId: LIST }), method: 'DELETE', path: () => `${ORG}/lists/${LIST}` },
        { tool: 'create_task_tag', args: () => ({ name: `${RUN}-t2` }), method: 'POST', path: () => `${ORG}/tags`, body: () => ({ name: `${RUN}-t` }) },
        { tool: 'update_task_tag', args: () => ({ tagId: TAG, name: 'z' }), method: 'PUT', path: () => `${ORG}/tags/${TAG}`, body: () => ({ name: 'z' }) },
        { tool: 'delete_task_tag', args: () => ({ tagId: TAG }), method: 'DELETE', path: () => `${ORG}/tags/${TAG}` },
        { tool: 'attach_file_to_task', args: () => ({ taskId: TASK, fileId: FILE }), method: 'POST', path: () => `${ORG}/tasks/${TASK}/files/${FILE}` },
        { tool: 'detach_file_from_task', args: () => ({ taskId: TASK, fileId: FILE }), method: 'DELETE', path: () => `${ORG}/tasks/${TASK}/files/${FILE}` },
    ];

    // Un non-membre de l'org est refusé partout ; un membre sans rôle n'a aucun droit sur les éléments d'un autre.
    // Chaque refus doit être celui de la route, au statut et au message près.
    for (const user of ['OUTSIDER', 'MEMBER'] as const) {
        for (const c of cases) {
            test(`${c.tool} (${c.method} ${c.path().replace(/^.*?\//, '')}) : ${user} sans permission, l'outil échoue comme la route`, async () => {
                const userId = user === 'OUTSIDER' ? OUTSIDER : MEMBER;
                const res = await route(userId, c.method, c.path(), c.body?.());
                const out = await callTool(c.tool, userId, c.args());
                if (res.status < 400) {
                    // Un membre simple peut légitimement créer ; on ne compare que les refus.
                    expect(user).toBe('MEMBER');
                    expect(['create_task', 'create_task_list', 'create_task_tag', 'reorder_my_tasks']).toContain(c.tool);
                    expect(out.ok).toBe(true);
                    return;
                }
                expect(out.ok).toBe(false);
                if (out.ok) return;
                const body = (await res.json()) as { error: string };
                expect(out.status).toBe(res.status);
                expect(out.error).toBe(body.error);
            });
        }
    }

    test('un non-membre est refusé 403 par chaque outil mutant', async () => {
        for (const c of cases) {
            const out = await callTool(c.tool, OUTSIDER, c.args());
            expect(out.ok).toBe(false);
            if (!out.ok) expect(out.status).toBe(403);
        }
    });

    test('un membre sans rôle ne peut ni modifier ni supprimer les éléments d\'un autre', async () => {
        for (const tool of ['update_task', 'complete_task', 'delete_task', 'update_task_list', 'delete_task_list', 'update_task_tag', 'delete_task_tag', 'detach_file_from_task']) {
            const c = cases.find(x => x.tool === tool)!;
            const out = await callTool(tool, MEMBER, c.args());
            expect(out.ok).toBe(false);
            if (!out.ok) expect(out.status).toBe(403);
        }
    });

    test('module Tâches désactivé : l\'outil est refusé comme la route', async () => {
        const res = await route(OWNER, 'POST', `${ORG_OFF}/lists`, { title: 'L' });
        const out = await callTool('create_task_list', OWNER, { title: 'L' }, ORG_OFF);
        expect(res.status).toBe(403);
        expect(out.ok).toBe(false);
        if (!out.ok) {
            expect(out.status).toBe(403);
            expect(out.error).toBe(((await res.json()) as { error: string }).error);
        }
        for (const name of ['read_tasks', 'list_task_lists', 'list_task_tags', 'list_archived_tasks']) {
            const r = await callTool(name, OWNER, {}, ORG_OFF);
            expect(r.ok).toBe(false);
        }
    });

    test('lectures : un non-membre est refusé, un membre lit', async () => {
        for (const name of ['list_task_tags', 'list_archived_tasks']) {
            const out = await callTool(name, OUTSIDER, {});
            expect(out.ok).toBe(false);
            if (!out.ok) expect(out.status).toBe(403);
            expect((await callTool(name, MEMBER, {})).ok).toBe(true);
        }
        const r = await callTool('list_task_lists', OWNER, {});
        expect(r.ok).toBe(true);
    });

    test('parcours du propriétaire : liste, tâche dans la liste, étiquette, pièce liée, réordonnancement, nettoyage', async () => {
        const list = await callTool('create_task_list', OWNER, { title: 'Parcours' });
        expect(list.ok).toBe(true);
        const listId = list.ok ? (list.data as { id: string }).id : '';

        const tag = await callTool('create_task_tag', OWNER, { name: `${RUN}-p`, color: '#112233' });
        expect(tag.ok).toBe(true);
        const tagId = tag.ok ? (tag.data as { id: string }).id : '';
        expect((await callTool('create_task_tag', OWNER, { name: `${RUN}-p` })).ok).toBe(false);

        const task = await callTool('create_task', OWNER, { title: 'Dans la liste', listId, tagIds: [tagId] });
        expect(task.ok).toBe(true);
        const created = task.ok ? (task.data as { id: string; todoListId: string; tags: { id: string }[] }) : null;
        expect(created?.todoListId).toBe(listId);
        expect(created?.tags.map(t => t.id)).toEqual([tagId]);

        const sub = await callTool('create_task', OWNER, { title: 'Sous-tâche', parentId: created?.id });
        expect(sub.ok).toBe(true);

        expect((await callTool('attach_file_to_task', OWNER, { taskId: created?.id, fileId: FILE })).ok).toBe(true);
        expect((await callTool('detach_file_from_task', OWNER, { taskId: created?.id, fileId: FILE })).ok).toBe(true);
        expect((await callTool('reorder_my_tasks', OWNER, { order: [created?.id] })).ok).toBe(true);
        expect((await callTool('reorder_my_tasks', OWNER, { order: ['inconnue'] })).ok).toBe(false);

        const lists = await callTool('list_task_lists', OWNER, {});
        expect(lists.ok).toBe(true);
        expect((await callTool('update_task_list', OWNER, { listId, title: 'Renommée' })).ok).toBe(true);
        expect((await callTool('update_task_tag', OWNER, { tagId, color: '#445566' })).ok).toBe(true);
        expect((await callTool('delete_task', OWNER, { taskId: created?.id })).ok).toBe(true);
        expect((await callTool('delete_task_list', OWNER, { listId })).ok).toBe(true);
        expect((await callTool('delete_task_tag', OWNER, { tagId })).ok).toBe(true);
    });
});

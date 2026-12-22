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
    const SPACE = `${RUN}-space`;
    const SPACE_LIST = `${RUN}-slist`;
    const SPACE_TASK = `${RUN}-stask`;
    const PEER = `${RUN}-peer`; // membre de l'org, hors espace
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
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api/tasks', tasksRouter);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

        for (const id of [OWNER, MEMBER, OUTSIDER, PEER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['todo'], activeModules: { todo: true } } });
        await prisma.organization.create({ data: { id: ORG_OFF, ownerId: OWNER, name: 'Off', features: ['todo'], activeModules: { todo: false } } });
        for (const userId of [OWNER, MEMBER, PEER]) {
            await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        }
        await prisma.orgMember.create({ data: { organizationId: ORG_OFF, userId: OWNER, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'S', membersId: [OWNER, MEMBER] } });
        await prisma.todoList.create({ data: { id: SPACE_LIST, title: 'Liste espace', organizationId: ORG, spaceId: SPACE, creatorId: OWNER } });
        await prisma.task.create({ data: { id: SPACE_TASK, title: 'Tâche espace', organizationId: ORG, spaceId: SPACE, creatorId: OWNER } });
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
        await prisma.task.deleteMany({ where: { organizationId: orgs, parentTaskId: { not: null } } });
        await prisma.task.deleteMany({ where: { organizationId: orgs } });
        await prisma.todoList.deleteMany({ where: { organizationId: orgs } });
        await prisma.tag.deleteMany({ where: { organizationId: orgs } });
        await prisma.spacePermission.deleteMany({ where: { spaceId: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: orgs } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.organization.deleteMany({ where: { id: orgs } });
        await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER, OUTSIDER, PEER] } } });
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

    test('espace : la tâche d\'une liste et la sous-tâche prennent l\'espace de leur parent', async () => {
        const inList = await callTool('create_task', OWNER, { title: 'Dans la liste d\'espace', listId: SPACE_LIST });
        expect(inList.ok && (inList.data as { spaceId: string | null }).spaceId).toBe(SPACE);
        const sub = await callTool('create_task', OWNER, { title: 'Sous-tâche d\'espace', parentId: SPACE_TASK });
        expect(sub.ok && (sub.data as { spaceId: string | null }).spaceId).toBe(SPACE);
        // Par la route : même résultat, et un espace déclaré incohérent est refusé.
        const viaRoute = await route(OWNER, 'POST', `${ORG}/tasks`, { title: 'Sous-tâche route', parentTaskId: SPACE_TASK });
        expect(((await viaRoute.json()) as { spaceId: string | null }).spaceId).toBe(SPACE);
        const mismatch = await route(OWNER, 'POST', `${ORG}/tasks`, { title: 'x', parentTaskId: SPACE_TASK, spaceId: null });
        expect(mismatch.status).toBe(400);
    });

    test('espace : spaceId crée la tâche dans l\'espace ; un espace passé comme listId reçoit une erreur qui dit quoi faire', async () => {
        const inSpace = await callTool('create_task', OWNER, { title: 'Projet', spaceId: SPACE });
        expect(inSpace.ok && (inSpace.data as { spaceId: string | null }).spaceId).toBe(SPACE);
        const viaRoute = await route(OWNER, 'POST', `${ORG}/tasks`, { title: 'Projet route', spaceId: SPACE });
        expect(((await viaRoute.json()) as { spaceId: string | null }).spaceId).toBe(SPACE);
        // Le nom de l'espace (ce que le modèle passait) : accepté s'il est unique ; inconnu : erreur qui donne les ids.
        const spaceName = (await prisma.workSpace.findUnique({ where: { id: SPACE }, select: { name: true } }))!.name;
        const byName = await callTool('create_task', OWNER, { title: 'Par nom', spaceId: spaceName.toUpperCase() });
        expect(byName.ok && (byName.data as { spaceId: string | null }).spaceId).toBe(SPACE);
        const unknown = await callTool('create_task', OWNER, { title: 'x', spaceId: 'silvercore' });
        expect(unknown.ok).toBe(false);
        if (!unknown.ok) { expect(unknown.status).toBe(404); expect(unknown.error).toContain(SPACE); }
        const wrong = await callTool('create_task', OWNER, { title: 'x', listId: SPACE });
        expect(wrong.ok).toBe(false);
        if (!wrong.ok) expect(wrong.error).toContain('spaceId');
    });

    test('liste par titre : retrouvée dans l\'espace d\'autrui pour un membre, jamais pour un non-membre ; inconnue : erreur qui donne les listes', async () => {
        // Le modèle passait le titre affiché comme listId (prod : liste « Félix » de l'espace « Synco »).
        const spaceName = (await prisma.workSpace.findUnique({ where: { id: SPACE }, select: { name: true } }))!.name;
        const withSpace = await callTool('create_task', MEMBER, { title: 'Par titre', spaceId: spaceName, listId: 'LISTE ESPACE' });
        expect(withSpace.ok && (withSpace.data as { todoListId: string | null }).todoListId).toBe(SPACE_LIST);
        const noSpace = await callTool('create_task', MEMBER, { title: 'Par titre seul', listId: 'liste espace' });
        expect(noSpace.ok && (noSpace.data as { spaceId: string | null }).spaceId).toBe(SPACE);
        const peer = await callTool('create_task', PEER, { title: 'x', listId: 'Liste espace' });
        expect(peer.ok).toBe(false);
        if (!peer.ok) { expect(peer.status).toBe(404); expect(peer.error).not.toContain(SPACE_LIST); }
        const unknown = await callTool('create_task', MEMBER, { title: 'x', spaceId: SPACE, listId: 'Félix' });
        expect(unknown.ok).toBe(false);
        if (!unknown.ok) { expect(unknown.status).toBe(404); expect(unknown.error).toContain(SPACE_LIST); }
        const lists = await callTool('list_task_lists', MEMBER, { spaceId: spaceName });
        expect(lists.ok && (lists.data as { lists: { id: string }[] }).lists.map((l) => l.id)).toContain(SPACE_LIST);
    });

    test('espace et liste : avec et sans liste, la tâche arrive au bon endroit ; un parentId erroné n\'est jamais lu comme une liste introuvable', async () => {
        const spaceName = (await prisma.workSpace.findUnique({ where: { id: SPACE }, select: { name: true } }))!.name;
        const placed = (r: Awaited<ReturnType<typeof callTool>>) => r.ok
            ? { spaceId: (r.data as { spaceId: string | null }).spaceId, todoListId: (r.data as { todoListId: string | null }).todoListId }
            : r;
        // Avec liste : par id, avec l'espace (id ou nom) ou sans.
        expect(placed(await callTool('create_task', MEMBER, { title: 'a', spaceId: SPACE, listId: SPACE_LIST }))).toEqual({ spaceId: SPACE, todoListId: SPACE_LIST });
        expect(placed(await callTool('create_task', MEMBER, { title: 'b', spaceId: spaceName, listId: SPACE_LIST }))).toEqual({ spaceId: SPACE, todoListId: SPACE_LIST });
        expect(placed(await callTool('create_task', MEMBER, { title: 'c', listId: SPACE_LIST }))).toEqual({ spaceId: SPACE, todoListId: SPACE_LIST });
        // Sans liste : dans l'espace, ou dans l'organisation.
        expect(placed(await callTool('create_task', MEMBER, { title: 'd', spaceId: SPACE }))).toEqual({ spaceId: SPACE, todoListId: null });
        expect(placed(await callTool('create_task', MEMBER, { title: 'e' }))).toEqual({ spaceId: null, todoListId: null });

        // prod : liste « Félix » trouvée dans « Synco », puis son id rejeté — le 404 venait en fait de parentId.
        const badParent = await callTool('create_task', MEMBER, { title: 'x', spaceId: SPACE, listId: SPACE_LIST, parentId: `${RUN}-nope` });
        expect(badParent.ok).toBe(false);
        if (!badParent.ok) { expect(badParent.status).toBe(404); expect(badParent.error).toContain('parentId'); expect(badParent.error).not.toContain('Aucune liste'); }
        const badParentNoList = await callTool('create_task', MEMBER, { title: 'x', parentId: `${RUN}-nope` });
        expect(!badParentNoList.ok && badParentNoList.error).toContain('parentId');
        const listAsParent = await callTool('create_task', MEMBER, { title: 'x', spaceId: SPACE, listId: SPACE_LIST, parentId: SPACE_LIST });
        expect(listAsParent.ok).toBe(false);
        if (!listAsParent.ok) { expect(listAsParent.status).toBe(400); expect(listAsParent.error).toContain('parentId'); expect(listAsParent.error).not.toContain('Aucune liste'); }
        // Sous-tâche légitime dans une liste de l'espace : toujours acceptée.
        expect(placed(await callTool('create_task', OWNER, { title: 'sub', listId: SPACE_LIST, parentId: SPACE_TASK }))).toEqual({ spaceId: SPACE, todoListId: SPACE_LIST });

        // Export du 2026-12-22 : le modèle remplit tous les champs facultatifs (« » ou « , ») ; la tâche est créée
        // comme s'il les avait omis, sans erreur sur parentId.
        for (const filler of [' ', ',']) {
            const filled = await callTool('create_task', MEMBER, { title: 'faire a manger', description: 'pates au beurre', spaceId: filler, listId: filler, parentId: filler, tagIds: [] });
            expect(placed(filled)).toEqual({ spaceId: null, todoListId: null });
        }

        // Liste hors de l'espace demandé : refus explicite, plus de tâche créée en silence hors de l'espace.
        const outside = await callTool('create_task', OWNER, { title: 'x', spaceId: SPACE, listId: LIST });
        expect(outside.ok).toBe(false);
        if (!outside.ok) { expect(outside.status).toBe(400); expect(outside.error).toContain("n'est pas dans cet espace"); expect(outside.error).toContain(SPACE_LIST); }
        // Une liste vraiment inconnue reste un 404 qui donne les listes de l'espace.
        const unknown = await callTool('create_task', OWNER, { title: 'x', spaceId: SPACE, listId: `${RUN}-nolist` });
        expect(unknown.ok).toBe(false);
        if (!unknown.ok) { expect(unknown.status).toBe(404); expect(unknown.error).toContain(SPACE_LIST); }
    });

    test('espace : sans TASK_CREATE dans l\'espace, liste et sous-tâche sont refusées (outil et route)', async () => {
        await prisma.spacePermission.create({ data: { spaceId: SPACE, userId: MEMBER, permission: 'TASK_CREATE', value: 'DENY' } });
        const { invalidateUserPermissions } = await import('@/utils/getPermission.js');
        invalidateUserPermissions(MEMBER);
        const viaList = await callTool('create_task', MEMBER, { title: 'x', listId: SPACE_LIST });
        const routeList = await route(MEMBER, 'POST', `${ORG}/lists/${SPACE_LIST}/tasks`, { title: 'x' });
        expect(viaList.ok).toBe(false);
        expect(routeList.status).toBe(403);
        if (!viaList.ok) expect(viaList.status).toBe(403);
        const routeFree = await route(MEMBER, 'POST', `${ORG}/tasks`, { title: 'x', spaceId: SPACE });
        expect(routeFree.status).toBe(403);
        // Une sous-tâche reste permise à qui a les droits de sous-tâche, mais dans l'espace du parent.
        const sub = await callTool('create_task', MEMBER, { title: 'sub', parentId: SPACE_TASK });
        if (sub.ok) expect((sub.data as { spaceId: string | null }).spaceId).toBe(SPACE);
        await prisma.spacePermission.deleteMany({ where: { spaceId: SPACE } });
        invalidateUserPermissions(MEMBER);
    });

    test('assignation : pour une tâche ou une liste d\'espace, seuls les membres de l\'espace sont gardés', async () => {
        const created = await callTool('create_task', OWNER, { title: 'Assignée', listId: SPACE_LIST });
        expect(created.ok).toBe(true);
        const taskId = created.ok ? (created.data as { id: string }).id : '';
        const upd = await callTool('update_task', OWNER, { taskId, assigneeIds: [MEMBER, PEER, OUTSIDER] });
        expect(upd.ok).toBe(true);
        if (upd.ok) expect((upd.data as { assignees: { id: string }[] }).assignees.map(a => a.id)).toEqual([MEMBER]);
        const viaRoute = await route(OWNER, 'POST', `${ORG}/tasks`, { title: 'R', spaceId: SPACE, assigneeIds: [MEMBER, PEER] });
        expect(((await viaRoute.json()) as { assignees: { id: string }[] }).assignees.map(a => a.id)).toEqual([MEMBER]);

        const list = await callTool('update_task_list', OWNER, { listId: SPACE_LIST, assigneeId: PEER });
        expect(list.ok && (list.data as { assigneeId: string | null }).assigneeId).toBe(null);
        const ok = await callTool('update_task_list', OWNER, { listId: SPACE_LIST, assigneeId: MEMBER });
        expect(ok.ok && (ok.data as { assigneeId: string | null }).assigneeId).toBe(MEMBER);
    });

    test('réordonnancement : refus d\'une tâche d\'espace dont on n\'est pas membre, ou d\'une tâche privée d\'autrui', async () => {
        const outOfSpace = await callTool('reorder_my_tasks', PEER, { order: [SPACE_TASK] });
        expect(outOfSpace.ok).toBe(false);
        const others = await callTool('reorder_my_tasks', MEMBER, { order: [TASK] });
        expect(others.ok).toBe(false);
        expect((await callTool('reorder_my_tasks', MEMBER, { order: [SPACE_TASK] })).ok).toBe(true);
        expect((await route(PEER, 'PUT', `${ORG}/task-order`, { orderedTaskIds: [SPACE_TASK] })).status).toBe(400);
    });

    test('lectures bornées : indicateur truncated présent', async () => {
        const lists = await callTool('list_task_lists', OWNER, {});
        expect(lists.ok && typeof (lists.data as { truncated: boolean }).truncated).toBe('boolean');
        const tags = await callTool('list_task_tags', OWNER, {});
        expect(tags.ok && Array.isArray((tags.data as { tags: unknown[] }).tags)).toBe(true);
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

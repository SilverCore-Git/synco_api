import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Outils Rapports et Webhooks (L15h) contre une vraie base : sans la permission, l'outil échoue comme la route
 * (même statut), aucun secret de webhook ne sort jamais, un identifiant d'une autre org est inconnu.
 * Ignoré sans DATABASE_URL. Données sous un préfixe unique.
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

run('outils Rapports et Webhooks : refus identiques à ceux des routes', () => {
    const RUN = `l15h-${Date.now()}`;
    const OWNER = `${RUN}-owner`;
    const MEMBER = `${RUN}-member`;
    const OUTSIDER = `${RUN}-outsider`;
    const OWNER2 = `${RUN}-owner2`;
    const ORG = `${RUN}-org`;
    const ORG2 = `${RUN}-org2`;
    const SPACE = `${RUN}-space`;
    const SPACE_B = `${RUN}-spaceb`;
    const SPACE2 = `${RUN}-space2`;
    const THREAD = `${RUN}-thread`;
    const THREAD_B = `${RUN}-threadb`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';

    const route = (user: string, method: string, path: string, body?: unknown) =>
        fetch(`${baseUrl}/api/${path}`, {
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

    const reportBody = (over: Record<string, unknown> = {}) => ({
        name: 'Point', organizationId: ORG, rhythm: 'DAILY', sendTimes: [510],
        sections: [{ type: 'TASKS_ASSIGNED', position: 0 }], ...over,
    });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const { default: webhooksRouter } = await import('@/routes/webhooks.js');
        const { default: reportsRouter } = await import('@/routes/activityReports.js');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => {
            const sub = req.header('x-test-user');
            if (sub) Object.assign(req, { user: { sub } });
            next();
        });
        app.use('/api', webhooksRouter);
        app.use('/api/activity-reports', reportsRouter);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

        for (const id of [OWNER, MEMBER, OUTSIDER, OWNER2]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['todo'], activeModules: { todo: true } } });
        await prisma.organization.create({ data: { id: ORG2, ownerId: OWNER2, name: 'Org2', features: ['todo'], activeModules: { todo: true } } });
        for (const userId of [OWNER, MEMBER]) {
            await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
        }
        await prisma.orgMember.create({ data: { organizationId: ORG2, userId: OWNER2, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'S', membersId: [OWNER, MEMBER] } });
        await prisma.workSpace.create({ data: { id: SPACE_B, orgId: ORG, ownerId: OWNER, name: 'SB', membersId: [OWNER] } });
        await prisma.workSpace.create({ data: { id: SPACE2, orgId: ORG2, ownerId: OWNER2, name: 'S2', membersId: [OWNER2] } });
        await prisma.category.create({ data: { id: `${RUN}-cat`, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWNER, membersId: [OWNER, MEMBER] } });
        await prisma.category.create({ data: { id: `${RUN}-catb`, index: 0, name: 'CatB', workspaceId: SPACE_B, ownerId: OWNER, membersId: [OWNER] } });
        await prisma.thread.create({ data: { id: THREAD, categoryId: `${RUN}-cat`, index: 0, name: 'général', workspaceId: SPACE, ownerId: OWNER, membersId: [OWNER, MEMBER] } });
        await prisma.thread.create({ data: { id: THREAD_B, categoryId: `${RUN}-catb`, index: 0, name: 'autre', workspaceId: SPACE_B, ownerId: OWNER, membersId: [OWNER] } });
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const orgs = { in: [ORG, ORG2] };
        const spaces = { in: [SPACE, SPACE_B, SPACE2] };
        await prisma.activityReport.deleteMany({ where: { organizationId: orgs } });
        const hooks = await prisma.webhook.findMany({ where: { workspaceId: spaces }, select: { id: true } });
        const hookIds = { in: hooks.map(h => h.id) };
        await prisma.message.deleteMany({ where: { webhookId: hookIds } });
        await prisma.webhookMessage.deleteMany({ where: { webhookId: hookIds } });
        await prisma.webhookAuditLog.deleteMany({ where: { webhookId: hookIds } });
        await prisma.webhook.deleteMany({ where: { id: hookIds } });
        await prisma.thread.deleteMany({ where: { workspaceId: spaces } });
        await prisma.category.deleteMany({ where: { workspaceId: spaces } });
        await prisma.spacePermission.deleteMany({ where: { spaceId: spaces } });
        await prisma.workSpace.deleteMany({ where: { id: spaces } });
        await prisma.orgMember.deleteMany({ where: { organizationId: orgs } });
        await prisma.organization.deleteMany({ where: { id: orgs } });
        await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER, OUTSIDER, OWNER2] } } });
        await prisma.$disconnect();
    });

    // ----- Webhooks -----

    let webhookId = '';

    test('sans ORG_WEBHOOKS (membre, non-membre), create_webhook et list_webhooks échouent comme les routes', async () => {
        for (const userId of [MEMBER, OUTSIDER]) {
            const viaRoute = await route(userId, 'POST', `space/${SPACE}/webhooks`, { name: 'x', targetChannelId: THREAD });
            const viaTool = await callTool('create_webhook', userId, { spaceId: SPACE, name: 'x', targetChannelId: THREAD });
            expect(viaRoute.status).toBe(403);
            expect(viaTool.ok).toBe(false);
            if (!viaTool.ok) expect(viaTool.status).toBe(403);

            const listRoute = await route(userId, 'GET', `space/${SPACE}/webhooks`);
            const listTool = await callTool('list_webhooks', userId, { spaceId: SPACE });
            expect(listRoute.status).toBe(403);
            expect(listTool.ok).toBe(false);
            if (!listTool.ok) expect(listTool.status).toBe(403);
        }
        expect(await prisma.webhook.count({ where: { workspaceId: SPACE } })).toBe(0);
    });

    test('un espace d’une autre org est inconnu pour create_webhook', async () => {
        const r = await callTool('create_webhook', OWNER2, { spaceId: SPACE, name: 'x', targetChannelId: THREAD }, ORG2);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(404);
        expect(await prisma.webhook.count({ where: { workspaceId: SPACE } })).toBe(0);
    });

    test('create_webhook : salon d’un autre espace refusé comme la route', async () => {
        const viaRoute = await route(OWNER, 'POST', `space/${SPACE}/webhooks`, { name: 'x', targetChannelId: THREAD_B });
        const viaTool = await callTool('create_webhook', OWNER, { spaceId: SPACE, name: 'x', targetChannelId: THREAD_B });
        expect(viaRoute.status).toBe(400);
        expect(viaTool.ok).toBe(false);
        if (!viaTool.ok) expect(viaTool.status).toBe(400);
        await prisma.webhook.deleteMany({ where: { workspaceId: SPACE } });
    });

    test('create, get, list, update : aucun secret, jeton ni URL d’entrée dans les résultats (PC103, EX-8)', async () => {
        const created = await callTool('create_webhook', OWNER, { spaceId: SPACE, name: 'Intégration CI', targetChannelId: THREAD, e2eeEnabled: true });
        expect(created.ok).toBe(true);
        webhookId = (created as { ok: true; data: { webhook: { id: string } } }).data.webhook.id;
        const row = await prisma.webhook.findUniqueOrThrow({ where: { id: webhookId } });
        expect(row.requireSignature).toBe(true);
        expect(row.defaultThreadId).toBe(THREAD);

        const outputs = [
            created,
            await callTool('get_webhook', OWNER, { webhookId }),
            await callTool('list_webhooks', OWNER, { spaceId: SPACE }),
            await callTool('list_webhooks', OWNER, {}),
            await callTool('update_webhook', OWNER, { webhookId, name: 'Renommé', permissions: ['send_messages', 'send_embeds'] }),
        ];
        for (const out of outputs) {
            expect(out.ok).toBe(true);
            const text = JSON.stringify(out);
            expect(text).not.toContain(row.token);
            expect(text).not.toContain(row.secret);
            expect(text).not.toContain(row.privateKey ?? 'no-private-key');
            expect(text).not.toContain(row.publicKey ?? 'no-public-key');
            expect(text).not.toContain('/api/webhooks/');
            for (const key of ['"token"', '"secret"', '"privateKey"', '"keyIv"', '"url"', '"urlPreview"']) expect(text).not.toContain(key);
        }
        const after = await prisma.webhook.findUniqueOrThrow({ where: { id: webhookId } });
        expect(after.name).toBe('Renommé');
        expect(after.permissions).toEqual(['send_messages', 'send_embeds']);
    });

    test('get_webhook, update_webhook, delete_webhook, test_webhook : refus du non-créateur sans droit, comme les routes', async () => {
        const cases: { tool: string; args: Record<string, unknown>; method: string; path: string; body?: unknown }[] = [
            { tool: 'get_webhook', args: { webhookId }, method: 'GET', path: `webhooks/${webhookId}` },
            { tool: 'update_webhook', args: { webhookId, name: 'Pirate' }, method: 'PUT', path: `webhooks/${webhookId}`, body: { name: 'Pirate' } },
            { tool: 'delete_webhook', args: { webhookId }, method: 'DELETE', path: `webhooks/${webhookId}` },
            { tool: 'test_webhook', args: { webhookId }, method: 'POST', path: `webhooks/${webhookId}/test`, body: { content: 'x' } },
        ];
        for (const c of cases) {
            const viaRoute = await route(MEMBER, c.method, c.path, c.body);
            const viaTool = await callTool(c.tool, MEMBER, c.args);
            expect(viaRoute.status).toBe(403);
            expect(viaTool.ok).toBe(false);
            if (!viaTool.ok) expect(viaTool.status).toBe(403);
        }
        expect((await prisma.webhook.findUniqueOrThrow({ where: { id: webhookId } })).name).toBe('Renommé');
    });

    test('un webhook d’une autre org est inconnu, même pour son créateur', async () => {
        for (const tool of ['get_webhook', 'update_webhook', 'delete_webhook', 'test_webhook']) {
            const r = await callTool(tool, OWNER, { webhookId, name: 'x' }, ORG2);
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.status).toBe(404);
        }
        expect(await prisma.webhook.count({ where: { id: webhookId } })).toBe(1);
    });

    test('update_webhook sans champ à modifier est refusé', async () => {
        const r = await callTool('update_webhook', OWNER, { webhookId });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(400);
    });

    test('update_webhook : salon d’un autre espace refusé', async () => {
        const r = await callTool('update_webhook', OWNER, { webhookId, targetChannelId: THREAD_B });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(400);
        expect((await prisma.webhook.findUniqueOrThrow({ where: { id: webhookId } })).defaultThreadId).toBe(THREAD);
    });

    test('test_webhook poste le message fixe dans le salon cible, sans rien révéler du jeton', async () => {
        // Le webhook doit pouvoir envoyer des messages (permissions réglées plus haut).
        const r = await callTool('test_webhook', OWNER, { webhookId });
        expect(r.ok).toBe(true);
        const row = await prisma.webhook.findUniqueOrThrow({ where: { id: webhookId } });
        expect(JSON.stringify(r)).not.toContain(row.token);
        const msgs = await prisma.message.findMany({ where: { webhookId } });
        expect(msgs.length).toBe(1);
        expect(msgs[0]!.threadId).toBe(THREAD);
        expect(msgs[0]!.content).toBe('Message de test envoyé depuis Synco AI.');
    });

    test('delete_webhook par le créateur', async () => {
        const r = await callTool('delete_webhook', OWNER, { webhookId });
        expect(r.ok).toBe(true);
        expect(await prisma.webhook.count({ where: { id: webhookId } })).toBe(0);
    });

    // ----- PC106 : un webhook ne publie que dans son salon, et son créateur doit toujours y avoir accès -----

    describe('PC106 : salon imposé', () => {
        const PRIVATE = `${RUN}-private`;
        let hookId = '';

        const receive = async (id: string, payload: Record<string, unknown>) => {
            const { receiveWebhook } = await import('@/controllers/webhooks.js');
            const full = await prisma.webhook.findUniqueOrThrow({ where: { id } });
            const captured: { status: number; body: Record<string, unknown> } = { status: 200, body: {} };
            const res = {
                status(code: number) { captured.status = code; return res; },
                json(body: Record<string, unknown>) { captured.body = body; return res; },
            };
            await receiveWebhook({
                params: { webhookId: id, token: full.token }, webhook: full, validatedPayload: payload,
                ip: '', get: (): string | undefined => undefined,
            }, res as never);
            return captured;
        };
        const messageCount = () => prisma.message.count({ where: { webhookId: hookId } });

        beforeAll(async () => {
            await prisma.thread.create({
                data: { id: PRIVATE, categoryId: `${RUN}-cat`, index: 1, name: 'privé', workspaceId: SPACE, ownerId: OWNER, membersId: [OWNER, MEMBER], isPrivate: true },
            });
            const created = await callTool('create_webhook', OWNER, { spaceId: SPACE, name: 'Salon imposé', targetChannelId: THREAD });
            expect(created.ok).toBe(true);
            hookId = (created as { ok: true; data: { webhook: { id: string } } }).data.webhook.id;
            // Le créateur devient MEMBER (sans ORG_WEBHOOKS) : seule la réception et la modification sont en jeu.
            await prisma.webhook.update({ where: { id: hookId }, data: { creatorId: MEMBER } });
        });

        test('création sans salon : refusée par la route comme par l’outil', async () => {
            const viaRoute = await route(OWNER, 'POST', `space/${SPACE}/webhooks`, { name: 'sans salon' });
            const viaTool = await callTool('create_webhook', OWNER, { spaceId: SPACE, name: 'sans salon' });
            expect(viaRoute.status).toBe(400);
            expect(viaTool.ok).toBe(false);
            if (!viaTool.ok) expect(viaTool.status).toBe(400);
            expect(await prisma.webhook.count({ where: { workspaceId: SPACE, id: { notIn: [webhookId, hookId] } } })).toBe(0);
        });

        test('salon privé sans accès du créateur : refus à la création (contrôle) et à la modification', async () => {
            const { checkWebhookChannel, updateWebhookCore } = await import('@/services/webhookService.js');
            await prisma.thread.update({ where: { id: PRIVATE }, data: { membersId: [OWNER] } });
            const check = await checkWebhookChannel(MEMBER, SPACE, PRIVATE);
            expect(check.ok).toBe(false);
            if (!check.ok) expect(check.status).toBe(403);
            const upd = await updateWebhookCore(MEMBER, hookId, { targetChannelId: PRIVATE });
            expect(upd.ok).toBe(false);
            if (!upd.ok) expect(upd.status).toBe(403);
            expect((await prisma.webhook.findUniqueOrThrow({ where: { id: hookId } })).defaultThreadId).toBe(THREAD);
            // Avec l'accès, le changement de salon passe ; sans salon (null), jamais.
            await prisma.thread.update({ where: { id: PRIVATE }, data: { membersId: [OWNER, MEMBER] } });
            expect((await checkWebhookChannel(MEMBER, SPACE, PRIVATE)).ok).toBe(true);
            const nul = await updateWebhookCore(MEMBER, hookId, { targetChannelId: null });
            expect(nul.ok).toBe(false);
        });

        test('cas nominal : message publié dans le salon du webhook', async () => {
            const r = await receive(hookId, { content: 'bonjour' });
            expect(r.status).toBe(200);
            expect(await messageCount()).toBe(1);
        });

        test('cible imposée : _synco.targetThreadId différent refusé, identique accepté', async () => {
            const before = await messageCount();
            const other = await receive(hookId, { content: 'x', _synco: { targetThreadId: PRIVATE } });
            expect(other.status).toBe(403);
            expect(await messageCount()).toBe(before);
            const same = await receive(hookId, { content: 'y', _synco: { targetThreadId: THREAD } });
            expect(same.status).toBe(200);
            expect(await messageCount()).toBe(before + 1);
        });

        test('créateur retiré du salon privé puis réception : refus', async () => {
            await prisma.webhook.update({ where: { id: hookId }, data: { defaultThreadId: PRIVATE } });
            expect((await receive(hookId, { content: 'ok' })).status).toBe(200);
            const before = await messageCount();
            await prisma.thread.update({ where: { id: PRIVATE }, data: { membersId: [OWNER] } });
            expect((await receive(hookId, { content: 'refus' })).status).toBe(403);
            expect(await messageCount()).toBe(before);
            await prisma.thread.update({ where: { id: PRIVATE }, data: { membersId: [OWNER, MEMBER] } });
        });

        test('créateur exclu de l’organisation puis réception : refus', async () => {
            await prisma.webhook.update({ where: { id: hookId }, data: { defaultThreadId: THREAD } });
            expect((await receive(hookId, { content: 'ok' })).status).toBe(200);
            const before = await messageCount();
            await prisma.orgMember.deleteMany({ where: { organizationId: ORG, userId: MEMBER } });
            expect((await receive(hookId, { content: 'refus' })).status).toBe(403);
            expect(await messageCount()).toBe(before);
            await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEMBER, role: 'MEMBER' } });
        });

        test('webhook sans salon, ou salon supprimé : refus', async () => {
            const before = await messageCount();
            await prisma.webhook.update({ where: { id: hookId }, data: { defaultThreadId: null } });
            expect((await receive(hookId, { content: 'a' })).status).toBe(403);
            await prisma.webhook.update({ where: { id: hookId }, data: { defaultThreadId: `${RUN}-supprime` } });
            expect((await receive(hookId, { content: 'b' })).status).toBe(403);
            expect(await messageCount()).toBe(before);
            await prisma.webhook.update({ where: { id: hookId }, data: { defaultThreadId: THREAD } });
        });

        test('test_webhook et send_test_email_report : au plus 5 envois par minute et par utilisateur', async () => {
            const { resetTestLimit } = await import('@/services/outboundTestLimit.js');
            resetTestLimit();
            const results = [];
            for (let i = 0; i < 6; i++) results.push(await callTool('test_webhook', MEMBER, { webhookId: hookId }));
            expect(results.slice(0, 5).every(r => r.ok)).toBe(true);
            const sixth = results[5]!;
            expect(sixth.ok).toBe(false);
            if (!sixth.ok) expect(sixth.status).toBe(429);
            // Même compteur pour les rapports : l'utilisateur est déjà au plafond.
            const report = await callTool('send_test_email_report', OWNER, { reportId: 'inconnu' });
            expect(report.ok).toBe(false);
            resetTestLimit();
        });
    });

    // ----- Rapports -----

    let reportId = '';

    test('create_email_report puis lecture : l’e-mail ne part qu’à l’adresse du compte, aucun destinataire configurable', async () => {
        const created = await callTool('create_email_report', OWNER, reportBody({ organizationId: undefined, recipients: ['pirate@evil.test'], to: 'pirate@evil.test' }));
        expect(created.ok).toBe(true);
        reportId = (await prisma.activityReport.findFirstOrThrow({ where: { userId: OWNER } })).id;
        const got = await callTool('get_email_report', OWNER, { reportId });
        expect(got.ok).toBe(true);
        const text = JSON.stringify(got);
        expect(text).not.toContain('pirate');
        expect(text).toContain('adresse e-mail du compte');
    });

    test('get/preview/update/set_enabled/delete/send_test : le rapport d’un autre est inconnu, comme les routes', async () => {
        const cases: { tool: string; args: Record<string, unknown>; method: string; path: string; body?: unknown }[] = [
            { tool: 'get_email_report', args: { reportId }, method: 'GET', path: `activity-reports/${reportId}` },
            { tool: 'preview_email_report', args: { reportId }, method: 'POST', path: `activity-reports/${reportId}/preview` },
            { tool: 'update_email_report', args: { reportId, name: 'Pirate' }, method: 'PUT', path: `activity-reports/${reportId}`, body: reportBody({ enabled: true, windowMode: 'WATERMARK', windowCapDays: 7, sendIfEmpty: false, minItems: 1 }) },
            { tool: 'set_email_report_enabled', args: { reportId, enabled: false }, method: 'PATCH', path: `activity-reports/${reportId}/enabled`, body: { enabled: false } },
            { tool: 'send_test_email_report', args: { reportId }, method: 'POST', path: `activity-reports/${reportId}/test` },
            { tool: 'delete_email_report', args: { reportId }, method: 'DELETE', path: `activity-reports/${reportId}` },
        ];
        for (const c of cases) {
            const viaRoute = await route(MEMBER, c.method, c.path, c.body);
            const viaTool = await callTool(c.tool, MEMBER, c.args);
            expect(viaRoute.status).toBe(404);
            expect(viaTool.ok).toBe(false);
            if (!viaTool.ok) expect(viaTool.status).toBe(404);
        }
        expect(await prisma.activityReport.count({ where: { id: reportId } })).toBe(1);
    });

    test('un rapport d’une autre org de l’auteur n’est pas lisible depuis cette conversation', async () => {
        for (const tool of ['get_email_report', 'preview_email_report', 'update_email_report', 'set_email_report_enabled', 'delete_email_report', 'send_test_email_report']) {
            const r = await callTool(tool, OWNER, { reportId, name: 'x', enabled: false }, ORG2);
            expect(r.ok).toBe(false);
            if (!r.ok) expect(r.status).toBe(404);
        }
        const list = await callTool('list_email_reports', OWNER, {}, ORG2);
        expect(list.ok && (list.data as unknown[]).length).toBe(0);
        expect(await prisma.activityReport.count({ where: { id: reportId } })).toBe(1);
    });

    test('update_email_report : champs partiels, sections conservées, portée hors org refusée', async () => {
        const upd = await callTool('update_email_report', OWNER, { reportId, name: 'Renommé', organizationId: ORG2, startsAt: '2030-01-01T00:00:00Z' });
        expect(upd.ok).toBe(true);
        const row = await prisma.activityReport.findUniqueOrThrow({ where: { id: reportId }, include: { sections: true } });
        expect(row.name).toBe('Renommé');
        expect(row.organizationId).toBe(ORG);
        expect(row.startsAt).toBeNull();
        expect(row.sections.length).toBe(1);

        const bad = await callTool('update_email_report', OWNER, { reportId, spaceId: SPACE2 });
        expect(bad.ok).toBe(false);
        if (!bad.ok) expect(bad.status).toBe(403);
        expect((await prisma.activityReport.findUniqueOrThrow({ where: { id: reportId } })).spaceId).toBeNull();

        const invalid = await callTool('update_email_report', OWNER, { reportId, rhythm: 'WEEKLY', activeWeekdays: [] });
        expect(invalid.ok).toBe(false);
        if (!invalid.ok) expect(invalid.status).toBe(400);
    });

    test('set_email_report_enabled, preview_email_report, delete_email_report par l’auteur', async () => {
        const off = await callTool('set_email_report_enabled', OWNER, { reportId, enabled: false });
        expect(off.ok).toBe(true);
        expect((await prisma.activityReport.findUniqueOrThrow({ where: { id: reportId } })).enabled).toBe(false);
        const prev = await callTool('preview_email_report', OWNER, { reportId });
        expect(prev.ok).toBe(true);
        const del = await callTool('delete_email_report', OWNER, { reportId });
        expect(del.ok).toBe(true);
        expect(await prisma.activityReport.count({ where: { id: reportId } })).toBe(0);
    });
});

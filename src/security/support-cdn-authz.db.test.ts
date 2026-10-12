import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { Server } from 'http';
import { randomUUID } from 'crypto';

/**
 * Revue de sécurité sur le commit a1e1f78 (SAV intégré, groupe de travail
 * fichiers/CDN) : deux fuites potentielles entre tickets de support (sans
 * organisation) et le reste du gestionnaire de fichiers, une fois
 * `StoredFile.orgId` devenu facultatif.
 *
 * 1. resolveUploadTarget devait refuser tout mélange entre un conteneur de
 *    support (supportTicketId) et un conteneur « classique »
 *    (orgId/workspaceId/messageId/dmMessageId/folderId/taskId) — sans quoi la
 *    branche support (qui ne revérifie ni permission ni appartenance sur ces
 *    champs) les laissait passer tels quels jusqu'à la finalisation.
 * 2. PATCH /api/cdn/meta/:id devait refuser tout déplacement vers un dossier
 *    pour un fichier de support (orgId nul) — `orgId: file.orgId ?? undefined`
 *    aurait fait disparaître le filtre d'organisation du `where`, et
 *    `findFirst` aurait pu retrouver un dossier appartenant à N'IMPORTE
 *    QUELLE organisation.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {} },
    // Même mock complet que support-feature.db.test.ts : bun partage le
    // registre de modules entre fichiers de test d'une même exécution, donc
    // un mock partiel ici écraserait celui de l'autre fichier s'il s'évalue
    // en second (admin.ts, importé par support-feature, a besoin des trois
    // helpers ci-dessous).
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
    default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { prisma } = await import('@/lib/prisma.js');
const { resolveUploadTarget } = await import('@/cdn/uploadTarget.js');

const RUN = `supportcdn-${Date.now()}`;
const CREATOR = `${RUN}-creator`;
const OUTSIDER = `${RUN}-outsider`;
const OTHER_ORG_OWNER = `${RUN}-other-owner`;
const OTHER_ORG = `${RUN}-other-org`;
const TICKET = `11111111-1111-4111-8111-${RUN.slice(-12).padStart(12, '0')}`;

let server: Server;
let baseUrl = '';

function mount(routers: Record<string, Router>) {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    for (const [path, router] of Object.entries(routers)) app.use(path, router);
    return app;
}

const send = (user: string, method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'content-type': 'application/json', 'x-test-user': user },
        body: body === undefined ? undefined : JSON.stringify(body),
    });

let supportFileId = '';
let otherOrgFolderId = '';

beforeAll(async () => {
    const { default: cdnRoutes } = await import('@/cdn/cdnRoutes.js');
    const app = mount({ '/api/cdn': cdnRoutes });
    server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    for (const id of [CREATOR, OUTSIDER, OTHER_ORG_OWNER]) {
        await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
    }
    await prisma.organization.create({ data: { id: OTHER_ORG, ownerId: OTHER_ORG_OWNER, name: 'Autre organisation' } });
    const folder = await prisma.folder.create({ data: { name: 'Dossier', orgId: OTHER_ORG, ownerId: OTHER_ORG_OWNER } });
    otherOrgFolderId = folder.id;

    await prisma.supportTicket.create({ data: { id: TICKET, creatorId: CREATOR, status: 'PENDING' } });
    const msg = await prisma.supportMessage.create({
        data: { ticketId: TICKET, channel: 'PUBLIC', senderId: CREATOR, content: 'c', nonce: 'n' },
    });
    const file = await prisma.storedFile.create({
        data: {
            originalName: 'piece.txt', mimeType: 'text/plain', size: 10n,
            blobId: randomUUID(), hash: 'h', encryptedFileKey: 'k', keyVersion: 1, iv: 'iv',
            ownerId: CREATOR,
            orgId: null,
            supportMessageId: msg.id,
            supportTicketId: TICKET,
        },
    });
    supportFileId = file.id;
});

afterAll(async () => {
    server?.close();
    await prisma.storedFile.deleteMany({ where: { id: supportFileId } });
    await prisma.supportMessage.deleteMany({ where: { ticketId: TICKET } });
    await prisma.supportTicket.deleteMany({ where: { id: TICKET } });
    await prisma.folder.deleteMany({ where: { orgId: OTHER_ORG } });
    await prisma.organization.deleteMany({ where: { id: OTHER_ORG } });
    await prisma.user.deleteMany({ where: { id: { in: [CREATOR, OUTSIDER, OTHER_ORG_OWNER] } } });
});

describe('resolveUploadTarget — un ticket de support ne peut pas être combiné à un autre conteneur', () => {
    test('supportTicketId + orgId est refusé (400)', async () => {
        const result = await resolveUploadTarget(CREATOR, {
            supportTicketId: TICKET,
            supportChannel: 'PUBLIC',
            orgId: OTHER_ORG,
        } as any, 10);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.status).toBe(400);
    });

    test('supportTicketId + folderId est refusé (400)', async () => {
        const result = await resolveUploadTarget(CREATOR, {
            supportTicketId: TICKET,
            supportChannel: 'PUBLIC',
            folderId: otherOrgFolderId,
        } as any, 10);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.status).toBe(400);
    });

    test('supportChannel sans supportTicketId est refusé (400)', async () => {
        const result = await resolveUploadTarget(CREATOR, { supportChannel: 'PUBLIC' } as any, 10);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.status).toBe(400);
    });

    test('un ticket de support seul (sans autre champ) reste accepté pour son créateur', async () => {
        const result = await resolveUploadTarget(CREATOR, {
            supportTicketId: TICKET,
            supportChannel: 'PUBLIC',
        } as any, 10);
        expect(result.ok).toBe(true);
    });
});

describe('PATCH /api/cdn/meta/:id — un fichier de support ne peut pas être rangé dans un dossier', () => {
    test('refuse tout folderId pour un fichier sans orgId (jamais un dossier d\'une autre organisation)', async () => {
        const res = await send(CREATOR, 'PATCH', `/api/cdn/meta/${supportFileId}`, {
            update: { folderId: otherOrgFolderId },
        });
        expect(res.status).toBe(403);

        // Le fichier n'a pas bougé : toujours sans dossier.
        const after = await prisma.storedFile.findUnique({ where: { id: supportFileId }, select: { folderId: true } });
        expect(after?.folderId).toBeNull();
    });

    test('un renommage simple (sans folderId) reste permis à son propriétaire', async () => {
        const res = await send(CREATOR, 'PATCH', `/api/cdn/meta/${supportFileId}`, {
            update: { originalName: 'nouveau-nom.txt' },
        });
        expect(res.status).toBe(200);
    });
});

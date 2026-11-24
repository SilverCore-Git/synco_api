import { afterAll, beforeAll, describe, expect, mock, test, spyOn } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Suppression d'un dossier : EN CASCADE, tous les fichiers de tous les sous-dossiers, quelle que soit la
 * profondeur (chaque fichier passe par fileManager.deleteFile, blob compris). Via la route ET via l'outil
 * delete_folder. Régression de l'extraction 4823ec6 : `childrenOf` ne rendait aucun id, les fichiers des
 * sous-dossiers survivaient et réapparaissaient à la racine (folderId SetNull).
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({ default: (_req: unknown, _res: unknown, next: () => void) => next() }));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('suppression en cascade d’un dossier', () => {
    const RUN = `l15gd-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OWN = `${RUN}-own`;
    const SPACE = `${RUN}-space`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let server: Server;
    let baseUrl = '';
    let deletedBlobs: string[] = [];
    const blob = (id: string) => `${id}-blob`;

    const tree = (tag: string) => ({
        A: `${RUN}-${tag}-a`, B: `${RUN}-${tag}-b`, C: `${RUN}-${tag}-c`,
        fA: `${RUN}-${tag}-fa`, fB: `${RUN}-${tag}-fb`, fC: `${RUN}-${tag}-fc`, fRoot: `${RUN}-${tag}-froot`,
    });
    const make = async (t: ReturnType<typeof tree>) => {
        for (const [id, parentId] of [[t.A, null], [t.B, t.A], [t.C, t.B]] as const) {
            await prisma.folder.create({ data: { id, name: id, orgId: ORG, workspaceId: SPACE, ownerId: OWN, parentId } });
        }
        for (const [id, folderId] of [[t.fA, t.A], [t.fB, t.B], [t.fC, t.C], [t.fRoot, null]] as const) {
            await prisma.storedFile.create({ data: {
                id, originalName: `${id}.txt`, mimeType: 'text/plain', size: 10n, blobId: blob(id), hash: 'h', encryptedFileKey: 'k',
                keyVersion: 1, iv: 'iv', ownerId: OWN, orgId: ORG, workspaceId: SPACE, folderId,
            } });
        }
    };
    const expectCascade = async (t: ReturnType<typeof tree>) => {
        const nested = [t.fA, t.fB, t.fC];
        expect(await prisma.storedFile.count({ where: { id: { in: nested } } })).toBe(0);
        // Aucun n'a été rapatrié à la racine de l'espace.
        expect(await prisma.storedFile.count({ where: { workspaceId: SPACE, folderId: null, id: { in: nested } } })).toBe(0);
        expect(await prisma.folder.count({ where: { id: { in: [t.A, t.B, t.C] } } })).toBe(0);
        for (const id of nested) expect(deletedBlobs).toContain(blob(id));
        // Le fichier de la racine, hors du dossier, est intact.
        expect(await prisma.storedFile.count({ where: { id: t.fRoot } })).toBe(1);
        expect(deletedBlobs).not.toContain(blob(t.fRoot));
    };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const { fileManager } = await import('@/cdn/FileManager.js');
        spyOn(fileManager, 'deleteBlob').mockImplementation(async (id: string) => { deletedBlobs.push(id); });
        await prisma.user.create({ data: { id: OWN, email: `${OWN}@test.local`, name: OWN } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG, features: ['files'] } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Espace', ownerId: OWN, membersId: [OWN] } });
        const { default: spacesRouter } = await import('@/routes/spaces.js');
        const app = express();
        app.use(express.json());
        app.use((req: Request, _res: Response, next: NextFunction) => { (req as unknown as { user: { sub: string } }).user = { sub: OWN }; next(); });
        app.use('/api/spaces', spacesRouter);
        server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const address = server.address();
        baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    });

    afterAll(async () => {
        server?.close();
        await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
        await prisma.folder.deleteMany({ where: { orgId: ORG } });
        await prisma.workSpace.deleteMany({ where: { id: SPACE } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: OWN } });
    });

    test('via la route DELETE /spaces/:id/folders/:folderId', async () => {
        deletedBlobs = [];
        const t = tree('route');
        await make(t);
        const res = await fetch(`${baseUrl}/api/spaces/${SPACE}/folders/${t.A}`, { method: 'DELETE' });
        expect(res.status).toBe(204);
        await expectCascade(t);
    });

    test('via l’outil delete_folder', async () => {
        deletedBlobs = [];
        const t = tree('tool');
        await make(t);
        const { getToolSpec } = await import('../toolRegistry.js');
        const spec = getToolSpec('delete_folder')!;
        const r = await spec.execute!({ orgId: ORG, userId: OWN, args: spec.parameters.parse({ spaceId: SPACE, folderId: t.A }) });
        expect(r.ok).toBe(true);
        await expectCascade(t);
    });
});

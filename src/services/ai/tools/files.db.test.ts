import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Outils IA du domaine `files` (L15g), contre une vraie base. Ignoré sans DATABASE_URL.
 * Chaque outil mutant : sans la permission, il échoue comme la route (même service, même statut) et rien ne
 * change ; une cible d'une autre org est refusée avant tout appel au service ; aucun secret de fichier
 * (clé, vecteur, empreinte, blob) ne sort. Données sous un préfixe unique, supprimées à la fin.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils fichiers et dossiers', () => {
    const RUN = `l15g-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OTHER_ORG = `${RUN}-other`;
    const NOFILES_ORG = `${RUN}-nofiles`;
    const OWN = `${RUN}-own`;
    const MEM = `${RUN}-mem`;
    const OUT = `${RUN}-out`;
    const SPACE = `${RUN}-space`;
    const SPACE_NOFILES = `${RUN}-space-nf`;
    const FOLDER_A = `${RUN}-fa`;
    const FOLDER_B = `${RUN}-fb`;
    const FOLDER_RESTRICTED = `${RUN}-fr`;
    const FOLDER_CHILD = `${RUN}-fc`;
    const FILE_1 = `${RUN}-f1`;
    const FILE_2 = `${RUN}-f2`;
    const FILE_3 = `${RUN}-f3`;
    const FILE_DM = `${RUN}-fdm`;
    const DM = `${RUN}-dm`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let tool: (name: string) => NonNullable<ReturnType<typeof import('../toolRegistry.js').getToolSpec>>;

    const call = async (name: string, userId: string, args: unknown, orgId = ORG) => {
        const spec = tool(name);
        return spec.execute!({ orgId, userId, args: spec.parameters.parse(args) });
    };
    const denied = (r: Awaited<ReturnType<typeof call>>, status: number) => {
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(status);
    };
    const file = (id: string, extra: Record<string, unknown> = {}) => ({
        id, originalName: `${id}.txt`, mimeType: 'text/plain', size: 10n, blobId: `${id}-blob`, hash: 'h', encryptedFileKey: 'SECRETKEY',
        keyVersion: 1, iv: 'SECRETIV', ownerId: OWN, orgId: ORG, workspaceId: SPACE, ...extra,
    });

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const reg = await import('../toolRegistry.js');
        tool = (n) => { const t = reg.getToolSpec(n); if (!t) throw new Error(n); return t; };
        for (const id of [OWN, MEM, OUT]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG, features: ['files'] } });
        await prisma.organization.create({ data: { id: OTHER_ORG, ownerId: OUT, name: OTHER_ORG, features: ['files'] } });
        await prisma.organization.create({ data: { id: NOFILES_ORG, ownerId: OWN, name: NOFILES_ORG, features: [] } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEM, role: 'MEMBER' } });
        await prisma.orgMember.create({ data: { organizationId: OTHER_ORG, userId: OUT, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: NOFILES_ORG, userId: OWN, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Espace', ownerId: OWN, membersId: [OWN, MEM] } });
        await prisma.workSpace.create({ data: { id: SPACE_NOFILES, orgId: NOFILES_ORG, name: 'Sans fichiers', ownerId: OWN, membersId: [OWN] } });
        for (const [id, name, parentId] of [[FOLDER_A, 'A', null], [FOLDER_B, 'B', null], [FOLDER_RESTRICTED, 'Restreint', null], [FOLDER_CHILD, 'Enfant', FOLDER_A]] as const) {
            await prisma.folder.create({ data: { id, name, orgId: ORG, workspaceId: SPACE, ownerId: OWN, parentId } });
        }
        await prisma.folderPermission.create({ data: { folderId: FOLDER_RESTRICTED, userId: MEM, permission: 'VIEW', value: 'ALLOW' } });
        await prisma.storedFile.create({ data: file(FILE_1, { folderId: FOLDER_A }) });
        await prisma.storedFile.create({ data: file(FILE_2, { size: 5000n }) });
        await prisma.storedFile.create({ data: file(FILE_3, { folderId: FOLDER_RESTRICTED, ownerId: MEM }) });
        await prisma.dMMessage.create({ data: { id: DM, senderId: OWN, recipientId: MEM, content: 'x', nonce: 'n' } });
        await prisma.storedFile.create({ data: file(FILE_DM, { workspaceId: null, size: 99n, originalName: 'secret-dm.txt', dmMessageId: DM }) });
    });

    afterAll(async () => {
        await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
        await prisma.dMMessage.deleteMany({ where: { id: DM } });
        await prisma.folder.deleteMany({ where: { orgId: ORG } });
        await prisma.workSpace.deleteMany({ where: { id: { in: [SPACE, SPACE_NOFILES] } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, OTHER_ORG, NOFILES_ORG] } } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG, NOFILES_ORG] } } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, MEM, OUT] } } });
        await prisma.$disconnect();
    });

    test('lectures : métadonnées seulement, aucun secret de fichier', async () => {
        const files = await call('list_files', OWN, { spaceId: SPACE });
        expect(files.ok).toBe(true);
        const text = JSON.stringify(files);
        for (const secret of ['SECRETKEY', 'SECRETIV', '-blob', 'encryptedFileKey', '"iv"', '"hash"']) expect(text).not.toContain(secret);
        expect(files.ok && (files.data as { files: Array<{ id: string }> }).files.map(f => f.id).sort()).toEqual([FILE_1, FILE_2, FILE_3].sort());
        const inFolder = await call('list_files', OWN, { spaceId: SPACE, folderId: FOLDER_A });
        expect(inFolder.ok && (inFolder.data as { files: Array<{ id: string }> }).files.map(f => f.id)).toEqual([FILE_1]);
        const paged = await call('list_files', OWN, { spaceId: SPACE, limit: 1 });
        expect(paged.ok && paged.data).toMatchObject({ truncated: true, total: 3 });
        const next = await call('list_files', OWN, { spaceId: SPACE, limit: 1, cursor: (paged.ok && (paged.data as { nextCursor: string }).nextCursor) || '' });
        expect(next.ok && (next.data as { files: unknown[] }).files).toHaveLength(1);

        const root = await call('list_folders', OWN, { spaceId: SPACE });
        expect(root.ok && (root.data as { folders: Array<{ id: string }> }).folders.map(f => f.id).sort()).toEqual([FOLDER_A, FOLDER_B, FOLDER_RESTRICTED].sort());
        const sub = await call('list_folders', OWN, { spaceId: SPACE, parentId: FOLDER_A });
        expect(sub.ok && (sub.data as { folders: Array<{ id: string }> }).folders.map(f => f.id)).toEqual([FOLDER_CHILD]);

        const refs = await call('list_file_references', OWN, { spaceId: SPACE, fileId: FILE_1 });
        expect(refs.ok && refs.data).toMatchObject({ messages: [], directMessageCount: 0, truncated: false });
        denied(await call('list_file_references', OWN, { spaceId: SPACE, fileId: FILE_DM }), 404);
    });

    test('list_org_files : permission de stockage, tri, pas de nom pour un message privé', async () => {
        denied(await call('list_org_files', MEM, {}), 403);
        const bySize = await call('list_org_files', OWN, { sort: 'size', limit: 2 });
        expect(bySize.ok).toBe(true);
        const data = bySize.ok ? (bySize.data as { files: Array<{ id: string; name: string | null; kind: string }>; truncated: boolean; nextCursor?: string }) : null;
        expect(data?.files.map(f => f.id)).toEqual([FILE_2, FILE_DM]);
        expect(data?.files[1]).toMatchObject({ name: null, kind: 'direct_message' });
        expect(JSON.stringify(bySize)).not.toContain('secret-dm');
        expect(data?.truncated).toBe(true);
        const next = await call('list_org_files', OWN, { sort: 'size', limit: 2, cursor: data?.nextCursor });
        expect(next.ok && (next.data as { files: unknown[] }).files).toHaveLength(2);
    });

    test('sans permission, chaque outil mutant échoue comme la route et ne change rien', async () => {
        denied(await call('rename_folder', MEM, { spaceId: SPACE, folderId: FOLDER_A, name: 'Piraté' }), 403);
        denied(await call('move_files', MEM, { spaceId: SPACE, fileIds: [FILE_1], toFolderId: FOLDER_B }), 403);
        denied(await call('move_folders', MEM, { spaceId: SPACE, folderIds: [FOLDER_A], toFolderId: FOLDER_B }), 403);
        denied(await call('delete_file', MEM, { spaceId: SPACE, fileId: FILE_1 }), 403);
        denied(await call('delete_folder', MEM, { spaceId: SPACE, folderId: FOLDER_A }), 403);
        expect((await prisma.folder.findUniqueOrThrow({ where: { id: FOLDER_A } })).name).toBe('A');
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: FILE_1 } })).folderId).toBe(FOLDER_A);
        expect((await prisma.folder.findUniqueOrThrow({ where: { id: FOLDER_A } })).parentId).toBeNull();
        expect(await prisma.storedFile.count({ where: { id: FILE_1 } })).toBe(1);
        expect(await prisma.folder.count({ where: { id: FOLDER_A } })).toBe(1);
    });

    test('un identifiant d\'une autre organisation est refusé avant tout appel au service (QI8)', async () => {
        for (const [name, args] of [
            ['list_files', { spaceId: SPACE }], ['list_folders', { spaceId: SPACE }], ['list_file_references', { spaceId: SPACE, fileId: FILE_1 }],
            ['rename_folder', { spaceId: SPACE, folderId: FOLDER_A, name: 'x' }],
            ['move_files', { spaceId: SPACE, fileIds: [FILE_1], toFolderId: null }],
            ['move_folders', { spaceId: SPACE, folderIds: [FOLDER_A], toFolderId: null }],
            ['delete_file', { spaceId: SPACE, fileId: FILE_1 }], ['delete_folder', { spaceId: SPACE, folderId: FOLDER_A }],
        ] as Array<[string, unknown]>) {
            const r = await call(name, OUT, args, OTHER_ORG);
            expect({ name, ok: r.ok, status: r.ok ? 0 : r.status }).toEqual({ name, ok: false, status: 404 });
        }
        expect(await prisma.storedFile.count({ where: { id: FILE_1 } })).toBe(1);
    });

    test('module Fichiers désactivé : refus comme le middleware de la route', async () => {
        denied(await call('list_files', OWN, { spaceId: SPACE_NOFILES }, NOFILES_ORG), 403);
        denied(await call('list_org_files', OWN, {}, NOFILES_ORG), 403);
        denied(await call('delete_folder', OWN, { spaceId: SPACE_NOFILES, folderId: FOLDER_A }, NOFILES_ORG), 403);
    });

    test('propriétaire : un fichier ou dossier d\'un autre espace ou inconnu rend 404', async () => {
        denied(await call('move_files', OWN, { spaceId: SPACE, fileIds: [FILE_DM], toFolderId: null }), 404);
        denied(await call('move_files', OWN, { spaceId: SPACE, fileIds: [FILE_1], toFolderId: 'inconnu' }), 400);
        denied(await call('move_folders', OWN, { spaceId: SPACE, folderIds: ['inconnu'], toFolderId: null }), 404);
        denied(await call('delete_file', OWN, { spaceId: SPACE, fileId: FILE_DM }), 404);
        denied(await call('delete_folder', OWN, { spaceId: SPACE, folderId: 'inconnu' }), 404);
        expect(await prisma.storedFile.count({ where: { id: FILE_DM } })).toBe(1);
    });

    test('déplacement hors portée : refusé quand il changerait les accès, jamais de boucle', async () => {
        // FILE_1 (sans droits propres) vers un dossier à droits propres : accès modifiés, refusé.
        denied(await call('move_files', OWN, { spaceId: SPACE, fileIds: [FILE_1], toFolderId: FOLDER_RESTRICTED }), 409);
        denied(await call('move_files', OWN, { spaceId: SPACE, fileIds: [FILE_3], toFolderId: null }), 409);
        denied(await call('move_folders', OWN, { spaceId: SPACE, folderIds: [FOLDER_B], toFolderId: FOLDER_RESTRICTED }), 409);
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: FILE_1 } })).folderId).toBe(FOLDER_A);
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: FILE_3 } })).folderId).toBe(FOLDER_RESTRICTED);
        // Dossier déplacé dans son propre descendant.
        denied(await call('move_folders', OWN, { spaceId: SPACE, folderIds: [FOLDER_A], toFolderId: FOLDER_CHILD }), 400);
        denied(await call('move_folders', OWN, { spaceId: SPACE, folderIds: [FOLDER_A], toFolderId: FOLDER_A }), 400);
        expect((await prisma.folder.findUniqueOrThrow({ where: { id: FOLDER_A } })).parentId).toBeNull();
    });

    test('propriétaire : renommage, déplacements puis suppressions réussissent', async () => {
        expect((await call('rename_folder', OWN, { spaceId: SPACE, folderId: FOLDER_A, name: 'Renommé' })).ok).toBe(true);
        expect((await prisma.folder.findUniqueOrThrow({ where: { id: FOLDER_A } })).name).toBe('Renommé');
        expect(() => tool('rename_folder').parameters.parse({ spaceId: SPACE, folderId: FOLDER_A, name: 'a/b' })).toThrow();
        const moved = await call('move_files', OWN, { spaceId: SPACE, fileIds: [FILE_1, FILE_2], toFolderId: FOLDER_B });
        expect(moved.ok && moved.data).toMatchObject({ moved: 2 });
        expect(await prisma.storedFile.count({ where: { id: { in: [FILE_1, FILE_2] }, folderId: FOLDER_B } })).toBe(2);
        expect((await call('move_folders', OWN, { spaceId: SPACE, folderIds: [FOLDER_CHILD], toFolderId: FOLDER_B })).ok).toBe(true);
        expect((await prisma.folder.findUniqueOrThrow({ where: { id: FOLDER_CHILD } })).parentId).toBe(FOLDER_B);
        expect((await call('move_files', OWN, { spaceId: SPACE, fileIds: [FILE_1], toFolderId: null })).ok).toBe(true);
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: FILE_1 } })).folderId).toBeNull();

        expect((await call('delete_file', OWN, { spaceId: SPACE, fileId: FILE_1 })).ok).toBe(true);
        expect(await prisma.storedFile.count({ where: { id: FILE_1 } })).toBe(0);
        expect((await call('delete_folder', OWN, { spaceId: SPACE, folderId: FOLDER_B })).ok).toBe(true);
        expect(await prisma.folder.count({ where: { id: { in: [FOLDER_B, FOLDER_CHILD] } } })).toBe(0);
        // Les fichiers du dossier supprimé le sont aussi.
        expect(await prisma.storedFile.count({ where: { id: FILE_2 } })).toBe(0);
    });

    test('un membre supprime ses propres fichiers sans FILE_DELETE, comme la route', async () => {
        expect((await call('delete_file', MEM, { spaceId: SPACE, fileId: FILE_3 })).ok).toBe(true);
        expect(await prisma.storedFile.count({ where: { id: FILE_3 } })).toBe(0);
    });
});

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Outils IA des domaines `spaces` et `threads` (L15c), contre une vraie base. Ignoré sans DATABASE_URL.
 * Pour chaque outil mutant : un membre SANS la permission échoue comme la route (même service, même statut)
 * et rien n'est modifié ; le propriétaire réussit. Données sous un préfixe unique, supprimées à la fin.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('outils espaces, catégories, salons', () => {
    const RUN = `l15c-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OTHER_ORG = `${RUN}-other`;
    const OWN = `${RUN}-own`;
    const MEM = `${RUN}-mem`;
    const GST = `${RUN}-gst`;
    const OUT = `${RUN}-out`;
    const SPACE = `${RUN}-space`;
    const CAT = `${RUN}-cat`;
    const VOICE = `${RUN}-voice`;
    const PRIV = `${RUN}-priv`;
    const INVITE = `${RUN}-invite`;
    const PRIV2 = `${RUN}-priv2`;
    const FOLDER = `${RUN}-folder`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let tool: (name: string) => NonNullable<ReturnType<typeof import('../toolRegistry.js').getToolSpec>>;

    const call = async (name: string, userId: string, args: unknown, orgId = ORG) => {
        const spec = tool(name);
        const parsed = spec.parameters.parse(args);
        return spec.execute!({ orgId, userId, args: parsed });
    };
    const denied = (r: Awaited<ReturnType<typeof call>>, status: number) => {
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(status);
    };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const reg = await import('../toolRegistry.js');
        tool = (n) => { const t = reg.getToolSpec(n); if (!t) throw new Error(n); return t; };
        for (const id of [OWN, MEM, GST, OUT]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG } });
        await prisma.organization.create({ data: { id: OTHER_ORG, ownerId: OUT, name: OTHER_ORG } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEM, role: 'MEMBER' } });
        // Le repli sur le champ legacy `role` ne trouve les droits d'un invité que par la ligne de rôle de l'org.
        await prisma.role.create({ data: { orgId: ORG, name: 'GUEST', isSystem: true } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: GST, role: 'GUEST' } });
        await prisma.orgMember.create({ data: { organizationId: OTHER_ORG, userId: OUT, role: 'OWNER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Espace', ownerId: OWN, membersId: [OWN, MEM, GST] } });
        await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM, GST] } });
        await prisma.thread.create({ data: { id: VOICE, categoryId: CAT, index: 0, name: 'Vocal', type: 'vocal', workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM, GST] } });
        await prisma.thread.create({ data: { id: PRIV, categoryId: CAT, index: 1, name: 'Privé', isPrivate: true, workspaceId: SPACE, ownerId: OWN, membersId: [OWN, MEM, GST] } });
        // Salon privé dont le propriétaire de l'org n'est PAS membre.
        await prisma.thread.create({ data: { id: PRIV2, categoryId: CAT, index: 2, name: 'Secret', isPrivate: true, workspaceId: SPACE, ownerId: MEM, membersId: [MEM] } });
        await prisma.threadKey.create({ data: { threadId: PRIV2, userId: MEM, encryptedKey: 'k', creatorId: MEM } });
        await prisma.threadInvite.create({ data: { id: INVITE, code: `${RUN}-secretcode`, threadId: VOICE, creatorId: OWN, expiresAt: new Date(Date.now() + 3600_000) } });
        await prisma.folder.create({ data: { id: FOLDER, name: 'Dossier', orgId: ORG, workspaceId: SPACE, ownerId: OWN } });
    });

    afterAll(async () => {
        await prisma.folder.deleteMany({ where: { orgId: ORG } });
        await prisma.threadInvite.deleteMany({ where: { threadId: { in: [VOICE, PRIV] } } });
        await prisma.threadKey.deleteMany({ where: { threadId: { in: [PRIV, PRIV2] } } });
        await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
        await prisma.workSpace.deleteMany({ where: { orgId: ORG } });
        await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, OTHER_ORG] } } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, MEM, GST, OUT] } } });
        await prisma.$disconnect();
    });

    test('sans permission, chaque outil mutant échoue comme la route et ne change rien', async () => {
        denied(await call('remove_space_members', MEM, { spaceId: SPACE, userIds: [GST] }), 403);
        denied(await call('delete_space', MEM, { spaceId: SPACE }), 403);
        denied(await call('update_category', MEM, { categoryId: CAT, name: 'Piraté' }), 403);
        denied(await call('delete_category', MEM, { categoryId: CAT }), 403);
        denied(await call('update_thread', MEM, { threadId: VOICE, name: 'Piraté' }), 403);
        denied(await call('remove_thread_members', MEM, { threadId: PRIV, userIds: [GST] }), 403);
        denied(await call('delete_thread', MEM, { threadId: VOICE }), 403);
        denied(await call('revoke_thread_invite', GST, { inviteId: INVITE }), 403);
        denied(await call('create_thread_invite', GST, { threadId: VOICE }), 403);
        denied(await call('set_item_access', MEM, { kind: 'folder', itemId: FOLDER, entries: [{ userId: GST, level: 'write' }] }), 403);
        denied(await call('update_space', MEM, { spaceId: SPACE, name: 'Piraté' }), 403);
        // Le propriétaire d'un espace ne peut pas le quitter (comme POST /leave).
        denied(await call('leave_space', OWN, { spaceId: SPACE }), 403);

        const space = await prisma.workSpace.findUniqueOrThrow({ where: { id: SPACE } });
        expect(space.name).toBe('Espace');
        expect(space.membersId.sort()).toEqual([OWN, MEM, GST].sort());
        expect((await prisma.category.findUniqueOrThrow({ where: { id: CAT } })).name).toBe('Cat');
        expect(await prisma.thread.count({ where: { id: { in: [VOICE, PRIV] } } })).toBe(2);
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: PRIV } })).membersId).toContain(GST);
        expect(await prisma.threadInvite.count({ where: { threadId: VOICE } })).toBe(1);
        expect(await prisma.folderPermission.count({ where: { folderId: FOLDER } })).toBe(0);
    });

    test('un identifiant d\'une autre organisation est refusé avant tout appel au service (QI8)', async () => {
        for (const [name, args] of [
            ['get_space', { spaceId: SPACE }], ['delete_space', { spaceId: SPACE }], ['leave_space', { spaceId: SPACE }],
            ['update_space', { spaceId: SPACE, name: 'x' }], ['list_categories', { spaceId: SPACE }],
            ['update_category', { categoryId: CAT, name: 'x' }], ['delete_category', { categoryId: CAT }],
            ['get_thread', { threadId: VOICE }], ['update_thread', { threadId: VOICE, name: 'x' }], ['delete_thread', { threadId: VOICE }],
            ['remove_thread_members', { threadId: PRIV, userIds: [MEM] }], ['create_thread_invite', { threadId: VOICE }],
            ['list_thread_invites', { threadId: VOICE }], ['revoke_thread_invite', { inviteId: INVITE }],
            ['remove_space_members', { spaceId: SPACE, userIds: [MEM] }],
            ['get_stats', { scope: 'space', spaceId: SPACE, kind: 'tasks' }],
        ] as Array<[string, unknown]>) {
            const r = await call(name, OUT, args, OTHER_ORG);
            expect({ name, ok: r.ok, status: r.ok ? 0 : r.status }).toEqual({ name, ok: false, status: 404 });
        }
        expect(await prisma.workSpace.count({ where: { id: SPACE } })).toBe(1);
    });

    test('POST /threads/:id/members (thread.add_members) : membre détenteur de sa clé seulement, jamais d\'auto-ajout', async () => {
        const { addThreadMembers } = await import('../../threadsService.js');
        const status = (r: Awaited<ReturnType<typeof addThreadMembers>>) => (r.ok ? 0 : r.status);
        // Le propriétaire de l'org n'est pas membre de PRIV2 : il ne peut ni s'y ajouter ni y ajouter quelqu'un.
        expect(status(await addThreadMembers(OWN, PRIV2, { userIds: [OWN] }))).toBe(403);
        expect(status(await addThreadMembers(OWN, PRIV2, { userIds: [GST] }))).toBe(403);
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: PRIV2 } })).membersId).toEqual([MEM]);
        // Membre sans droit de gestion.
        expect(status(await addThreadMembers(GST, PRIV, { userIds: [OWN] }))).toBe(403);
        // Membre propriétaire du salon mais sans clé : refusé.
        expect(status(await addThreadMembers(OWN, PRIV, { userIds: [GST] }))).toBe(403);
        await prisma.threadKey.create({ data: { threadId: PRIV, userId: OWN, encryptedKey: 'k', creatorId: OWN } });
        expect(status(await addThreadMembers(OWN, PRIV, { userIds: [OWN] }))).toBe(400);
        expect(status(await addThreadMembers(OWN, VOICE, { userIds: [GST] }))).toBe(400);
        expect(status(await addThreadMembers(OWN, PRIV, { userIds: [OUT] }))).toBe(400);
        expect(status(await addThreadMembers(OWN, PRIV, { userIds: [GST], keys: [{ userId: OUT, encryptedKey: 'k' }] }))).toBe(400);
        // Un compte suspendu ne peut pas être ajouté.
        await prisma.thread.update({ where: { id: PRIV }, data: { membersId: [OWN, MEM] } });
        await prisma.user.update({ where: { id: GST }, data: { bannedAt: new Date() } });
        expect(status(await addThreadMembers(OWN, PRIV, { userIds: [GST] }))).toBe(400);
        await prisma.user.update({ where: { id: GST }, data: { bannedAt: null } });
        // Enveloppe FC4 obligatoire quand la clé de l'appelant en porte une.
        await prisma.threadKey.update({ where: { threadId_userId: { threadId: PRIV, userId: OWN } }, data: { commitment: 'c', signature: 's' } });
        expect(status(await addThreadMembers(OWN, PRIV, { userIds: [GST], keys: [{ userId: GST, encryptedKey: 'k' }] }))).toBe(400);
        const ok = await addThreadMembers(OWN, PRIV, { userIds: [GST], keys: [{ userId: GST, encryptedKey: 'k', commitment: 'c', signature: 's' }] });
        expect(ok.ok).toBe(true);
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: PRIV } })).membersId).toContain(GST);
        expect(await prisma.threadKey.count({ where: { threadId: PRIV, userId: GST } })).toBe(1);
        await prisma.threadKey.deleteMany({ where: { threadId: PRIV } });
    });

    test('lectures : espace et salon sans listes de membres, codes d\'invitation masqués', async () => {
        const space = await call('get_space', MEM, { spaceId: SPACE });
        expect(space.ok && space.data).toMatchObject({ id: SPACE, memberCount: 3 });
        expect(JSON.stringify(space)).not.toContain('membersId');
        const thread = await call('get_thread', MEM, { threadId: VOICE });
        expect(thread.ok && thread.data).toMatchObject({ id: VOICE, memberCount: 3, isPrivate: false });
        const cats = await call('list_categories', MEM, { spaceId: SPACE });
        expect(cats.ok && cats.data).toEqual([{ id: CAT, index: 0, name: 'Cat' }]);
        const invites = await call('list_thread_invites', MEM, { threadId: VOICE });
        expect(invites.ok).toBe(true);
        expect(JSON.stringify(invites)).not.toContain('secretcode');
        const mine = await call('list_thread_invites', OWN, {});
        expect(mine.ok && (mine.data as { invites: unknown[] }).invites).toHaveLength(1);
        const access = await call('get_item_access', OWN, { kind: 'folder', itemId: FOLDER });
        expect(access.ok && access.data).toMatchObject({ canManage: true, memberCount: 2 });
    });

    test('propriétaire : modifications, invitation, retrait puis suppressions réussissent', async () => {
        expect((await call('update_category', OWN, { categoryId: CAT, name: 'Renommée' })).ok).toBe(true);
        expect((await call('update_thread', OWN, { threadId: VOICE, name: 'Vocal 2' })).ok).toBe(true);
        denied(await call('update_thread', OWN, { threadId: VOICE }), 400);
        const created = await call('create_thread_invite', OWN, { threadId: VOICE, expiresInHours: 2, maxUses: 3 });
        expect(created.ok && (created.data as { code: string }).code).toHaveLength(16);
        expect((await call('set_item_access', OWN, { kind: 'folder', itemId: FOLDER, entries: [{ userId: MEM, level: 'read' }] })).ok).toBe(true);
        expect(await prisma.folderPermission.count({ where: { folderId: FOLDER, userId: MEM } })).toBeGreaterThan(0);
        // Salon public : pas d'accès individuel à retirer ; le propriétaire du salon ne se retire pas.
        denied(await call('remove_thread_members', OWN, { threadId: VOICE, userIds: [MEM] }), 400);
        denied(await call('remove_thread_members', OWN, { threadId: PRIV, userIds: [OWN] }), 400);
        expect((await call('remove_thread_members', OWN, { threadId: PRIV, userIds: [GST] })).ok).toBe(true);
        expect((await prisma.thread.findUniqueOrThrow({ where: { id: PRIV } })).membersId).not.toContain(GST);
        expect((await call('revoke_thread_invite', OWN, { inviteId: INVITE })).ok).toBe(true);
        expect((await call('leave_space', MEM, { spaceId: SPACE })).ok).toBe(true);
        expect((await prisma.workSpace.findUniqueOrThrow({ where: { id: SPACE } })).membersId).not.toContain(MEM);
        expect((await call('remove_space_members', OWN, { spaceId: SPACE, userIds: [GST] })).ok).toBe(true);
        denied(await call('remove_space_members', OWN, { spaceId: SPACE, userIds: [OWN] }), 400);
        expect((await call('delete_thread', OWN, { threadId: PRIV })).ok).toBe(true);
        const del = await call('delete_category', OWN, { categoryId: CAT });
        expect(del.ok && del.data).toEqual({ deleted: true, threadsDeleted: 2 });
        expect(await prisma.thread.count({ where: { workspaceId: SPACE } })).toBe(0);
        expect((await call('delete_space', OWN, { spaceId: SPACE })).ok).toBe(true);
        expect(await prisma.workSpace.count({ where: { id: SPACE } })).toBe(0);
    });
});

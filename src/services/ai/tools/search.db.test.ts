import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Recherche transversale (L15-search), contre une vraie base. Ignoré sans DATABASE_URL.
 * Tout élément porte le mot `zebra`. Un membre sans accès à un espace, à un salon privé, à un fichier
 * (« Aucun accès », pièce jointe de salon privé ou de MP), à un évènement ou à un rapport n'en voit aucun,
 * pour chaque domaine, par search_everything, resolve_mentions et get_context_item ; les témoins (propriétaire,
 * membre de l'espace) voient les mêmes éléments, ce qui prouve que le test n'est pas vide.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('recherche transversale : droits par domaine', () => {
    const RUN = `l15s-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OFF_ORG = `${RUN}-off`;
    const OTHER_ORG = `${RUN}-other`;
    const OWN = `${RUN}-own`;
    const ALICE = `${RUN}-alice`; // membre des deux espaces
    const BOB = `${RUN}-bob`; // membre de l'org, de l'espace public seulement
    const OUT = `${RUN}-out`; // autre org
    const PUB = `${RUN}-pub`;
    const SECRET = `${RUN}-secret`;
    const HEL = `${RUN}-hel`; // « Hélène », membre de l'org
    const CAT_PUB = `${RUN}-catp`;
    const CAT_SEC = `${RUN}-cats`;
    const id = (s: string) => `${RUN}-${s}`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let tool: (name: string) => NonNullable<ReturnType<typeof import('../toolRegistry.js').getToolSpec>>;

    const call = async (name: string, userId: string, args: unknown, orgId = ORG) => {
        const spec = tool(name);
        return spec.execute!({ orgId, userId, args: spec.parameters.parse(args) });
    };
    const refsOf = async (userId: string, args: Record<string, unknown> = {}, orgId = ORG): Promise<string[]> => {
        const r = await call('search_everything', userId, { query: 'zebra', limit: 30, ...args }, orgId);
        if (!r.ok) throw new Error(`${r.status} ${r.error}`);
        return (r.data as { hits: Array<{ ref: string }> }).hits.map(h => h.ref).sort();
    };
    const fileRow = (fid: string, extra: Record<string, unknown> = {}) => ({
        id: fid, originalName: `zebra-${fid}.txt`, mimeType: 'text/plain', size: 10n, blobId: `${fid}-blob`, hash: 'h', encryptedFileKey: 'SECRETKEY',
        keyVersion: 1, iv: 'SECRETIV', ownerId: OWN, orgId: ORG, workspaceId: PUB, ...extra,
    });

    // Éléments visibles de tous les membres de l'espace public, et ceux qui doivent rester cachés à BOB.
    const OPEN_ORG = ['file:' + id('f-org'), 'folder:' + id('fo-org'), 'thread:' + id('th-org')];
    const HIDDEN_ORG = ['file:' + id('f-org-closed'), 'folder:' + id('fo-org-closed'), 'thread:' + id('th-org-priv')];
    const HIDDEN_IN_PUB = ['folder:' + id('fo-denied'), 'file:' + id('f-in-denied')];
    const OPEN = ['task:' + id('t-pub'), 'thread:' + id('th-open'), 'space:' + PUB, 'file:' + id('f-open'), 'folder:' + id('fo-pub')];
    const HIDDEN_FROM_BOB = [
        'task:' + id('t-sec'), 'thread:' + id('th-sec'), 'thread:' + id('th-priv'), 'space:' + SECRET,
        'file:' + id('f-sec'), 'file:' + id('f-denied'), 'file:' + id('f-privmsg'), 'file:' + id('f-dm'), 'folder:' + id('fo-sec'),
        'event:' + id('ev-own'), 'report:' + id('rep'), ...HIDDEN_IN_PUB, ...HIDDEN_ORG,
    ];

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const reg = await import('../toolRegistry.js');
        tool = (n) => { const t = reg.getToolSpec(n); if (!t) throw new Error(n); return t; };
        for (const u of [OWN, ALICE, BOB, OUT]) await prisma.user.create({ data: { id: u, email: `${u}@test.local`, name: u === OUT ? 'zebra-outsider' : `zebra-${u}` } });
        const modules = { todo: true, agenda: true, files: true };
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG, features: ['todo', 'agenda', 'files'], activeModules: modules } });
        await prisma.organization.create({ data: { id: OFF_ORG, ownerId: OWN, name: OFF_ORG, features: [], activeModules: { todo: false, agenda: false, files: false } } });
        await prisma.organization.create({ data: { id: OTHER_ORG, ownerId: OUT, name: OTHER_ORG, features: ['todo', 'agenda', 'files'], activeModules: modules } });
        await prisma.role.create({ data: { orgId: ORG, name: 'MEMBER', isSystem: true } });
        for (const u of [OWN, ALICE, BOB]) await prisma.orgMember.create({ data: { organizationId: ORG, userId: u, role: u === OWN ? 'OWNER' : 'MEMBER' } });
        await prisma.orgMember.create({ data: { organizationId: OFF_ORG, userId: OWN, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: OTHER_ORG, userId: OUT, role: 'OWNER' } });

        await prisma.workSpace.create({ data: { id: PUB, orgId: ORG, name: 'zebra espace public', ownerId: OWN, membersId: [OWN, ALICE, BOB] } });
        await prisma.workSpace.create({ data: { id: SECRET, orgId: ORG, name: 'zebra espace secret', ownerId: OWN, membersId: [OWN, ALICE] } });
        await prisma.category.create({ data: { id: CAT_PUB, index: 0, name: 'c', workspaceId: PUB, ownerId: OWN, membersId: [OWN, ALICE, BOB] } });
        await prisma.category.create({ data: { id: CAT_SEC, index: 0, name: 'c', workspaceId: SECRET, ownerId: OWN, membersId: [OWN, ALICE] } });
        const thread = (tid: string, name: string, cat: string, ws: string, members: string[], isPrivate = false, index = 0) =>
            prisma.thread.create({ data: { id: tid, categoryId: cat, index, name, type: 'text', workspaceId: ws, ownerId: OWN, membersId: members, isPrivate } });
        await thread(id('th-open'), 'zebra salon ouvert', CAT_PUB, PUB, [OWN, ALICE, BOB]);
        await thread(id('th-priv'), 'zebra salon privé', CAT_PUB, PUB, [OWN, ALICE], true, 1);
        await thread(id('th-sec'), 'zebra salon espace secret', CAT_SEC, SECRET, [OWN, ALICE]);

        await prisma.task.create({ data: { id: id('t-pub'), title: 'zebra tâche publique', organizationId: ORG, spaceId: PUB, creatorId: OWN } });
        await prisma.task.create({ data: { id: id('t-sec'), title: 'zebra tâche secrète', description: 'zebra', organizationId: ORG, spaceId: SECRET, creatorId: OWN } });
        // Tâche d'une autre org : jamais ramenée.
        await prisma.task.create({ data: { id: id('t-other'), title: 'zebra autre org', organizationId: OTHER_ORG, creatorId: OUT } });

        await prisma.folder.create({ data: { id: id('fo-pub'), name: 'zebra dossier public', orgId: ORG, workspaceId: PUB, ownerId: OWN } });
        await prisma.folder.create({ data: { id: id('fo-sec'), name: 'zebra dossier secret', orgId: ORG, workspaceId: SECRET, ownerId: OWN } });
        await prisma.storedFile.create({ data: fileRow(id('f-open')) });
        await prisma.storedFile.create({ data: fileRow(id('f-sec'), { workspaceId: SECRET }) });
        await prisma.storedFile.create({ data: fileRow(id('f-denied')) });
        // « Aucun accès » posé à BOB seul sur ce fichier.
        // (même forme que setItemAccess « none » : VIEW, READ, WRITE et UPLOAD refusés).
        for (const permission of ['VIEW', 'READ', 'WRITE', 'UPLOAD']) await prisma.filePermission.create({ data: { fileId: id('f-denied'), userId: BOB, permission, value: 'DENY' } });
        await prisma.storedFile.create({ data: fileRow(id('f-other'), { orgId: OTHER_ORG, workspaceId: null, ownerId: OUT }) });
        // Pièce jointe d'un message de salon privé (rangée dans l'espace public) : BOB n'est pas membre du salon.
        const msg = await prisma.message.create({ data: { id: id('msg'), threadId: id('th-priv'), senderId: OWN, content: 'c', nonce: 'n' } });
        await prisma.storedFile.create({ data: fileRow(id('f-privmsg'), { messageId: msg.id }) });
        // Pièce jointe de MP entre OWN et ALICE rangée (à tort) sous l'espace public.
        const dm = await prisma.dMMessage.create({ data: { id: id('dm'), senderId: OWN, recipientId: ALICE, content: 'x', nonce: 'n' } });
        await prisma.storedFile.create({ data: fileRow(id('f-dm'), { dmMessageId: dm.id }) });

        // Dossier « Aucun accès » pour BOB dans un espace ACCESSIBLE, et fichier rangé dedans.
        await prisma.folder.create({ data: { id: id('fo-denied'), name: 'zebra dossier fermé', orgId: ORG, workspaceId: PUB, ownerId: OWN } });
        for (const permission of ['VIEW', 'READ', 'WRITE', 'UPLOAD']) await prisma.folderPermission.create({ data: { folderId: id('fo-denied'), userId: BOB, permission, value: 'DENY' } });
        await prisma.storedFile.create({ data: fileRow(id('f-in-denied'), { folderId: id('fo-denied') }) });
        // Niveau organisation (hors espace) : un dossier ouvert avec son fichier, un dossier fermé à BOB avec le sien.
        await prisma.folder.create({ data: { id: id('fo-org'), name: 'zebra dossier org', orgId: ORG, workspaceId: null, ownerId: OWN } });
        await prisma.storedFile.create({ data: fileRow(id('f-org'), { workspaceId: null, folderId: id('fo-org') }) });
        await prisma.folder.create({ data: { id: id('fo-org-closed'), name: 'zebra dossier org fermé', orgId: ORG, workspaceId: null, ownerId: OWN } });
        for (const permission of ['VIEW', 'READ', 'WRITE', 'UPLOAD']) await prisma.folderPermission.create({ data: { folderId: id('fo-org-closed'), userId: BOB, permission, value: 'DENY' } });
        await prisma.storedFile.create({ data: fileRow(id('f-org-closed'), { workspaceId: null, folderId: id('fo-org-closed') }) });
        // Salons de niveau organisation : un ouvert, un privé dont BOB n'est pas membre.
        await prisma.category.create({ data: { id: id('cat-org'), index: 0, name: 'c', organizationId: ORG, ownerId: OWN, membersId: [OWN, ALICE, BOB] } });
        await prisma.thread.create({ data: { categoryId: id('cat-org'), id: id('th-org'), index: 0, name: 'zebra salon org', type: 'text', organizationId: ORG, ownerId: OWN, membersId: [OWN, ALICE, BOB] } });
        await prisma.thread.create({ data: { categoryId: id('cat-org'), id: id('th-org-priv'), index: 1, name: 'zebra salon org privé', type: 'text', organizationId: ORG, ownerId: OWN, membersId: [OWN, ALICE], isPrivate: true } });
        await prisma.user.create({ data: { id: HEL, email: `${HEL}@test.local`, name: 'Hélène Dupont' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: HEL, role: 'MEMBER' } });

        // Évènement du seul propriétaire (ni invité, ni agenda partagé) : visible de lui et de son invitée.
        const start = new Date(Date.now() + 2 * 86_400_000);
        await prisma.calendarEvent.create({ data: {
            id: id('ev-own'), title: 'zebra réunion', organizationId: ORG, creatorId: OWN, startAt: start, endAt: new Date(start.getTime() + 3_600_000),
            attendees: { create: [{ userId: ALICE, status: 'ACCEPTED' }] },
        } });
        await prisma.activityReport.create({ data: { id: id('rep'), userId: OWN, organizationId: ORG, name: 'zebra rapport', spaceId: SECRET } });
    });

    afterAll(async () => {
        await prisma.activityReport.deleteMany({ where: { organizationId: ORG } });
        await prisma.calendarEvent.deleteMany({ where: { organizationId: ORG } });
        await prisma.storedFile.deleteMany({ where: { orgId: { in: [ORG, OTHER_ORG] } } });
        await prisma.dMMessage.deleteMany({ where: { id: id('dm') } });
        await prisma.message.deleteMany({ where: { threadId: { startsWith: RUN } } });
        await prisma.folder.deleteMany({ where: { orgId: ORG } });
        await prisma.task.deleteMany({ where: { organizationId: { in: [ORG, OTHER_ORG] } } });
        await prisma.thread.deleteMany({ where: { OR: [{ workspaceId: { in: [PUB, SECRET] } }, { organizationId: ORG }] } });
        await prisma.category.deleteMany({ where: { OR: [{ workspaceId: { in: [PUB, SECRET] } }, { organizationId: ORG }] } });
        await prisma.workSpace.deleteMany({ where: { orgId: ORG } });
        await prisma.role.deleteMany({ where: { orgId: ORG } });
        await prisma.folderPermission.deleteMany({ where: { folderId: { startsWith: RUN } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, OFF_ORG, OTHER_ORG] } } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG, OFF_ORG, OTHER_ORG] } } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, ALICE, BOB, OUT, HEL] } } });
        await prisma.$disconnect();
    });

    test('témoins : le propriétaire et la membre des deux espaces voient les éléments de chaque domaine', async () => {
        const own = await refsOf(OWN);
        for (const ref of [...OPEN, ...HIDDEN_FROM_BOB.filter(r => !r.startsWith('file:' + id('f-dm')))]) expect(own).toContain(ref);
        for (const ref of [...OPEN_ORG, ...HIDDEN_ORG, ...HIDDEN_IN_PUB]) expect(own).toContain(ref);
        const alice = await refsOf(ALICE);
        for (const ref of ['task:' + id('t-sec'), 'thread:' + id('th-priv'), 'thread:' + id('th-sec'), 'space:' + SECRET, 'file:' + id('f-sec'), 'file:' + id('f-denied'),
            'file:' + id('f-privmsg'), 'file:' + id('f-dm'), 'folder:' + id('fo-sec'), 'event:' + id('ev-own')]) expect(alice).toContain(ref);
        // L'invitée ne voit pas le rapport (personnel au propriétaire).
        expect(alice).not.toContain('report:' + id('rep'));
    });

    test('sans accès : BOB ne voit ni espace, ni tâche, ni salon privé, ni fichier restreint, ni évènement, ni rapport', async () => {
        const bob = await refsOf(BOB);
        for (const ref of [...OPEN, ...OPEN_ORG]) expect(bob).toContain(ref);
        for (const ref of HIDDEN_FROM_BOB) expect(bob).not.toContain(ref);
        // Rien d'une autre org, ni d'une chaîne secrète dans la réponse.
        const text = JSON.stringify(await call('search_everything', BOB, { query: 'zebra' }));
        for (const leak of [SECRET, id('t-other'), id('f-other'), 'SECRETKEY', 'SECRETIV', '-blob']) expect(text).not.toContain(leak);
    });

    test('chaque module demandé seul : mêmes refus', async () => {
        for (const [module, forbidden] of [
            ['tasks', 'task:' + id('t-sec')], ['threads', 'thread:' + id('th-priv')], ['spaces', 'space:' + SECRET],
            ['files', 'file:' + id('f-denied')], ['files', 'file:' + id('f-privmsg')], ['files', 'file:' + id('f-dm')], ['files', 'folder:' + id('fo-sec')],
            ['events', 'event:' + id('ev-own')], ['reports', 'report:' + id('rep')],
            ['files', 'file:' + id('f-in-denied')], ['files', 'folder:' + id('fo-denied')], ['files', 'file:' + id('f-org-closed')], ['files', 'folder:' + id('fo-org-closed')], ['threads', 'thread:' + id('th-org-priv')],
        ] as const) {
            expect(await refsOf(BOB, { modules: [module] })).not.toContain(forbidden);
        }
    });

    test('avec un spaceId interdit : aucun élément de cet espace, pour chaque domaine', async () => {
        // Espace de l'org sans accès : exactement la réponse d'un identifiant inexistant.
        const r = await call('search_everything', BOB, { query: 'zebra', spaceId: SECRET });
        const ghost = await call('search_everything', BOB, { query: 'zebra', spaceId: id('inexistant') });
        expect(r).toEqual(ghost);
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(404);
        // Un espace d'une autre org est refusé avant tout service.
        const other = await call('search_everything', OUT, { query: 'zebra', spaceId: SECRET }, OTHER_ORG);
        expect(other.ok).toBe(false);
        if (!other.ok) expect(other.status).toBe(404);
    });

    test('garde d\'org : un non-membre de l\'org est refusé, les éléments de l\'autre org ne ressortent pas', async () => {
        const r = await call('search_everything', OUT, { query: 'zebra' });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.status).toBe(403);
        const own = await refsOf(OUT, {}, OTHER_ORG);
        expect(own).toContain('task:' + id('t-other'));
        for (const ref of [...OPEN, ...HIDDEN_FROM_BOB]) expect(own).not.toContain(ref);
    });

    test('modules désactivés : ignorés et signalés, jamais lus', async () => {
        const r = await call('search_everything', OWN, { query: 'zebra', modules: ['tasks', 'events', 'files'] }, OFF_ORG);
        expect(r.ok).toBe(true);
        if (r.ok) {
            const d = r.data as { hits: unknown[]; skipped: Array<{ module: string; reason: string }> };
            expect(d.hits).toEqual([]);
            expect(d.skipped.map(s => s.reason)).toEqual(['module_disabled', 'module_disabled', 'module_disabled']);
        }
    });

    test('messages : délégués à search_messages, jamais lus par le serveur', async () => {
        const r = await call('search_everything', OWN, { query: 'zebra', modules: ['messages'] });
        expect(r.ok && r.data).toMatchObject({ hits: [], messages: { delegated: true, tool: 'search_messages' } });
    });

    test('bornes : au plus `limit` résultats, `truncated` quand il en reste', async () => {
        const r = await call('search_everything', OWN, { query: 'zebra', limit: 3 });
        expect(r.ok).toBe(true);
        if (r.ok) {
            const d = r.data as { hits: Array<{ snippet: string; title: string }>; truncated: boolean };
            expect(d.hits).toHaveLength(3);
            expect(d.truncated).toBe(true);
            for (const h of d.hits) expect(h.snippet.length).toBeLessThanOrEqual(300);
        }
        expect(tool('search_everything').parameters.safeParse({ query: 'zebra', limit: 31 }).success).toBe(false);
    });

    test('resolve_mentions : mêmes droits (salon privé, fichier restreint, dossier d\'un espace fermé)', async () => {
        const matches = async (u: string, args: Record<string, unknown> = {}) => {
            const r = await call('resolve_mentions', u, { query: 'zebra', ...args });
            if (!r.ok) throw new Error(r.error);
            return (r.data as { matches: Array<{ ref: string }> }).matches.map(m => m.ref);
        };
        const bob = await matches(BOB);
        for (const ref of ['thread:' + id('th-priv'), 'thread:' + id('th-sec'), 'file:' + id('f-denied'), 'file:' + id('f-privmsg'), 'folder:' + id('fo-sec')]) expect(bob).not.toContain(ref);
        for (const ref of HIDDEN_IN_PUB) expect(bob).not.toContain(ref);
        for (const ref of HIDDEN_ORG) expect(bob).not.toContain(ref);
        for (const ref of ['file:' + id('f-org'), 'folder:' + id('fo-org'), 'thread:' + id('th-org')]) expect(bob).toContain(ref);
        expect(bob).toContain('thread:' + id('th-open'));
        expect(bob).toContain('member:' + ALICE);
        expect(bob).not.toContain('member:' + OUT);
        // Témoin (requêtes étroites : la réponse est plafonnée à 15).
        const aliceThreads = await matches(ALICE, { query: 'salon', kinds: ['thread'] });
        for (const ref of ['thread:' + id('th-priv'), 'thread:' + id('th-org-priv'), 'thread:' + id('th-sec')]) expect(aliceThreads).toContain(ref);
        expect(await matches(ALICE, { query: 'fermé', kinds: ['folder'] })).toContain('folder:' + id('fo-denied'));
    });

    test('get_context_item : un élément inaccessible répond « introuvable », comme un identifiant inexistant', async () => {
        const read = (u: string, ref: string, orgId = ORG) => call('get_context_item', u, { ref }, orgId);
        const missing = await read(BOB, 'task:inexistant');
        expect(missing.ok).toBe(false);
        for (const ref of ['task:' + id('t-sec'), 'thread:' + id('th-priv'), 'thread:' + id('th-sec'), 'space:' + SECRET,
            'file:' + id('f-denied'), 'file:' + id('f-privmsg'), 'file:' + id('f-dm'), 'folder:' + id('fo-sec'), 'event:' + id('ev-own'), 'report:' + id('rep'),
            ...HIDDEN_IN_PUB, 'file:' + id('f-org-closed'), 'folder:' + id('fo-org-closed'), 'thread:' + id('th-org-priv')]) {
            const r = await read(BOB, ref);
            expect([ref, r.ok]).toEqual([ref, false]);
            if (!r.ok && !missing.ok) expect([ref, r.status, r.error]).toEqual([ref, missing.status, missing.error]);
        }
        // Autre org : l'identifiant du modèle ne franchit pas l'org de la conversation.
        for (const ref of ['task:' + id('t-pub'), 'space:' + PUB, 'thread:' + id('th-open'), 'file:' + id('f-open')]) expect((await read(OUT, ref, OTHER_ORG)).ok).toBe(false);
        // Témoin : l'accès légitime lit, sans clé ni secret.
        const ok = await read(ALICE, 'file:' + id('f-sec'));
        expect(ok.ok).toBe(true);
        expect(JSON.stringify(ok)).not.toMatch(/SECRETKEY|SECRETIV|-blob/);
        expect((await read(ALICE, 'task:' + id('t-sec'))).ok).toBe(true);
        for (const ref of ['folder:' + id('fo-denied'), 'file:' + id('f-in-denied')]) expect([ref, (await read(ALICE, ref)).ok]).toEqual([ref, true]);
        expect((await read(ALICE, 'thread:' + id('th-priv'))).ok).toBe(true);
        expect((await read(ALICE, 'space:' + SECRET)).ok).toBe(true);
        expect((await read(OWN, 'report:' + id('rep'))).ok).toBe(true);
        // Référence mal formée ou de type inconnu (un message se relit par search_messages).
        for (const ref of ['message:abc', 'task', 'task:', 'file:../x']) expect((await read(OWN, ref)).ok).toBe(false);
    });

    test('membres : « Hélène » est trouvée par « helene » comme par « hélène » ; aucun membre d\'une autre org', async () => {
        for (const q of ['helene', 'hélène', 'HELENE', 'dupont']) {
            expect([q, await refsOf(BOB, { query: q, modules: ['members'] })]).toEqual([q, ['member:' + HEL]]);
        }
        const r = await call('resolve_mentions', BOB, { query: 'helene', kinds: ['member'] });
        expect(r.ok && (r.data as { matches: Array<{ ref: string }> }).matches.map(m => m.ref)).toEqual(['member:' + HEL]);
        expect(await refsOf(BOB, { query: 'zebra-outsider', modules: ['members'] })).toEqual([]);
    });
});

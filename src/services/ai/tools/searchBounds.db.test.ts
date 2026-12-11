import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * Coût de la recherche (outil R0 auto) : sur un espace de plus de 500 fichiers dont tous correspondent, le nombre
 * de contrôles de droit de conteneur ne dépasse pas le plafond (60), la concurrence reste ≤ 10 et la réponse
 * est bornée et signalée `truncated`. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { in: () => ({ socketsLeave: () => {} }), to: () => ({ emit: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const stats = { files: 0, folders: 0, inFlight: 0, maxInFlight: 0 };
const real = { ...(await import('@/cdn/fileAccess.js')) };
mock.module('@/cdn/fileAccess.js', () => ({
    ...real,
    canAccessStoredFile: async (...a: Parameters<typeof real.canAccessStoredFile>) => {
        stats.files++; stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        try { return await real.canAccessStoredFile(...a); } finally { stats.inFlight--; }
    },
    canAccessFolder: async (...a: Parameters<typeof real.canAccessFolder>) => {
        stats.folders++; stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
        try { return await real.canAccessFolder(...a); } finally { stats.inFlight--; }
    },
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('recherche : bornes de coût', () => {
    const RUN = `l15sb-${Date.now()}`;
    const ORG = `${RUN}-org`;
    const OWN = `${RUN}-own`;
    const MEM = `${RUN}-mem`;
    const SPACE = `${RUN}-space`;
    const N = 600;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let tool: (name: string) => NonNullable<ReturnType<typeof import('../toolRegistry.js').getToolSpec>>;
    const reset = () => { stats.files = 0; stats.folders = 0; stats.inFlight = 0; stats.maxInFlight = 0; };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        const reg = await import('../toolRegistry.js');
        tool = (n) => { const t = reg.getToolSpec(n); if (!t) throw new Error(n); return t; };
        for (const u of [OWN, MEM]) await prisma.user.create({ data: { id: u, email: `${u}@test.local`, name: u } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWN, name: ORG, features: ['files'], activeModules: { files: true } } });
        await prisma.role.create({ data: { orgId: ORG, name: 'MEMBER', isSystem: true } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWN, role: 'OWNER' } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEM, role: 'MEMBER' } });
        await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, name: 'Gros espace', ownerId: OWN, membersId: [OWN, MEM] } });
        const base = Date.now();
        await prisma.storedFile.createMany({
            data: Array.from({ length: N }, (_, i) => ({
                id: `${RUN}-f${i}`, originalName: `zebra-${i}.txt`, mimeType: 'text/plain', size: 1n, blobId: `${RUN}-b${i}`, hash: 'h',
                encryptedFileKey: 'k', keyVersion: 1, iv: 'iv', ownerId: OWN, orgId: ORG, workspaceId: SPACE, createdAt: new Date(base - i * 1000),
            })),
        });
        await prisma.folder.createMany({
            data: Array.from({ length: 100 }, (_, i) => ({ id: `${RUN}-d${i}`, name: `zebra-dossier-${i}`, orgId: ORG, workspaceId: SPACE, ownerId: OWN })),
        });
    });

    afterAll(async () => {
        await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
        await prisma.folder.deleteMany({ where: { orgId: ORG } });
        await prisma.workSpace.deleteMany({ where: { orgId: ORG } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.role.deleteMany({ where: { orgId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: [OWN, MEM] } } });
        await prisma.$disconnect();
    });

    test('search_everything : au plus 60 contrôles par lots de 10, résultat borné et tronqué', async () => {
        reset();
        const spec = tool('search_everything');
        const r = await spec.execute!({ orgId: ORG, userId: MEM, args: spec.parameters.parse({ query: 'zebra', modules: ['files'], limit: 30 }) });
        expect(r.ok).toBe(true);
        if (r.ok) {
            const d = r.data as { hits: unknown[]; truncated: boolean };
            expect(d.hits.length).toBeLessThanOrEqual(30);
            expect(d.truncated).toBe(true);
        }
        expect(stats.files + stats.folders).toBeLessThanOrEqual(60);
        expect(stats.files + stats.folders).toBeGreaterThan(0);
        expect(stats.maxInFlight).toBeLessThanOrEqual(10);
    });

    test('resolve_mentions : contrôles plafonnés (≤ 60 au total) et par lots de 10', async () => {
        reset();
        const spec = tool('resolve_mentions');
        const r = await spec.execute!({ orgId: ORG, userId: MEM, args: spec.parameters.parse({ query: 'zebra', kinds: ['file', 'folder'] }) });
        expect(r.ok).toBe(true);
        if (r.ok) {
            const d = r.data as { matches: unknown[]; truncated: boolean };
            expect(d.matches.length).toBeLessThanOrEqual(15);
            expect(d.truncated).toBe(true);
        }
        expect(stats.files + stats.folders).toBeLessThanOrEqual(60);
        expect(stats.maxInFlight).toBeLessThanOrEqual(10);
    });
});

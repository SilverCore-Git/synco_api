import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * `updateOrganization` (relecture L17-conf m5) : un changement de modules sans `aiConfig` le garde intact (fusion côté
 * serveur) ; l'action `org.modules.update` n'envoie que des booléens et reste permise avec `ORG_GENERAL`.
 * Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('updateOrganization : modules seuls', () => {
    const RUN = `l17m5-${Date.now()}`;
    const OWNER = `${RUN}-owner`;
    const ORG = `${RUN}-org`;
    const AI_CONFIG = { defaultProvider: 'openai', reasoningEffort: 'low', providers: { openai: { enabled: true, modelId: 'gpt-4o-mini' } } };
    let prisma: typeof import('@/lib/prisma.js').prisma;

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        await prisma.user.create({ data: { id: OWNER, email: `${OWNER}@test.local`, name: OWNER } });
        await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org m5', features: ['ai', 'todo', 'agenda'], activeModules: { ai: true, todo: true, agenda: false, aiConfig: AI_CONFIG } } });
        await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWNER, role: 'OWNER' } });
    });
    afterAll(async () => {
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: OWNER } });
        await prisma.$disconnect();
    });

    test('aiConfig et modules non cités gardés, module changé écrit', async () => {
        const { updateOrganization } = await import('./orgService.js');
        const r = await updateOrganization(OWNER, ORG, { activeModules: { agenda: true } });
        expect(r.ok).toBe(true);
        const org = await prisma.organization.findUnique({ where: { id: ORG }, select: { activeModules: true } });
        const am = org!.activeModules as Record<string, unknown>;
        expect(am.agenda).toBe(true);
        expect(am.todo).toBe(true);
        expect((am.aiConfig as { providers: Record<string, unknown> }).providers.openai).toMatchObject({ enabled: true, modelId: 'gpt-4o-mini' });
    });
});

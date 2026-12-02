import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';

/**
 * `read_org_settings` (L17-conf, 15 §13.2) contre une vraie base : JAMAIS une clé (ni `aiProviderKeys`, ni l'ancienne
 * `aiApiKey`, ni une clé laissée dans `activeModules.aiConfig` ou recopiée dans une adresse), seulement `hasApiKey` ;
 * droits `canEdit` de l'appelant ; politiques en nombre de membres, jamais la liste. Ignoré sans DATABASE_URL.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), emit: () => {}, in: () => ({ socketsLeave: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

// Fausses clés assemblées à l'exécution : l'analyse de secrets du dépôt ne doit pas voir une forme complète.
const KEY_OPENAI = ['sk', 'proj', 'L17confFAKEopenai0123456789abcdefXYZ'].join('-');
const KEY_LEGACY = ['sk', 'L17confFAKElegacy0123456789abcdefXYZ'].join('-');
const KEY_IN_CONFIG = ['sk', 'L17confFAKEinconfig0123456789abcdefXY'].join('-');
const KEY_IN_URL = 'Xq7pL2mN9vB4cR8tY1wE6uI3oP5aS0dF';

run('read_org_settings (outil server, R0)', () => {
    const RUN = `l17conf-${Date.now()}`;
    const OWNER = `${RUN}-owner`;
    const MEMBER = `${RUN}-member`;
    const ORG = `${RUN}-org`;
    const USERS = [OWNER, MEMBER];
    let prisma: typeof import('@/lib/prisma.js').prisma;

    const callTool = async (userId: string, args: Record<string, unknown> = {}) => {
        const { getToolSpec } = await import('@/services/ai/toolRegistry.js');
        const spec = getToolSpec('read_org_settings');
        if (!spec?.execute) throw new Error('outil absent');
        return spec.execute({ orgId: ORG, userId, args });
    };

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
        await prisma.organization.create({
            data: {
                id: ORG, ownerId: OWNER, name: 'Org L17', features: ['ai', 'todo'],
                activeModules: {
                    ai: true, todo: true,
                    aiConfig: {
                        defaultProvider: 'openai', reasoningEffort: 'low',
                        providers: {
                            openai: { enabled: true, modelId: 'gpt-4o-mini', apiKey: KEY_IN_CONFIG, hasApiKey: false },
                            custom: { enabled: true, modelId: 'llama', endpointUrl: `https://alice:motdepasse@llm.example:8443/v1/chat?key=${KEY_IN_URL}` },
                        },
                    },
                },
                aiProviderKeys: JSON.stringify({ openai: KEY_OPENAI }),
                aiApiKey: KEY_LEGACY,
            },
        });
        await prisma.orgMember.createMany({ data: [{ organizationId: ORG, userId: OWNER, role: 'OWNER' }, { organizationId: ORG, userId: MEMBER, role: 'MEMBER' }] });
    });

    afterAll(async () => {
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: ORG } });
        await prisma.user.deleteMany({ where: { id: { in: USERS } } });
        await prisma.$disconnect();
    });

    test('aucune clé dans le résultat, hasApiKey recalculé, adresse avec clé masquée', async () => {
        const r = await callTool(OWNER, { sections: ['general', 'modules', 'ai', 'policies'] });
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        const json = JSON.stringify(r.data);
        for (const k of [KEY_OPENAI, KEY_LEGACY, KEY_IN_CONFIG, KEY_IN_URL]) expect(json).not.toContain(k);
        expect(json).not.toContain('apiKey');
        const ai = (r.data as { ai: { providers: Record<string, { hasApiKey: boolean; endpointUrl?: string }> } }).ai;
        expect(ai.providers.openai.hasApiKey).toBe(true);
        expect(ai.providers.custom.hasApiKey).toBe(false);
        // Relecture m8 : schéma et hôte seulement (ni identifiants, ni chemin, ni paramètres).
        expect(ai.providers.custom.endpointUrl).toBe('https://llm.example:8443');
        expect(json).not.toContain('motdepasse');
        expect(json).not.toContain('/v1/chat');
    });

    test('droits canEdit : propriétaire tout, membre rien ; politiques en nombre seulement', async () => {
        const owner = await callTool(OWNER, { sections: ['policies'] });
        const member = await callTool(MEMBER, { sections: ['general'] });
        expect(owner.ok && member.ok).toBe(true);
        if (!owner.ok || !member.ok) return;
        const o = owner.data as { canEdit: Record<string, unknown>; policies: Record<string, { mode: string; memberCount: number }> };
        const m = member.data as { canEdit: Record<string, unknown> };
        expect(o.canEdit).toMatchObject({ general: true, modules: true, ai: true, policies: true });
        expect(m.canEdit).toMatchObject({ general: false, modules: false, ai: false, policies: false });
        for (const p of Object.values(o.policies)) expect(Object.keys(p).sort()).toEqual(['memberCount', 'mode']);
    });

    test('hors de l’org : refus', async () => {
        const r = await callTool(`${RUN}-stranger`);
        expect(r.ok).toBe(false);
    });
});

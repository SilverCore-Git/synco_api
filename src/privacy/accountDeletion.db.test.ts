import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { SUBJECT_COLUMNS } from './accountDeletionScope.js';
import { subjectHash } from './subjectHash.js';

/**
 * Test de suppression complet (R2) : un compte présent dans de nombreuses tables, effacé par le
 * service unique avec les vraies cascades de PostgreSQL. Ensuite, aucune colonne classée `cascade`
 * ou `explicit` dans `accountDeletionScope.ts` ne contient plus l'identifiant ; seules restent les
 * colonnes gardées volontairement (avec leur raison). Keycloak et le CDN sont remplacés par des
 * bouchons. Ignoré sans DATABASE_URL.
 *
 * Tant que `prisma db push` n'a pas créé `deleted_subjects`, la tombstone est écrite dans un
 * bouchon (vérifiée sur la FakeDb par accountDeletion.test.ts) ; ensuite, dans la vraie table.
 */

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }), in: () => ({ socketsLeave: () => {}, disconnectSockets: () => {} }), emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const run = process.env.DATABASE_URL ? describe : describe.skip;

run('suppression de compte complète (avec base)', () => {
    const RUN = `r2del-${Date.now()}`;
    const U = `${RUN}-gone`;
    const OTHER = `${RUN}-stays`;
    const ORG = `${RUN}-org`;
    const OLD_ORG = `${RUN}-old-org`;
    let prisma: typeof import('@/lib/prisma.js').prisma;
    let tombstoneTable = true;
    const stubTombstones = new Map<string, Date>();

    beforeAll(async () => {
        ({ prisma } = await import('@/lib/prisma.js'));
        try {
            await prisma.deletedSubject.count();
        } catch {
            tombstoneTable = false;
        }

        await prisma.user.createMany({ data: [U, OTHER].map((id) => ({ id, email: `${id}@test.local`, name: id })) });
        for (const id of [ORG, OLD_ORG]) await prisma.organization.create({ data: { id, ownerId: OTHER, name: id } });
        await prisma.orgMember.createMany({ data: [{ organizationId: ORG, userId: OTHER, role: 'OWNER' }, { organizationId: ORG, userId: U, role: 'MEMBER' }] });

        // Org courante : espace, catégorie, salon, clés.
        const space = await prisma.workSpace.create({ data: { orgId: ORG, name: 's', ownerId: OTHER, membersId: [OTHER, U] } });
        const cat = await prisma.category.create({ data: { workspaceId: space.id, index: 0, name: 'c', ownerId: OTHER, membersId: [OTHER, U] } });
        const thread = await prisma.thread.create({ data: { workspaceId: space.id, categoryId: cat.id, index: 0, name: 't', ownerId: U, membersId: [OTHER, U], writersId: [U] } });
        await prisma.threadKey.createMany({ data: [
            { threadId: thread.id, userId: U, encryptedKey: 'k' },
            { threadId: thread.id, userId: OTHER, encryptedKey: 'k', creatorId: U },
        ] });
        await prisma.workspaceKey.create({ data: { workspaceId: space.id, userId: U, encryptedKey: 'k' } });
        await prisma.orgKey.create({ data: { orgId: ORG, userId: U, encryptedKey: 'k' } });
        await prisma.spacePermission.create({ data: { spaceId: space.id, userId: U, permission: 'read', value: 'allow' } });

        // Org déjà quittée « à l'ancienne » : restes sans appartenance (trous de C2 §3 point 3).
        const oldSpace = await prisma.workSpace.create({ data: { orgId: OLD_ORG, name: 's', ownerId: OTHER, membersId: [U] } });
        const oldCat = await prisma.category.create({ data: { workspaceId: oldSpace.id, index: 0, name: 'c', ownerId: OTHER, membersId: [U] } });
        const oldThread = await prisma.thread.create({ data: { workspaceId: oldSpace.id, categoryId: oldCat.id, index: 0, name: 't', ownerId: OTHER, membersId: [U] } });
        await prisma.threadKey.create({ data: { threadId: oldThread.id, userId: U, encryptedKey: 'k' } });
        await prisma.spacePermission.create({ data: { spaceId: oldSpace.id, userId: U, permission: 'read', value: 'allow' } });

        await prisma.orgInvite.create({ data: { organizationId: OLD_ORG, creatorId: OTHER, code: `${RUN}-i1`, email: `${U}@TEST.local` } });
        await prisma.orgInvite.create({ data: { organizationId: OLD_ORG, creatorId: OTHER, code: `${RUN}-i2`, email: `${OTHER}@test.local` } });

        const task = await prisma.task.create({ data: { title: 't', creatorId: OTHER, organizationId: ORG } });
        await prisma.taskEvent.create({ data: { taskId: task.id, organizationId: ORG, type: 'CREATED', actorId: U, targetUserId: U } });

        const session = await prisma.aiChatSession.create({ data: { userId: OTHER, orgId: ORG } });
        await prisma.aiConversationKey.create({ data: { sessionId: session.id, userId: U, encryptedKey: 'k' } });
        await prisma.aiChatSession.create({ data: { userId: U, orgId: ORG } });

        await prisma.externalCalendarOAuthState.create({ data: { userId: U, organizationId: ORG, codeVerifier: 'v', nonceHash: `${RUN}-n`, expiresAt: new Date(Date.now() + 60_000) } });
        await prisma.adminGrant.create({ data: { userId: U, grantedBy: OTHER } });
        // R3/R4 : droit « référent données » et export d'une personne partent avec elle ; sa demande reste (preuve).
        await prisma.privacyGrant.create({ data: { userId: U, grantedBy: OTHER } });
        await prisma.privacyExport.create({ data: { userId: U } });
        await prisma.privacyRequest.create({ data: { type: 'ERASURE', channel: 'APP', subjectUserId: U, dueAt: new Date(Date.now() + 86_400_000) } });
        await prisma.aiFeaturePolicyMember.create({ data: { orgId: ORG, feature: 'chat', userId: U } });
        await prisma.aiFeatureOptIn.create({ data: { orgId: ORG, feature: 'chat', userId: U, enabledAt: new Date(), warningVersion: 1 } });
        await prisma.notification.create({ data: { userId: OTHER, senderId: U, type: 'MESSAGE', title: 't', body: 'b' } });
        await prisma.notification.create({ data: { userId: U, type: 'MESSAGE', title: 't', body: 'b' } });
    }, 60_000);

    afterAll(async () => {
        await prisma.orgInvite.deleteMany({ where: { code: { startsWith: RUN } } });
        await prisma.notification.deleteMany({ where: { userId: OTHER } });
        await prisma.aiChatSession.deleteMany({ where: { userId: { in: [U, OTHER] } } });
        await prisma.task.deleteMany({ where: { organizationId: ORG } });
        await prisma.workSpace.deleteMany({ where: { orgId: { in: [ORG, OLD_ORG] } } });
        await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
        await prisma.organization.deleteMany({ where: { id: { in: [ORG, OLD_ORG] } } });
        await prisma.privacyRequest.deleteMany({ where: { subjectUserId: U } });
        await prisma.user.deleteMany({ where: { id: { startsWith: RUN } } });
        if (tombstoneTable) await prisma.deletedSubject.deleteMany({ where: { subjectHash: subjectHash(U) } });
        await prisma.$disconnect();
    });

    /** Nombre de lignes où une colonne `cascade`/`explicit` contient encore l'identifiant. */
    async function leftovers(userId: string): Promise<string[]> {
        const found: string[] = [];
        const client = prisma as unknown as Record<string, { count(args: { where: Record<string, unknown> }): Promise<number> }>;
        for (const [model, columns] of Object.entries(SUBJECT_COLUMNS)) {
            const delegate = client[model.charAt(0).toLowerCase() + model.slice(1)]!;
            for (const [column, fate] of Object.entries(columns ?? {})) {
                if (fate.fate !== 'cascade' && fate.fate !== 'explicit') continue;
                const isList = column === 'membersId' || column === 'writersId';
                const n = await delegate.count({ where: { [column]: isList ? { has: userId } : userId } });
                if (n > 0) found.push(`${model}.${column}=${n}`);
            }
        }
        return found;
    }

    test('avant : la personne est présente ; après : plus aucune ligne hors des colonnes gardées', async () => {
        expect((await leftovers(U)).length).toBeGreaterThan(10);

        const { defaultAccountDeletionDeps, deleteAccount } = await import('./accountDeletion.js');
        const real = await defaultAccountDeletionDeps();
        const db: Db = tombstoneTable ? real.db : new Proxy(real.db, {
            get(target, prop, receiver) {
                if (prop !== 'deletedSubject') return Reflect.get(target, prop, receiver);
                return {
                    upsert: async (args: { create: { subjectHash: string; deletedAt: Date } }) => {
                        stubTombstones.set(args.create.subjectHash, args.create.deletedAt);
                        return args.create;
                    },
                };
            },
        });
        const identities: string[] = [];
        const report = await deleteAccount(U, { identity: 'required' }, {
            ...real,
            db,
            deleteIdentity: async (id) => { identities.push(id); },
            revokeTickets: async () => true,
        });

        expect(identities).toEqual([U]);
        expect(report.failedSteps).toEqual([]);
        expect(report.invitesDeleted).toBe(1);
        expect(await leftovers(U)).toEqual([]);

        // La fiche reste (auteur des contenus d'organisation), anonymisée, effacement marqué terminé.
        const card = await prisma.user.findUnique({ where: { id: U }, select: { name: true, email: true, deletedAt: true, erasedAt: true } });
        expect(card).toMatchObject({ name: 'Utilisateur supprimé', email: '' });
        expect(card?.deletedAt).not.toBeNull();
        expect(card?.erasedAt).not.toBeNull();

        // Gardé volontairement : la copie de clé de l'autre membre (et son auteur), l'invitation d'autrui,
        // l'historique de la tâche (pseudonymisé), le salon de l'org (propriétaire gardé, voir accountDeletionScope.ts).
        expect(await prisma.threadKey.count({ where: { userId: OTHER, creatorId: U } })).toBe(1);
        expect(await prisma.orgInvite.count({ where: { code: { startsWith: RUN } } })).toBe(1);
        expect(await prisma.taskEvent.count({ where: { organizationId: ORG, actorId: null, targetUserId: null } })).toBe(1);
        expect(await prisma.thread.count({ where: { ownerId: U } })).toBe(1);
        expect(await prisma.notification.count({ where: { userId: OTHER, senderId: null } })).toBe(1);

        expect(await prisma.privacyRequest.count({ where: { subjectUserId: U } })).toBe(1);
        expect(await prisma.privacyGrant.count({ where: { userId: U } })).toBe(0);
        expect(await prisma.privacyExport.count({ where: { userId: U } })).toBe(0);

        const hash = subjectHash(U);
        if (tombstoneTable) expect(await prisma.deletedSubject.count({ where: { subjectHash: hash } })).toBe(1);
        else expect([...stubTombstones.keys()]).toEqual([hash]);
    }, 60_000);
});

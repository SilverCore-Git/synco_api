import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, type Row } from '../services/aiRuntime/conversationTestkit.js';
import {
    DELETED_USER_NAME,
    AccountDeletionIncomplete,
    AccountDeletionRefused,
    accountKnown,
    IdentityDeletionFailed,
    deleteAccount,
    deleteInvitesForEmail,
    type AccountDeletionDeps,
} from './accountDeletion.js';
import { subjectHash } from './subjectHash.js';

/**
 * Service d'effacement (R2) sur la FakeDb : ordre des étapes, tombstone, gardes, restes sans clé
 * étrangère. Les cascades réelles sont vérifiées par `accountDeletion.db.test.ts` (avec base).
 */

const U = 'user-gone';
const OTHER = 'user-stays';
let fake: FakeDb;
let calls: string[];
let deps: AccountDeletionDeps;
let keycloak: Set<string>;

beforeEach(() => {
    fake = new FakeDb();
    calls = [];
    keycloak = new Set();
    deps = {
        db: fake.asDb(),
        now: () => fake.now(),
        deleteIdentity: async (id) => { calls.push(`identity:${id}`); },
        identityExists: async (id) => keycloak.has(id),
        revokeTickets: async (id) => { calls.push(`tickets:${id}`); },
        revokeDelegations: async (id) => { calls.push(`delegations:${id}`); },
        disconnectCalendar: async (c) => { calls.push(`calendar:${c.id}`); },
        revokeMembership: async (orgId, memberId, id) => {
            calls.push(`membership:${orgId}`);
            await fake.asDb().orgMember.deleteMany({ where: { id: memberId, userId: id } });
        },
        deleteSupportNotifications: async (id) => { calls.push(`support:${id}`); },
        lockOut: async (id) => { calls.push(`lockOut:${id}`); },
        revokeLinkTickets: async (id) => { calls.push(`linkTickets:${id}`); },
        deleteFile: async (id) => {
            calls.push(`file:${id}`);
            await fake.asDb().storedFile.deleteMany({ where: { id } });
        },
        log: (step) => { calls.push(`log:${step}`); },
    };
    fake.seed('user', { id: U, email: 'Gone@Example.org' });
    fake.seed('user', { id: OTHER, email: 'stays@example.org' });
});

const rows = (model: string): Row[] => fake.rows(model);
/** Fiches encore actives (non effacées). */
const liveUsers = (): string[] => rows('user').filter((u) => !u.erasedAt).map((u) => u.id as string);

describe('effacement du compte (R2)', () => {
    test('ordre : identité, tombstone, verrouillage, CDN, délégations, agendas, appartenances, SAV, puis la base', async () => {
        fake.seed('organization', { id: 'o1', ownerId: OTHER, name: 'O' });
        fake.seed('orgMember', { id: 'm1', organizationId: 'o1', userId: U });
        fake.seed('externalCalendarConnection', { id: 'cal1', userId: U, organizationId: 'o1', provider: 'GOOGLE' });
        let tombstoneAtIdentity = -1;
        deps.deleteIdentity = async () => { tombstoneAtIdentity = rows('deletedSubject').length; calls.push('identity'); };

        const report = await deleteAccount(U, { identity: 'required' }, deps);

        expect(calls).toEqual(['identity', `lockOut:${U}`, `tickets:${U}`, `delegations:${U}`, 'calendar:cal1', 'membership:o1', `support:${U}`]);
        expect(tombstoneAtIdentity).toBe(0);
        expect(report.failedSteps).toEqual([]);
        expect(liveUsers()).toEqual([OTHER]);
    });

    test('tombstone : empreinte seule, sans identifiant ni e-mail en clair ; un rejeu garde la date d’origine', async () => {
        await deleteAccount(U, { identity: 'required' }, deps);
        const first = rows('deletedSubject').map((r) => ({ subjectHash: r.subjectHash, deletedAt: r.deletedAt }));
        expect(first).toEqual([{ subjectHash: subjectHash(U), deletedAt: fake.now() }]);
        expect(JSON.stringify(first)).not.toContain(U);
        expect(JSON.stringify(first).toLowerCase()).not.toContain('gone@');

        const original = fake.now();
        fake.advance(86_400_000);
        await deleteAccount(U, { identity: 'best_effort' }, deps);
        expect(rows('deletedSubject').map((r) => [r.subjectHash, r.deletedAt])).toEqual([[subjectHash(U), original]]);
    });

    test('gardes : propriétaire d’org et super-admin refusés, rien n’est touché', async () => {
        fake.seed('organization', { id: 'o-owned', ownerId: U, name: 'O' });
        await expect(deleteAccount(U, { identity: 'required' }, deps)).rejects.toBeInstanceOf(AccountDeletionRefused);
        expect(calls).toEqual([]);
        expect(rows('deletedSubject')).toEqual([]);
        expect(rows('user')).toHaveLength(2);
    });

    test('identité obligatoire en échec : rien n’est effacé, pas de tombstone', async () => {
        deps.deleteIdentity = async () => { throw new Error('keycloak down'); };
        await expect(deleteAccount(U, { identity: 'required' }, deps)).rejects.toBeInstanceOf(IdentityDeletionFailed);
        expect(rows('deletedSubject')).toEqual([]);
        expect(rows('user')).toHaveLength(2);
    });

    test('identité au mieux (admin, rejeu) : l’échec est journalisé, l’effacement continue', async () => {
        deps.deleteIdentity = async () => { throw new Error('404'); };
        await deleteAccount(U, { identity: 'best_effort' }, deps);
        expect(calls[0]).toBe('log:identity');
        expect(liveUsers()).toEqual([OTHER]);
    });

    test('une étape non bloquante en échec n’arrête pas les suivantes ; elle est rapportée', async () => {
        deps.revokeTickets = async () => { throw new Error('cdn'); };
        deps.deleteSupportNotifications = async () => { throw new Error('sav'); };
        const report = await deleteAccount(U, { identity: 'required' }, deps);
        expect(calls).toContain(`delegations:${U}`);
        expect(report.failedSteps).toEqual(['cdnTickets', 'supportNotifications']);
        expect(liveUsers()).toEqual([OTHER]);
    });

    test('révocation d’appartenance en échec : ses copies de clés restent (pas d’effacement sans rotation exigée), AccountDeletionIncomplete', async () => {
        fake.seed('organization', { id: 'o1', ownerId: OTHER, name: 'O' });
        fake.seed('orgMember', { id: 'm1', organizationId: 'o1', userId: U });
        fake.seed('threadKey', { id: 'tk1', threadId: 't1', userId: U, encryptedKey: 'k', version: 1 });
        deps.revokeMembership = async () => { throw new Error('lock timeout'); };
        const error = await deleteAccount(U, { identity: 'required' }, deps).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AccountDeletionIncomplete);
        expect((error as AccountDeletionIncomplete).failedSteps).toEqual(['memberships']);
        expect(rows('threadKey').map((r) => r.userId)).toEqual([U]);
        expect(rows('user').map((u) => u.id).sort()).toEqual([OTHER, U].sort());
    });

    test.each(['delegations', 'calendars'])('étape externe « %s » en échec : ni User ni connexions effacés, tombstone gardée, AccountDeletionIncomplete', async (stepName) => {
        fake.seed('externalCalendarConnection', { id: 'cal1', userId: U, organizationId: 'o1', provider: 'GOOGLE' });
        if (stepName === 'delegations') deps.revokeDelegations = async () => { throw new Error('runtime'); };
        else deps.disconnectCalendar = async () => { throw new Error('google'); };
        const error = await deleteAccount(U, { identity: 'required' }, deps).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(AccountDeletionIncomplete);
        expect((error as AccountDeletionIncomplete).failedSteps).toEqual([stepName]);
        expect(rows('user').map((u) => u.id).sort()).toEqual([OTHER, U].sort());
        expect(rows('deletedSubject').map((r) => r.subjectHash)).toEqual([subjectHash(U)]);
    });

    test('restes sans clé étrangère : listes de membres, clés de salon, surcharges, clés IA, OAuth, rôles d’équipe, politiques', async () => {
        fake.seed('workSpace', { id: 'w', orgId: 'old', membersId: [U, OTHER] });
        fake.seed('category', { id: 'c', membersId: [U] });
        fake.seed('thread', { id: 't', membersId: [OTHER, U], writersId: [U] });
        fake.seed('threadKey', { id: 'k1', threadId: 't', userId: U });
        fake.seed('threadKey', { id: 'k2', threadId: 't', userId: OTHER, creatorId: U });
        fake.seed('aiConversationKey', { id: 'ck', sessionId: 's-other', userId: U });
        fake.seed('spacePermission', { workspaceId: 'w', userId: U });
        fake.seed('folderPermission', { folderId: 'f', userId: U });
        fake.seed('filePermission', { fileId: 'x', userId: U });
        fake.seed('filePermission', { fileId: 'x', userId: OTHER });
        fake.seed('externalCalendarOAuthState', { id: 'st', userId: U, organizationId: 'o' });
        fake.seed('adminGrant', { userId: U, grantedBy: OTHER });
        fake.seed('moderatorGrant', { userId: U, grantedBy: OTHER });
        fake.seed('aiFeaturePolicyMember', { orgId: 'o', feature: 'chat', userId: U });
        fake.seed('aiFeatureOptIn', { orgId: 'o', feature: 'chat', userId: U });
        // Mémoire de l'agent (L17-mem-api) : souvenirs et clés de la personne, dans toutes ses orgs ; ceux d'un autre restent.
        for (const org of ['o', 'o2']) {
            fake.seed('aiMemoryKey', { userId: U, orgId: org, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
            fake.seed('aiMemoryEntry', { id: `me-${org}`, userId: U, orgId: org, mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt: new Date() });
        }
        fake.seed('aiMemoryKey', { userId: OTHER, orgId: 'o', mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryEntry', { id: 'me-other', userId: OTHER, orgId: 'o', mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt: new Date() });

        await deleteAccount(U, { identity: 'required' }, deps);

        expect(rows('workSpace')[0]!.membersId).toEqual([OTHER]);
        expect(rows('category')[0]!.membersId).toEqual([]);
        expect(rows('thread')[0]).toMatchObject({ membersId: [OTHER], writersId: [] });
        // La copie de l'autre personne reste, avec son auteur (gardé : vérification de signature).
        expect(rows('threadKey').map((k) => [k.id, k.creatorId])).toEqual([['k2', U]]);
        for (const model of ['aiConversationKey', 'spacePermission', 'folderPermission', 'externalCalendarOAuthState', 'adminGrant', 'moderatorGrant', 'aiFeaturePolicyMember', 'aiFeatureOptIn']) {
            expect(rows(model), model).toEqual([]);
        }
        expect(rows('filePermission').map((p) => p.userId)).toEqual([OTHER]);
        expect(rows('aiMemoryEntry').map((m) => m.id)).toEqual(['me-other']);
        expect(rows('aiMemoryKey').map((m) => m.userId)).toEqual([OTHER]);
    });

    test('historique des tâches pseudonymisé, pas supprimé', async () => {
        fake.seed('taskEvent', { id: 'e1', taskId: 't', organizationId: 'o', type: 'ASSIGNED', actorId: U, targetUserId: OTHER });
        fake.seed('taskEvent', { id: 'e2', taskId: 't', organizationId: 'o', type: 'ASSIGNED', actorId: OTHER, targetUserId: U });
        await deleteAccount(U, { identity: 'required' }, deps);
        expect(rows('taskEvent').map((e) => [e.id, e.actorId, e.targetUserId])).toEqual([['e1', null, OTHER], ['e2', OTHER, null]]);
    });

    test('invitations à son adresse (champ chiffré : comparaison en mémoire, insensible à la casse), par pages', async () => {
        fake.seed('orgInvite', { id: 'i-mine', organizationId: 'o', creatorId: OTHER, code: 'a', email: ' gone@example.ORG ' });
        fake.seed('orgInvite', { id: 'i-other', organizationId: 'o', creatorId: OTHER, code: 'b', email: 'stays@example.org' });
        fake.seed('orgInvite', { id: 'i-link', organizationId: 'o', creatorId: U, code: 'c', email: null });
        const report = await deleteAccount(U, { identity: 'required' }, deps);
        expect(report.invitesDeleted).toBe(1);
        // Le lien créé par la personne part aussi (il porte son identifiant) : voir le test suivant.
        expect(rows('orgInvite').map((i) => i.id).sort()).toEqual(['i-other']);
    });

    test('messages de webhook : webhookCreatorId mis à null, message gardé ', async () => {
        fake.seed('message', { id: 'm-hook', webhookCreatorId: U, senderId: null });
        fake.seed('message', { id: 'm-other', webhookCreatorId: OTHER, senderId: null });
        await deleteAccount(U, { identity: 'required' }, deps);
        expect(rows('message').map((m) => [m.id, m.webhookCreatorId])).toEqual([['m-hook', null], ['m-other', OTHER]]);
    });

    test('suppression par un admin : identifiant inconnu de la base et de Keycloak refusé (pas de tombstone), connu d’un seul des deux accepté', async () => {
        expect(await accountKnown(deps, 'ghost')).toBe(false);
        expect(rows('deletedSubject')).toHaveLength(0);
        expect(await accountKnown(deps, U)).toBe(true);
        keycloak.add('kc-only');
        expect(await accountKnown(deps, 'kc-only')).toBe(true);
    });

    test('la route admin répond 404 avant d’écrire une tombstone', () => {
        const admin = readFileSync(new URL('../routes/admin.ts', import.meta.url), 'utf8');
        const route = admin.slice(admin.indexOf("router.delete('/users/:id'"));
        const known = route.indexOf('accountKnown(deps, userId)');
        expect(known).toBeGreaterThan(0);
        expect(route.indexOf('status(404)')).toBeGreaterThan(known);
        expect(route.indexOf('await deleteAccount(')).toBeGreaterThan(route.indexOf('status(404)'));
    });

    test('liens d’invitation créés par la personne (org et salon) supprimés, ceux des autres gardés', async () => {
        fake.seed('orgInvite', { id: 'oi-mine', organizationId: 'o', creatorId: U, code: 'm1', email: null });
        fake.seed('orgInvite', { id: 'oi-other', organizationId: 'o', creatorId: OTHER, code: 'm2', email: null });
        fake.seed('threadInvite', { id: 'ti-mine', threadId: 't', creatorId: U, code: 't1', expiresAt: new Date() });
        fake.seed('threadInvite', { id: 'ti-other', threadId: 't', creatorId: OTHER, code: 't2', expiresAt: new Date() });
        await deleteAccount(U, { identity: 'required' }, deps);
        expect(rows('orgInvite').map((i) => i.id)).toEqual(['oi-other']);
        expect(rows('threadInvite').map((i) => i.id)).toEqual(['ti-other']);
    });

    test('la fiche reste, anonymisée : auteur des contenus d’organisation, effacement marqué terminé', async () => {
        fake.seed('user', { id: 'u-full', email: 'full@example.org', name: 'Jeanne', pseudo: 'jj', avatarUrl: 'a', publicKey: 'pk', job: 'dev' });
        fake.seed('message', { id: 'm-org', senderId: 'u-full', threadId: 't' });
        fake.seed('storedFile', { id: 'f-org', ownerId: 'u-full', orgId: 'o', dmMessageId: null });
        await deleteAccount('u-full', { identity: 'required' }, deps);
        const card = rows('user').find((u) => u.id === 'u-full')!;
        expect(card).toMatchObject({ email: '', name: DELETED_USER_NAME, pseudo: null, avatarUrl: null, publicKey: null, job: null });
        expect(card.deletedAt).toEqual(fake.now());
        expect(card.erasedAt).toEqual(fake.now());
        expect(rows('message').map((m) => [m.id, m.senderId])).toEqual([['m-org', 'u-full']]);
        expect(rows('storedFile').map((f) => f.id)).toEqual(['f-org']);
    });

    test('données personnelles liées au compte supprimées, celles d’un autre gardées', async () => {
        for (const id of [U, OTHER]) {
            fake.seed('userDevice', { userId: id });
            fake.seed('notificationToken', { id: `nt-${id}`, userId: id });
            fake.seed('aiSessionKey', { userId: id });
            fake.seed('shareLinkRecipient', { linkId: 'l', userId: id });
            fake.seed('pinnedMessagesSeen', { userId: id, conversationKey: 'c' });
        }
        fake.seed('notification', { id: 'n-from-u', userId: OTHER, senderId: U });
        fake.seed('todoList', { creatorId: OTHER, assigneeId: U });
        fake.seed('supportTicket', { id: 'st-mine', creatorId: U, assigneeId: null });
        fake.seed('supportTicket', { id: 'st-assigned', creatorId: OTHER, assigneeId: U });
        await deleteAccount(U, { identity: 'required' }, deps);
        for (const model of ['userDevice', 'notificationToken', 'aiSessionKey', 'shareLinkRecipient', 'pinnedMessagesSeen']) {
            expect(rows(model).map((r) => r.userId), model).toEqual([OTHER]);
        }
        expect(rows('notification').map((n) => [n.id, n.senderId])).toEqual([['n-from-u', null]]);
        expect(rows('todoList')[0]!.assigneeId).toBeNull();
        expect(rows('supportTicket').map((t) => [t.id, t.assigneeId])).toEqual([['st-assigned', null]]);
    });

    test('liens de téléchargement créés : révoqués (tickets CDN compris), pas supprimés', async () => {
        fake.seed('shareLink', { id: 'l-mine', createdById: U, orgId: 'o' });
        fake.seed('shareLink', { id: 'l-old', createdById: U, orgId: 'o', revokedAt: new Date(0) });
        fake.seed('shareLink', { id: 'l-other', createdById: OTHER, orgId: 'o' });
        await deleteAccount(U, { identity: 'required' }, deps);
        expect(rows('shareLink').map((l) => [l.id, l.revokedAt])).toEqual([['l-mine', fake.now()], ['l-old', new Date(0)], ['l-other', null]]);
        expect(calls.filter((c) => c.startsWith('linkTickets:'))).toEqual(['linkTickets:l-mine']);
    });

    test('notes perso (messages à soi-même) et leurs pièces jointes supprimées ; les échanges avec un autre membre restent', async () => {
        fake.seed('dMMessage', { id: 'dm-self', senderId: U, recipientId: U });
        fake.seed('dMMessage', { id: 'dm-sent', senderId: U, recipientId: OTHER });
        fake.seed('dMMessage', { id: 'dm-received', senderId: OTHER, recipientId: U });
        fake.seed('storedFile', { id: 'f-self', ownerId: U, dmMessageId: 'dm-self' });
        fake.seed('storedFile', { id: 'f-sent', ownerId: U, dmMessageId: 'dm-sent' });
        await deleteAccount(U, { identity: 'required' }, deps);
        expect(rows('dMMessage').map((m) => m.id).sort()).toEqual(['dm-received', 'dm-sent']);
        expect(rows('storedFile').map((f) => f.id)).toEqual(['f-sent']);
        expect(calls).toContain('file:f-self');
    });

    test('pagination des invitations : 1 200 lignes, toutes parcourues', async () => {
        for (let i = 0; i < 1200; i++) {
            fake.seed('orgInvite', { id: `i${String(i).padStart(5, '0')}`, organizationId: 'o', creatorId: OTHER, code: `c${i}`, email: i % 400 === 399 ? 'gone@example.org' : `x${i}@example.org` });
        }
        expect(await deleteInvitesForEmail(fake.asDb(), 'gone@example.org')).toBe(3);
        expect(rows('orgInvite')).toHaveLength(1197);
    });
});

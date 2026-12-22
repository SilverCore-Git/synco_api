import { beforeEach, describe, expect, test } from 'bun:test';
import type { PermissionResult } from '@/utils/getPermission.js';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { createThread, type CreateThreadBody, type ThreadCreationDeps } from './threadCreationService.js';

// Création de salon (logique extraite de routes/threads.ts) — sans base. Les statuts et messages
// attendus ci-dessous sont ceux des deux routes historiques POST /api/threads/org/:orgId et
// /space/:spaceId : ce fichier est le test de non-régression de l'extraction (les tests avec base
// de src/security/*.db.test.ts rejouent les mêmes routes en recette).

const ORG = 'org-1';
const OTHER_ORG = 'org-2';
const SPACE = 'space-1';
const OWNER = 'u-owner';
const MEMBER = 'u-member';
const GUEST = 'u-guest';
const OUTSIDER = 'u-outsider';

let fake: FakeDb;
let emitted: Array<{ rooms: string[]; payload: unknown }>;
let deps: ThreadCreationDeps;
let orgCategory: string;
let spaceCategory: string;

const perms: Record<string, Record<string, boolean>> = {
    [OWNER]: { THREAD_CREATE: true, THREAD_CREATE_PRIVATE: true },
    [MEMBER]: { THREAD_CREATE: true, THREAD_CREATE_PRIVATE: false },
    [GUEST]: { THREAD_CREATE: false },
};

beforeEach(() => {
    fake = new FakeDb();
    emitted = [];
    fake.seed('organization', { id: ORG, ownerId: OWNER });
    fake.seed('organization', { id: OTHER_ORG, ownerId: OUTSIDER });
    for (const u of [OWNER, MEMBER, GUEST]) fake.seed('orgMember', { organizationId: ORG, userId: u, role: 'MEMBER' });
    fake.seed('orgMember', { organizationId: OTHER_ORG, userId: OUTSIDER, role: 'OWNER' });
    fake.seed('workSpace', { id: SPACE, orgId: ORG, membersId: [OWNER] });
    orgCategory = String(fake.seed('category', { organizationId: ORG }).id);
    spaceCategory = String(fake.seed('category', { workspaceId: SPACE }).id);
    const permOf = (userId: string, orgId: string): PermissionResult | null => {
        const member = fake.rows('orgMember').some((m) => m.userId === userId && m.organizationId === orgId);
        if (!member) return null;
        return { role: 'MEMBER', isOwner: userId === OWNER, canWrite: true, isTargetOwner: false, permissions: (perms[userId] ?? {}) as PermissionResult['permissions'] };
    };
    deps = {
        db: async () => fake.asDb(),
        async getPermission(userId, target) {
            const orgId = target.orgId ?? String(fake.rows('workSpace').find((s) => s.id === target.spaceId)?.orgId ?? '');
            return permOf(userId, orgId);
        },
        async isSpaceMember(userId, spaceId, perm) {
            if (perm.isOwner) return true;
            return ((fake.rows('workSpace').find((s) => s.id === spaceId)?.membersId as string[]) ?? []).includes(userId);
        },
        async emit(rooms, payload) {
            emitted.push({ rooms, payload });
        },
    };
});

const body = (extra: Partial<CreateThreadBody> = {}): CreateThreadBody => ({
    name: 'Général', type: 'text', index: 0, categoryId: orgCategory, ...extra,
});
const asUser = (userId: string) => ({ userId, keyCreatorId: userId });

describe('POST /api/threads/org/:orgId (logique inchangée)', () => {
    test('org inconnue → 404 Organization not found', async () => {
        expect(await createThread(asUser(OWNER), { kind: 'org', orgId: 'nope' }, body(), deps))
            .toEqual({ ok: false, status: 404, error: 'Organization not found' });
    });

    test('sans THREAD_CREATE, ou hors org → 403', async () => {
        const forbidden = { ok: false as const, status: 403, error: 'Forbidden: you cannot create threads in this organization' };
        expect(await createThread(asUser(GUEST), { kind: 'org', orgId: ORG }, body(), deps)).toEqual(forbidden);
        expect(await createThread(asUser(OUTSIDER), { kind: 'org', orgId: ORG }, body(), deps)).toEqual(forbidden);
    });

    test('privé sans THREAD_CREATE_PRIVATE → 403', async () => {
        expect(await createThread(asUser(MEMBER), { kind: 'org', orgId: ORG }, body({ isPrivate: true }), deps))
            .toEqual({ ok: false, status: 403, error: 'Vous ne pouvez pas créer de thread privé ici' });
    });

    test("catégorie d'un espace (pas de l'org) → 404", async () => {
        expect(await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body({ categoryId: spaceCategory }), deps))
            .toEqual({ ok: false, status: 404, error: 'Category not found in this organization' });
    });

    test("membre ou destinataire de clé hors de l'org → 400", async () => {
        expect(await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body({ isPrivate: true, accessMembersId: [OUTSIDER] }), deps))
            .toEqual({ ok: false, status: 400, error: "Un ou plusieurs membres ne font pas partie de l'organisation" });
        expect(await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body({ isPrivate: true, accessMembersId: [MEMBER], keys: [{ userId: OUTSIDER, encryptedKey: 'k' }] }), deps))
            .toEqual({ ok: false, status: 400, error: 'Un ou plusieurs destinataires de clé ne sont pas membres' });
        expect(fake.rows('thread')).toHaveLength(0);
    });

    test('succès : membres = destinataires des clés + appelant, clés signées au nom de l’appelant, thread:created sur l’org', async () => {
        const r = await createThread(asUser(MEMBER), { kind: 'org', orgId: ORG }, body({
            keys: [{ userId: OWNER, encryptedKey: 'k-owner' }], commitment: 'c', signature: 's', writersId: [OWNER],
        }), deps);
        expect(r.ok).toBe(true);
        if (!r.ok) return;
        expect(r.data.orgId).toBe(ORG);
        expect(r.data.thread).toMatchObject({
            name: 'Général', type: 'text', index: 0, categoryId: orgCategory, ownerId: MEMBER, membersId: [OWNER, MEMBER],
            isReadOnly: false, isPrivate: false, writersId: [OWNER], workspaceId: undefined,
        });
        expect(fake.rows('thread')[0]).toMatchObject({ organizationId: ORG, workspaceId: null });
        expect(fake.rows('threadKey').map((k) => [k.threadId, k.userId, k.encryptedKey, k.creatorId, k.commitment, k.signature]))
            .toEqual([[r.data.thread.id, OWNER, 'k-owner', MEMBER, 'c', 's']]);
        expect(emitted).toEqual([{ rooms: [`org:${ORG}`], payload: { orgId: ORG, thread: r.data.thread } }]);
    });

    test('salon privé : membres = accessMembersId + appelant, évènement par membre ; sans clés, aucune ThreadKey', async () => {
        const r = await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body({ isPrivate: true, accessMembersId: [MEMBER] }), deps);
        expect(r.ok && r.data.thread.membersId).toEqual([MEMBER, OWNER]);
        expect(emitted[0].rooms).toEqual([`user:${MEMBER}`, `user:${OWNER}`]);
        expect(fake.rows('threadKey')).toHaveLength(0);
    });
});

describe('POST /api/threads/space/:spaceId (logique inchangée)', () => {
    const sbody = (extra: Partial<CreateThreadBody> = {}) => body({ categoryId: spaceCategory, ...extra });

    test('espace inconnu → 404 ; sans THREAD_CREATE → 403 ; privé interdit → 403', async () => {
        expect(await createThread(asUser(OWNER), { kind: 'space', spaceId: 'nope' }, sbody(), deps))
            .toEqual({ ok: false, status: 404, error: 'WorkSpace not found' });
        expect(await createThread(asUser(GUEST), { kind: 'space', spaceId: SPACE }, sbody(), deps))
            .toEqual({ ok: false, status: 403, error: 'Forbidden: you cannot create threads in this space' });
        expect(await createThread(asUser(MEMBER), { kind: 'space', spaceId: SPACE }, sbody({ isPrivate: true }), deps))
            .toEqual({ ok: false, status: 403, error: 'Vous ne pouvez pas créer de thread privé dans ce space' });
    });

    test("membre de l'org mais pas de l'espace → 403 (audit QA12)", async () => {
        expect(await createThread(asUser(MEMBER), { kind: 'space', spaceId: SPACE }, sbody(), deps))
            .toEqual({ ok: false, status: 403, error: "Unauthorized: vous n'êtes pas membre de cet espace" });
    });

    test("catégorie de l'org (pas de l'espace) → 404", async () => {
        expect(await createThread(asUser(OWNER), { kind: 'space', spaceId: SPACE }, sbody({ categoryId: orgCategory }), deps))
            .toEqual({ ok: false, status: 404, error: 'Category not found in this space' });
    });

    test("succès : salon de l'espace, évènement sur l'org de l'espace", async () => {
        const r = await createThread(asUser(OWNER), { kind: 'space', spaceId: SPACE }, sbody(), deps);
        expect(r.ok && r.data).toMatchObject({ orgId: ORG, thread: { workspaceId: SPACE, membersId: [OWNER], ownerId: OWNER } });
        expect(fake.rows('thread')[0]).toMatchObject({ workspaceId: SPACE, organizationId: null });
        expect(emitted[0].rooms).toEqual([`org:${ORG}`]);
    });
});

describe('créateur des clés (runtime, 03 §10)', () => {
    test('keyCreatorId distinct de l’utilisateur : propriétaire = utilisateur, creatorId = rt1:<délégation>', async () => {
        const r = await createThread({ userId: OWNER, keyCreatorId: 'rt1:deleg-1' }, { kind: 'org', orgId: ORG }, body({
            keys: [{ userId: OWNER, encryptedKey: 'a' }, { userId: MEMBER, encryptedKey: 'b' }],
        }), deps);
        expect(r.ok && r.data.thread.ownerId).toBe(OWNER);
        expect(fake.rows('threadKey').map((k) => k.creatorId)).toEqual(['rt1:deleg-1', 'rt1:deleg-1']);
    });
});

describe('E2EE v5 (D19) : identifiant de salon tiré par le client', () => {
    const ID = '0b5e6a1c-7d2f-4c39-9e1a-3f2b8c4d5e6f';

    test('le salon prend l\'identifiant fourni', async () => {
        const res = await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body({ id: ID }), deps);
        expect(res.ok).toBe(true);
        if (res.ok) expect(res.data.thread.id).toBe(ID);
        expect(fake.rows('thread').map((t) => t.id)).toContain(ID);
    });

    test('identifiant déjà pris → 409, aucun second salon', async () => {
        expect((await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body({ id: ID }), deps)).ok).toBe(true);
        expect(await createThread(asUser(MEMBER), { kind: 'org', orgId: ORG }, body({ id: ID }), deps))
            .toEqual({ ok: false, status: 409, error: 'Identifiant de salon déjà utilisé' });
        expect(fake.rows('thread').filter((t) => t.id === ID)).toHaveLength(1);
    });

    test('sans identifiant : tiré par le serveur, comme avant', async () => {
        const res = await createThread(asUser(OWNER), { kind: 'org', orgId: ORG }, body(), deps);
        expect(res.ok).toBe(true);
        if (res.ok) expect(res.data.thread.id).not.toBe(ID);
    });
});

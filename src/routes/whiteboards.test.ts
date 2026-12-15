import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { WHITEBOARD_MAX_BOARDS, WHITEBOARD_PAGE_SIZE } from '@/services/whiteboards/whiteboardContract.js';
import { deleteWhiteboardsOf, deleteWhiteboardsOfUser } from '@/services/whiteboards/whiteboardLifecycle.js';
import { createWhiteboardsRouter } from './whiteboards.js';

// Tableaux blancs personnels sur la base en mémoire (les tables n'existent qu'après `prisma db push`).

const U = 'user-u';
const V = 'user-v';
const O1 = 'org-1';
const O2 = 'org-2';
const B1 = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d';
const B2 = '2b3c4d5e-6f7a-4b2c-9d3e-4f5a6b7c8d9e';
const B3 = '3c4d5e6f-7a8b-4c3d-8e4f-5a6b7c8d9e0f';
const gcm = (n = 40) => `gcm1:${'A'.repeat(n)}`;

let fake: FakeDb;
let server: TestServer;
const url = (p: string, org = O1) => `${server.url}/api/orgs/${org}/whiteboards${p}`;
const asU = { 'x-test-user': U };
const asV = { 'x-test-user': V };
const keyBody = (o: Record<string, unknown> = {}) => ({ wkVersion: 1, encryptedKey: 'A'.repeat(344), ...o });
const boardBody = (o: Record<string, unknown> = {}) => ({ id: B1, wkVersion: 1, title: gcm(), scene: gcm(80), ...o });
const boards = (): Row[] => fake.rows('whiteboard');

beforeEach(async () => {
    fake = new FakeDb();
    for (const o of [O1, O2]) fake.seed('organization', { id: o, ownerId: V });
    for (const [org, user] of [[O1, U], [O1, V], [O2, U]] as const) fake.seed('orgMember', { organizationId: org, userId: user, role: 'MEMBER' });
    server = await startUserApp([['/api/orgs/:orgId/whiteboards', createWhiteboardsRouter(makeTestDeps(fake).deps)]]);
});
afterEach(async () => {
    await server.close();
});

async function withKey(user = asU, org = O1) {
    expect((await call(url('/key', org), 'POST', user, keyBody())).status).toBe(201);
}

describe('garde et clé', () => {
    test('non-membre ou sans jeton : 403, rien n\'est lu', async () => {
        expect((await call(url('/', O2), 'GET', asV)).status).toBe(403);
        expect((await call(url('/'), 'GET', {})).status).toBe(403);
    });

    test('GET /key : 404 key_missing puis la clé créée ; une seconde v1 : 409 key_exists ; un saut de version : 409 key_stale', async () => {
        expect(await call(url('/key'), 'GET', asU)).toEqual({ status: 404, body: { error: 'key_missing' } });
        await withKey();
        expect(await call(url('/key'), 'GET', asU)).toEqual({ status: 200, body: { wkVersion: 1, encryptedKey: 'A'.repeat(344) } });
        expect((await call(url('/key'), 'POST', asU, keyBody())).body).toEqual({ error: 'key_exists' });
        expect((await call(url('/key'), 'POST', asU, keyBody({ wkVersion: 3 }))).body).toEqual({ error: 'key_stale' });
        // La clé d'un autre membre de la même org n'est pas la sienne.
        expect((await call(url('/key'), 'GET', asV)).status).toBe(404);
    });

    test('corps invalide ou champ en trop : 400', async () => {
        expect((await call(url('/key'), 'POST', asU, keyBody({ extra: 1 }))).status).toBe(400);
        expect((await call(url('/key'), 'POST', asU, keyBody({ encryptedKey: 'court' }))).status).toBe(400);
    });
});

describe('tableaux', () => {
    test('création, lecture, liste sans la scène ; l\'autre membre ne voit rien', async () => {
        await withKey();
        const created = await call(url('/'), 'POST', asU, boardBody());
        expect(created.status).toBe(201);
        expect((created.body as Row).revision).toBe(1);
        expect((created.body as Row).scene).toBeUndefined();
        const got = await call(url(`/${B1}`), 'GET', asU);
        expect((got.body as Row).scene).toBe(gcm(80));
        const list = (await call(url('/'), 'GET', asU)).body as { boards: Row[]; next: null };
        expect(list.boards.map((b) => b.id)).toEqual([B1]);
        expect(list.boards[0]!.scene).toBeUndefined();
        expect(list.boards[0]!.sceneBytes).toBe(gcm(80).length);
        expect(((await call(url('/'), 'GET', asV)).body as { boards: Row[] }).boards).toEqual([]);
        expect((await call(url(`/${B1}`), 'GET', asV)).status).toBe(404);
        expect((await call(url(`/${B1}`, O2), 'GET', asU)).status).toBe(404);
    });

    test('sans clé ou version de clé fausse : 409 key_stale ; même id : 409 board_exists ; pas un gcm1 ou pas un UUID v4 : 400', async () => {
        expect((await call(url('/'), 'POST', asU, boardBody())).body).toEqual({ error: 'key_stale' });
        await withKey();
        expect((await call(url('/'), 'POST', asU, boardBody({ wkVersion: 2 }))).body).toEqual({ error: 'key_stale' });
        expect((await call(url('/'), 'POST', asU, boardBody())).status).toBe(201);
        expect((await call(url('/'), 'POST', asU, boardBody())).body).toEqual({ error: 'board_exists' });
        expect((await call(url('/'), 'POST', asU, boardBody({ id: B2, scene: '{"elements":[]}' }))).status).toBe(400);
        expect((await call(url('/'), 'POST', asU, boardBody({ id: 'pas-un-uuid' }))).status).toBe(400);
    });

    test('PUT : révision attendue, sinon 409 board_changed avec la révision courante', async () => {
        await withKey();
        await call(url('/'), 'POST', asU, boardBody());
        const first = await call(url(`/${B1}`), 'PUT', asU, { wkVersion: 1, scene: gcm(120), expectedRevision: 1 });
        expect(first.status).toBe(200);
        expect((first.body as Row).revision).toBe(2);
        // Une seconde fenêtre restée sur la révision 1
        expect(await call(url(`/${B1}`), 'PUT', asU, { wkVersion: 1, scene: gcm(44), expectedRevision: 1 }))
            .toEqual({ status: 409, body: { error: 'board_changed', revision: 2 } });
        expect(boards()[0]!.scene).toBe(gcm(120));
        expect(boards()[0]!.sceneBytes).toBe(gcm(120).length);
        // Le tableau d'un autre : 404, jamais de fuite de révision
        expect((await call(url(`/${B1}`), 'PUT', asV, { wkVersion: 1, scene: gcm(), expectedRevision: 2 })).status).toBe(409);
        await call(url('/key'), 'POST', asV, keyBody());
        expect(await call(url(`/${B1}`), 'PUT', asV, { wkVersion: 1, scene: gcm(), expectedRevision: 2 }))
            .toEqual({ status: 404, body: { error: 'not_found' } });
    });

    test('PATCH renomme sans toucher la révision ; DELETE ne touche que le sien', async () => {
        await withKey();
        await call(url('/'), 'POST', asU, boardBody());
        expect((await call(url(`/${B1}`), 'PATCH', asU, { wkVersion: 1, title: gcm(48) })).status).toBe(200);
        expect(boards()[0]!.title).toBe(gcm(48));
        expect(boards()[0]!.revision).toBe(1);
        expect((await call(url(`/${B1}`), 'DELETE', asV)).status).toBe(204);
        expect(boards()).toHaveLength(1);
        expect((await call(url(`/${B1}`), 'DELETE', asU)).status).toBe(204);
        expect(boards()).toHaveLength(0);
    });

    test(`${WHITEBOARD_MAX_BOARDS} tableaux au plus par org : le suivant est refusé (409 too_many_boards)`, async () => {
        await withKey();
        for (let i = 0; i < WHITEBOARD_MAX_BOARDS; i++) {
            fake.seed('whiteboard', { id: `seed-${i}`, userId: U, orgId: O1, wkVersion: 1, title: gcm(), scene: gcm(), sceneBytes: 45, revision: 1 });
        }
        expect((await call(url('/'), 'POST', asU, boardBody())).body).toEqual({ error: 'too_many_boards' });
    });

    test('liste paginée par updatedAt décroissant, curseur stable', async () => {
        await withKey();
        const t0 = fake.now().getTime();
        const n = WHITEBOARD_PAGE_SIZE + 3;
        for (let i = 0; i < n; i++) {
            const id = `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
            fake.seed('whiteboard', { id, userId: U, orgId: O1, wkVersion: 1, title: gcm(), scene: gcm(), sceneBytes: 45, revision: 1, createdAt: new Date(t0), updatedAt: new Date(t0 - i * 1000) });
        }
        const page1 = (await call(url('/'), 'GET', asU)).body as { boards: Row[]; next: string };
        expect(page1.boards).toHaveLength(WHITEBOARD_PAGE_SIZE);
        expect(page1.next).toBeString();
        const page2 = (await call(url(`/?cursor=${encodeURIComponent(page1.next)}`), 'GET', asU)).body as { boards: Row[]; next: null };
        expect(page2.boards).toHaveLength(3);
        expect(page2.next).toBeNull();
        expect(new Set([...page1.boards, ...page2.boards].map((b) => b.id)).size).toBe(n);
        expect((await call(url('/?cursor=n%27importe'), 'GET', asU)).status).toBe(400);
    });
});

describe('cycle de vie', () => {
    test('départ de l\'org : ses tableaux et sa clé dans CETTE org seulement ; compte supprimé : partout', async () => {
        await withKey();
        await withKey(asU, O2);
        await withKey(asV);
        await call(url('/'), 'POST', asU, boardBody());
        await call(url('/', O2), 'POST', asU, boardBody({ id: B2 }));
        await call(url('/'), 'POST', asV, boardBody({ id: B3 }));
        const db = fake.asDb();
        await deleteWhiteboardsOf(db, O1, U);
        expect(boards().map((b) => `${b.userId}/${b.orgId}`).sort()).toEqual([`${U}/${O2}`, `${V}/${O1}`]);
        expect(fake.rows('whiteboardKey')).toHaveLength(2);
        await deleteWhiteboardsOfUser(db, U);
        expect(boards().map((b) => b.userId)).toEqual([V]);
        expect(fake.rows('whiteboardKey').map((k) => k.userId)).toEqual([V]);
    });
});

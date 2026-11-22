import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { allowAutonomy, call, makeTestDeps, startChannelApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { runtimeChannelLogPath } from '@/services/aiRuntime/runtimeHttpPolicy.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// PC31 (L03f) : GET /e2ee/threads/envelope-resets, route S seule. Chaque refus vient de la logique de la
// route (second verrou permissif des tests).

let fake: FakeDb;
let server: TestServer;
const DAY = 86_400_000;
const DA = 'deleg-a';
const DB_ = 'deleg-b';
const R1H = { 'x-test-runtime': W.R1, 'x-test-org': W.O1 };

interface Item { threadId: string; userId: string; delegationId: string; resetAt: string }
interface Page { items: Item[]; nextCursor: string | null }

const url = (q = '') => `${server.url}/api/runtime/v1/e2ee/threads/envelope-resets${q}`;
const get = async (q = '', headers: Record<string, string> = R1H) => call(url(q), 'GET', headers);
const items = async (q = ''): Promise<Item[]> => ((await get(q)).body as Page).items;

function delegation(id: string, userId: string, runtimeId: string, orgId: string, extra: Record<string, unknown> = {}): void {
    fake.seed('aiRuntimeDelegation', { mandateVersion: 2, mode: 'auto',
        id, userId, orgId, runtimeId, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY), wrap: 'srd1.x',
        mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${userId}:${runtimeId}`, ...extra,
    });
}

/** Salon créé par un runtime : une ThreadKey par membre, `rt1:<délégation>`, enveloppe retirée à `resetAt`. */
function resetThread(threadId: string, creator: string, opts: { resetAt?: Date | null; commitment?: string | null; signature?: string | null; org?: string } = {}): void {
    fake.seed('thread', { id: threadId, organizationId: opts.org ?? W.O1, membersId: [] });
    for (const userId of [W.A, W.B]) {
        fake.seed('threadKey', {
            threadId, userId, encryptedKey: 'k', creatorId: `rt1:${creator}`,
            commitment: opts.commitment ?? null, signature: opts.signature ?? null,
            envelopeResetAt: opts.resetAt === undefined ? fake.now() : opts.resetAt,
        });
    }
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    delegation(DA, W.A, W.R1, W.O1);
    delegation(DB_, W.B, W.R1, W.O1);
    const t = makeTestDeps(fake, { featurePolicy: allowAutonomy });
    server = await startChannelApp([createRuntimeE2eeRouter(t.deps)]);
});
afterEach(async () => {
    await server.close();
});

describe('GET /e2ee/threads/envelope-resets', () => {
    test('chemin nominal : une paire par (salon, délégant), délégation active à signer, rien d’autre', async () => {
        resetThread('t-a', DA);
        const r = await get();
        expect(r).toEqual({ status: 200, body: { items: [{ threadId: 't-a', userId: W.A, delegationId: DA, resetAt: fake.now().toISOString() }], nextCursor: null } });
        expect(Object.keys((r.body as Page).items[0]).sort()).toEqual(['delegationId', 'resetAt', 'threadId', 'userId']);
    });

    test('délégation créatrice remplacée : le delegationId servi est la délégation ACTIVE', async () => {
        resetThread('t-a', DA);
        Object.assign(fake.rows('aiRuntimeDelegation').find((d) => d.id === DA)!, { status: 'superseded', activeKey: null });
        delegation('deleg-a-2', W.A, W.R1, W.O1);
        expect((await items()).map((i) => [i.threadId, i.delegationId])).toEqual([['t-a', 'deleg-a-2']]);
    });

    test('ordre stable (resetAt, threadId) et pagination par curseur opaque', async () => {
        const t0 = fake.now().getTime();
        resetThread('t-c', DA, { resetAt: new Date(t0) });
        resetThread('t-b', DA, { resetAt: new Date(t0 + 1000) });
        resetThread('t-a', DA, { resetAt: new Date(t0 + 1000) });
        resetThread('t-d', DB_, { resetAt: new Date(t0 + 2000) });
        const all = await items();
        expect(all.map((i) => i.threadId)).toEqual(['t-c', 't-a', 't-b', 't-d']);
        const p1 = (await get('?limit=3')).body as Page;
        expect(p1.items.map((i) => i.threadId)).toEqual(['t-c', 't-a', 't-b']);
        expect(typeof p1.nextCursor).toBe('string');
        const p2 = (await get(`?limit=3&cursor=${p1.nextCursor}`)).body as Page;
        expect(p2).toEqual({ items: [all[3]], nextCursor: null });
        // Page exacte : pas de curseur quand il ne reste rien.
        expect(((await get('?limit=4')).body as Page).nextCursor).toBeNull();
    });

    test('limit : 1 à 500, curseur illisible refusé', async () => {
        for (const q of ['?limit=0', '?limit=501', '?limit=x', '?cursor=%%%', '?cursor=e30', '?extra=1']) {
            expect((await get(q)).status).toBe(400);
        }
        expect((await get('?limit=500')).status).toBe(200);
    });

    test('rien pour un autre runtime ni une autre org', async () => {
        resetThread('t-a', DA);
        delegation('deleg-c', W.C, W.R2, W.O2);
        resetThread('t-o2', 'deleg-c', { org: W.O2 });
        const other = { 'x-test-runtime': W.R2, 'x-test-org': W.O2 };
        expect(((await get('', other)).body as Page).items.map((i) => i.threadId)).toEqual(['t-o2']);
        expect((await items()).map((i) => i.threadId)).toEqual(['t-a']);
        // Mutation : délégation de R1 mais salon d'une autre org → exclu.
        resetThread('t-x', DA, { org: W.O2 });
        expect((await items()).map((i) => i.threadId)).toEqual(['t-a']);
        // Délégation de R1 enregistrée dans une autre org → exclue.
        delegation('deleg-foreign', W.A, W.R1, W.O2, { activeKey: null });
        resetThread('t-y', 'deleg-foreign');
        expect((await items()).map((i) => i.threadId)).toEqual(['t-a']);
        // Autre runtime de la MÊME org : sa délégation et son salon restent invisibles pour R1.
        const R3 = '33333333-4444-4555-8666-777777777777';
        fake.seed('aiRuntime', { id: R3, orgId: W.O1, status: 'active' });
        delegation('deleg-a-r3', W.A, R3, W.O1);
        resetThread('t-r3', 'deleg-a-r3');
        expect((await items()).map((i) => i.threadId)).toEqual(['t-a']);
        expect(((await get('', { 'x-test-runtime': R3, 'x-test-org': W.O1 })).body as Page).items.map((i) => [i.threadId, i.delegationId])).toEqual([['t-r3', 'deleg-a-r3']]);
        // Même runtime, appelant d'une autre org : rien.
        expect(((await get('', { 'x-test-runtime': W.R1, 'x-test-org': W.O2 })).body as Page).items).toEqual([]);
    });

    test('enveloppe déjà reposée, ou jamais réinitialisée : rien', async () => {
        resetThread('t-posed', DA, { commitment: 'c', signature: 's' });
        resetThread('t-sig', DA, { signature: 's' });
        resetThread('t-never', DA, { resetAt: null });
        fake.seed('thread', { id: 't-member', organizationId: W.O1, membersId: [] });
        fake.seed('threadKey', { threadId: 't-member', userId: W.A, encryptedKey: 'k', envelopeResetAt: fake.now() }); // pas rt1
        expect(await items()).toEqual([]);
    });

    test('sans délégation active (révoquée, expirée) ou runtime désappairé : rien', async () => {
        resetThread('t-a', DA);
        const d = fake.rows('aiRuntimeDelegation').find((x) => x.id === DA)!;
        Object.assign(d, { status: 'revoked', activeKey: null });
        expect(await items()).toEqual([]);
        Object.assign(d, { status: 'active', activeKey: `${W.A}:${W.R1}`, expiresAt: new Date(fake.now().getTime() - 1) });
        expect(await items()).toEqual([]);
        Object.assign(d, { expiresAt: new Date(fake.now().getTime() + DAY) });
        expect((await items()).length).toBe(1);
        fake.rows('aiRuntime').find((r) => r.id === W.R1)!.status = 'revoked';
        expect(await items()).toEqual([]);
    });

    test('utilisateur banni ou sans accès au salon : rien', async () => {
        resetThread('t-a', DA);
        resetThread('t-b', DB_);
        expect((await items()).length).toBe(2);
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = fake.now();
        expect((await items()).map((i) => i.userId)).toEqual([W.B]);
        fake.rows('user').find((u) => u.id === W.A)!.bannedAt = null;
        Object.assign(fake.rows('thread').find((t) => t.id === 't-b')!, { isPrivate: true, membersId: [W.A] });
        expect((await items()).map((i) => i.threadId)).toEqual(['t-a']);
    });

    test('budget de paires examinées : page incomplète + curseur non nul, le parcours finit par servir les éligibles', async () => {
        const t0 = fake.now().getTime();
        // 5 paires inéligibles (salon d'une autre org) AVANT une éligible : limit=1 → budget de 4 paires.
        for (let i = 1; i <= 5; i++) resetThread(`t-x${i}`, DA, { org: W.O2, resetAt: new Date(t0 + i) });
        resetThread('t-ok', DA, { resetAt: new Date(t0 + 100) });
        const p1 = (await get('?limit=1')).body as Page;
        expect(p1.items).toEqual([]);
        expect(p1.nextCursor).not.toBeNull();
        const seen: string[] = [];
        let cursor: string | null = p1.nextCursor;
        for (let n = 0; cursor && n < 10; n++) {
            const page = (await get(`?limit=1&cursor=${cursor}`)).body as Page;
            seen.push(...page.items.map((i) => i.threadId));
            cursor = page.nextCursor;
        }
        expect(seen).toEqual(['t-ok']);
        expect(cursor).toBeNull();
    });

    test('curseur forgé : reste dans le périmètre du runtime', async () => {
        resetThread('t-a', DA);
        delegation('deleg-c', W.C, W.R2, W.O2);
        resetThread('t-o2', 'deleg-c', { org: W.O2 });
        const forge = (c: object) => Buffer.from(JSON.stringify(c)).toString('base64url');
        expect((await items(`?cursor=${forge({ t: -1e15, th: '', u: '' })}`)).map((i) => i.threadId)).toEqual(['t-a']);
        expect((await items(`?cursor=${forge({ t: 1e300, th: 'z', u: 'z' })}`))).toEqual([]);
        expect((await items(`?cursor=${forge({ t: fake.now().getTime(), th: 'inconnu', u: 'x' })}`)).map((i) => i.threadId)).toEqual(['t-a']);
        expect((await items(`?cursor=${forge({ t: -1e15, th: 't-o2', u: W.C })}`)).map((i) => i.threadId)).toEqual(['t-a']);
    });

    test('une autre clé réinitialisée du même délégant porte déjà une enveloppe : paire non servie (envelope_exists)', async () => {
        resetThread('t-a', DA);
        resetThread('t-b', DA);
        delegation('deleg-a-old', W.A, W.R1, W.O1, { status: 'superseded', activeKey: null });
        fake.seed('threadKey', { threadId: 't-a', userId: W.C, encryptedKey: 'k', creatorId: 'rt1:deleg-a-old', commitment: 'c', signature: 's', envelopeResetAt: fake.now() });
        expect((await items()).map((i) => i.threadId)).toEqual(['t-b']);
    });

    test('refus sans signature du runtime (S) ; segment statique non masqué dans les journaux', async () => {
        resetThread('t-a', DA);
        expect(await get('', {})).toEqual({ status: 401, body: { error: 'rt_sig_missing' } });
        expect(runtimeChannelLogPath('/api/runtime/v1/e2ee/threads/envelope-resets?limit=5')).toBe('/api/runtime/v1/e2ee/threads/envelope-resets');
    });
});

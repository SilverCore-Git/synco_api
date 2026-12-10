import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer, type Recorded } from '@/services/aiRuntime/conversationTestApp.js';
import { MEMORY_MAX_ENTRIES, MEMORY_RETENTION_MS } from '@/services/ai/memory/memoryContract.js';
import { memoryEnvelopeBytes } from '@/services/ai/memory/memoryEnvelope.js';
import { createAiMemoryRouter } from './aiMemory.js';
import { deleteMemoryOf } from '@/services/ai/memory/memoryLifecycle.js';

// Mémoire de l'agent, routes utilisateur (07 §12, 15 §4) sur la base en mémoire, avec les identités de `memory-envelope.json`.
// Sur la FakeDb : les tables `ai_memory_keys` et `ai_memory_entries` n'existent pas encore en base (prisma db push).

const vectors = JSON.parse(readFileSync(new URL('../services/ai/memory/vectors/memory-envelope.json', import.meta.url), 'utf8')) as {
    keys: { userId: string; otherUserId: string; orgId: string; otherOrgId: string; ownerSignKey: string; otherSignKey: string };
    memoryKey: { commitment: string; signature: string };
    entry: { entryId: string; value: string; plainCanonical: string };
};
const { userId: U, otherUserId: V, orgId: O1, otherOrgId: O2 } = vectors.keys;
const LEN = Buffer.byteLength(vectors.entry.plainCanonical, 'utf8');
const ENTRY = vectors.entry.entryId;
const ENTRY2 = '4b5c6d7e-8f9a-4b2c-8d3e-4f5a6b7c8d9e';
const DAY = 86_400_000;

let fake: FakeDb;
let rec: Recorded;
let server: TestServer;
let allow = true;

const url = (p: string, org = O1) => `${server.url}/api/orgs/${org}/ai/memory${p}`;
const asU = { 'x-test-user': U };
const asV = { 'x-test-user': V };
const keyBody = (o: Record<string, unknown> = {}) => ({
    mkVersion: 1, encryptedKey: 'A'.repeat(344), commitment: vectors.memoryKey.commitment, signature: vectors.memoryKey.signature, ...o,
});
const entryBody = (o: Record<string, unknown> = {}) => ({ mkVersion: 1, content: vectors.entry.value, length: LEN, ...o });
/** Enveloppe signée avec la clé de test de `key-rotation.json` (scalaire 0x46 × 32), pour une version autre que la 1. */
async function signedEnvelope(version: number, orgId = O1, userId = U) {
    const pub = JSON.parse(vectors.keys.ownerSignKey) as Record<string, string>;
    const d = Buffer.alloc(32, 0x46).toString('base64url');
    const key = await crypto.subtle.importKey('jwk', { ...pub, d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const commitment = vectors.memoryKey.commitment;
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(memoryEnvelopeBytes(orgId, userId, version, commitment)));
    return keyBody({ mkVersion: version, commitment, signature: Buffer.from(sig).toString('base64') });
}
const keys = (): Row[] => fake.rows('aiMemoryKey');
const entries = (): Row[] => fake.rows('aiMemoryEntry');

async function start(featurePolicy?: () => { allowed: boolean; enabled: boolean }) {
    const t = makeTestDeps(fake, { featurePolicy: featurePolicy ?? (() => ({ allowed: allow, enabled: allow })) });
    rec = t.recorded;
    server = await startUserApp([['/api/orgs/:orgId/ai/memory', createAiMemoryRouter(t.deps)]]);
}

beforeEach(async () => {
    allow = true;
    fake = new FakeDb();
    fake.seed('user', { id: U, publicSignKey: vectors.keys.ownerSignKey });
    fake.seed('user', { id: V, publicSignKey: vectors.keys.otherSignKey });
    for (const o of [O1, O2]) fake.seed('organization', { id: o, ownerId: V, features: ['ai'] });
    for (const [org, user] of [[O1, U], [O1, V], [O2, U]] as const) fake.seed('orgMember', { organizationId: org, userId: user, role: 'MEMBER' });
    await start();
});
afterEach(async () => {
    await server.close();
});

describe('politique agent_memory fermée (défaut, PC146) : écritures refusées', () => {
    beforeEach(async () => {
        await server.close();
        allow = false;
        await start();
    });

    test('POST /key, PUT /entries/:id et POST …/keep répondent 403 feature_not_allowed et n\'écrivent rien', async () => {
        fake.seed('aiMemoryKey', { userId: U, orgId: O1, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryEntry', { id: ENTRY, userId: U, orgId: O1, mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt: new Date(fake.now().getTime() + DAY) });
        const before = JSON.stringify(entries());
        expect(await call(url('/key'), 'POST', asU, keyBody({ mkVersion: 2 }))).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        expect((await call(url(`/entries/${ENTRY2}`), 'PUT', asU, entryBody())).status).toBe(403);
        expect((await call(url(`/entries/${ENTRY}/keep`), 'POST', asU)).status).toBe(403);
        expect(keys()).toHaveLength(1);
        expect(JSON.stringify(entries())).toBe(before);
    });

    test('la personne lit et efface toujours ses propres données (accès et effacement)', async () => {
        fake.seed('aiMemoryKey', { userId: U, orgId: O1, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryEntry', { id: ENTRY, userId: U, orgId: O1, mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt: fake.now() });
        expect((await call(url('/entries'), 'GET', asU)).status).toBe(200);
        expect((await call(url('/key'), 'GET', asU)).status).toBe(200);
        expect((await call(url('/'), 'DELETE', asU)).status).toBe(204);
        expect(entries()).toHaveLength(0);
        expect(keys()).toHaveLength(0);
    });
});

describe('garde : membre de l\'org, sa mémoire seulement', () => {
    test('un non-membre est refusé partout', async () => {
        fake.seed('user', { id: 'intrus', publicSignKey: vectors.keys.ownerSignKey });
        const asX = { 'x-test-user': 'intrus' };
        for (const [path, method] of [['/key', 'GET'], ['/key', 'POST'], ['/entries', 'GET'], [`/entries/${ENTRY}`, 'PUT'], [`/entries/${ENTRY}`, 'DELETE'], ['/', 'DELETE']] as const) {
            expect((await call(url(path), method, asX, method === 'POST' ? keyBody() : method === 'PUT' ? entryBody() : undefined)).status, `${method} ${path}`).toBe(403);
        }
        expect(keys()).toHaveLength(0);
    });

    test('sans jeton : refusé', async () => {
        expect((await call(url('/entries'), 'GET', {})).status).toBe(403);
    });

    test('la mémoire d\'un autre membre ou d\'une autre org n\'est ni lue, ni modifiée, ni effacée, ni prolongée', async () => {
        const expiresAt = new Date(fake.now().getTime() + DAY);
        fake.seed('aiMemoryKey', { userId: U, orgId: O1, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryEntry', { id: ENTRY, userId: U, orgId: O1, mkVersion: 1, content: 'gcm1:secret', length: 7, expiresAt });
        // V (autre membre de la même org) : rien.
        expect((await call(url('/entries'), 'GET', asV)).body).toEqual({ entries: [], next: null });
        expect((await call(url('/key'), 'GET', asV)).status).toBe(404);
        expect((await call(url(`/entries/${ENTRY}/keep`), 'POST', asV)).status).toBe(404);
        expect((await call(url(`/entries/${ENTRY}`), 'DELETE', asV)).status).toBe(204);
        expect((await call(url('/'), 'DELETE', asV)).status).toBe(204);
        expect(await call(url(`/entries/${ENTRY}`), 'PUT', asV, entryBody({ mkVersion: 1 }))).toEqual({ status: 409, body: { error: 'memory_key_stale' } });
        // U, autre org : rien.
        expect((await call(url('/entries', O2), 'GET', asU)).body).toEqual({ entries: [], next: null });
        expect((await call(url(`/entries/${ENTRY}`, O2), 'DELETE', asU)).status).toBe(204);
        expect(entries()).toHaveLength(1);
        expect(entries()[0]!.content).toBe('gcm1:secret');
        expect(entries()[0]!.expiresAt).toEqual(expiresAt);
        expect(keys()).toHaveLength(1);
    });

    test('un souvenir d\'un autre utilisateur n\'est jamais écrasé par un PUT sur son identifiant', async () => {
        fake.seed('aiMemoryKey', { userId: U, orgId: O1, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryKey', { userId: V, orgId: O1, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryEntry', { id: ENTRY, userId: U, orgId: O1, mkVersion: 1, content: 'gcm1:secret', length: 7, expiresAt: fake.now() });
        expect(await call(url(`/entries/${ENTRY}`), 'PUT', asV, entryBody())).toEqual({ status: 400, body: { error: 'invalid_body' } });
        expect(entries()).toHaveLength(1);
        expect(entries()[0]).toMatchObject({ userId: U, content: 'gcm1:secret' });
    });
});

describe('POST /key : enveloppe FC4 liée à l\'org et à l\'utilisateur', () => {
    test('l\'enveloppe du vecteur est stockée telle quelle', async () => {
        expect(await call(url('/key'), 'POST', asU, keyBody())).toEqual({ status: 201, body: { mkVersion: 1 } });
        expect(keys()).toHaveLength(1);
        expect(keys()[0]).toMatchObject({ userId: U, orgId: O1, mkVersion: 1, commitment: vectors.memoryKey.commitment });
        const got = await call(url('/key'), 'GET', asU);
        expect(got.body).toEqual({ mkVersion: 1, encryptedKey: 'A'.repeat(344), commitment: vectors.memoryKey.commitment, signature: vectors.memoryKey.signature });
    });

    test('enveloppe copiée vers une autre org : refusée (400 invalid_envelope), rien n\'est écrit', async () => {
        expect(await call(url('/key', O2), 'POST', asU, keyBody())).toEqual({ status: 400, body: { error: 'invalid_envelope' } });
        expect(keys()).toHaveLength(0);
    });

    test('enveloppe copiée vers un autre utilisateur (sa propre clé de signature) : refusée', async () => {
        expect(await call(url('/key'), 'POST', asV, keyBody())).toEqual({ status: 400, body: { error: 'invalid_envelope' } });
        expect(keys()).toHaveLength(0);
    });

    test('enveloppe présentée sous une autre version : refusée', async () => {
        expect((await call(url('/key'), 'POST', asU, keyBody({ mkVersion: 2 }))).status).toBe(400);
        expect(keys()).toHaveLength(0);
    });

    test('un compte sans clé de signature ne peut pas déposer de clé (409 identity_missing)', async () => {
        fake.rows('user').find((u) => u.id === U)!.publicSignKey = null;
        expect(await call(url('/key'), 'POST', asU, keyBody())).toEqual({ status: 409, body: { error: 'identity_missing' } });
    });

    test('une seconde clé : 409 memory_key_exists, l\'ancienne reste', async () => {
        await call(url('/key'), 'POST', asU, keyBody());
        expect(await call(url('/key'), 'POST', asU, keyBody())).toEqual({ status: 409, body: { error: 'memory_key_exists' } });
        expect(keys()).toHaveLength(1);
    });

    test('corps invalide ou champ en trop : 400 invalid_body', async () => {
        expect((await call(url('/key'), 'POST', asU, keyBody({ commitment: 'x' }))).status).toBe(400);
        expect((await call(url('/key'), 'POST', asU, keyBody({ userId: V }))).status).toBe(400);
    });
});

describe('PUT /entries/:id : écriture par l\'appareil', () => {
    beforeEach(async () => {
        await call(url('/key'), 'POST', asU, keyBody());
    });

    test('crée (201) puis remplace (200) ; expiresAt = maintenant + 365 j ; rien de clair ne reste', async () => {
        const created = await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody());
        expect(created.status).toBe(201);
        expect(entries()[0]).toMatchObject({ id: ENTRY, userId: U, orgId: O1, mkVersion: 1, content: vectors.entry.value, length: LEN });
        expect((entries()[0]!.expiresAt as Date).getTime()).toBe(fake.now().getTime() + MEMORY_RETENTION_MS);
        fake.advance(10 * DAY);
        const replaced = await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody());
        expect(replaced.status).toBe(200);
        expect(entries()).toHaveLength(1);
        expect((entries()[0]!.expiresAt as Date).getTime()).toBe(fake.now().getTime() + MEMORY_RETENTION_MS);
        expect(Object.keys(entries()[0]!).sort()).toEqual(['content', 'createdAt', 'expiresAt', 'id', 'length', 'mkVersion', 'orgId', 'updatedAt', 'userId']);
    });

    test('version de clé périmée ou absente : 409 memory_key_stale', async () => {
        expect(await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody({ mkVersion: 2 }))).toEqual({ status: 409, body: { error: 'memory_key_stale' } });
        expect(await call(url(`/entries/${ENTRY}`, O2), 'PUT', asU, entryBody())).toEqual({ status: 409, body: { error: 'memory_key_stale' } });
        expect(entries()).toHaveLength(0);
    });

    test('identifiant qui n\'est pas un UUID v4 (il entre dans l\'AAD), contenu qui n\'est pas un gcm1, longueur fausse : 400', async () => {
        expect((await call(url('/entries/pas-un-uuid'), 'PUT', asU, entryBody())).status).toBe(400);
        expect((await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody({ content: 'texte en clair' }))).status).toBe(400);
        expect((await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody({ length: LEN + 1 }))).status).toBe(400);
        expect((await call(url(`/entries/${ENTRY}`), 'PUT', asU, { ...entryBody(), userId: V })).status).toBe(400);
        expect(entries()).toHaveLength(0);
    });

    test('100 souvenirs au plus : le 101e est refusé (409 memory_full), un remplacement reste possible', async () => {
        for (let i = 0; i < MEMORY_MAX_ENTRIES; i++) {
            fake.seed('aiMemoryEntry', { id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, userId: U, orgId: O1, mkVersion: 1, content: vectors.entry.value, length: LEN, expiresAt: fake.now() });
        }
        expect(await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody())).toEqual({ status: 409, body: { error: 'memory_full' } });
        expect(entries()).toHaveLength(MEMORY_MAX_ENTRIES);
        expect((await call(url('/entries/00000000-0000-4000-8000-000000000007'), 'PUT', asU, entryBody())).status).toBe(200);
    });

    test('keep : expiresAt repoussé d\'un an à partir de maintenant ; inconnu : 404', async () => {
        await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody());
        fake.advance(200 * DAY);
        const kept = await call(url(`/entries/${ENTRY}/keep`), 'POST', asU);
        expect(kept.status).toBe(200);
        expect((entries()[0]!.expiresAt as Date).getTime()).toBe(fake.now().getTime() + MEMORY_RETENTION_MS);
        expect((await call(url(`/entries/${ENTRY2}/keep`), 'POST', asU)).status).toBe(404);
    });

    test('GET /entries : ses souvenirs, forme de 07 §12, curseur', async () => {
        await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody());
        await call(url(`/entries/${ENTRY2}`), 'PUT', asU, entryBody());
        const page = (await call(url('/entries'), 'GET', asU)).body as { entries: Row[]; next: string | null };
        expect(page.entries.map((e) => e.id)).toEqual([ENTRY, ENTRY2].sort());
        expect(Object.keys(page.entries[0]!).sort()).toEqual(['content', 'createdAt', 'expiresAt', 'id', 'length', 'mkVersion', 'updatedAt']);
        expect(page.next).toBeNull();
        const after = (await call(url(`/entries?cursor=${page.entries[0]!.id}`), 'GET', asU)).body as { entries: Row[] };
        expect(after.entries).toHaveLength(1);
        expect((await call(url('/entries?cursor=zzz'), 'GET', asU)).status).toBe(400);
    });

    test('DELETE /entries/:id : supprime le sien ; DELETE / : lignes ET clé, la suivante repart', async () => {
        await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody());
        await call(url(`/entries/${ENTRY2}`), 'PUT', asU, entryBody());
        expect((await call(url(`/entries/${ENTRY}`), 'DELETE', asU)).status).toBe(204);
        expect(entries()).toHaveLength(1);
        expect((await call(url('/'), 'DELETE', asU)).status).toBe(204);
        expect(entries()).toHaveLength(0);
        expect(keys()).toHaveLength(0);
        // I1 : la version 1 a déjà été émise ; le compteur survit à « Tout effacer » (rejeu d'une ancienne enveloppe refusé).
        expect(fake.rows('aiMemoryCounter')).toHaveLength(1);
        expect(await call(url('/key'), 'POST', asU, keyBody())).toEqual({ status: 409, body: { error: 'memory_key_stale', nextMkVersion: 2 } });
        expect(keys()).toHaveLength(0);
        expect((await call(url('/key'), 'POST', asU, await signedEnvelope(3))).status).toBe(409);
        expect((await call(url('/key'), 'POST', asU, await signedEnvelope(2))).status).toBe(201);
        expect(fake.rows('aiMemoryCounter')[0]!.lastMkVersion).toBe(2);
    });

    test('première clé : seulement la version 1 ; une version qui saute est refusée', async () => {
        keys().length = 0;
        fake.rows('aiMemoryCounter').length = 0;
        expect((await call(url('/key'), 'POST', asU, await signedEnvelope(2))).status).toBe(409);
        expect(keys()).toHaveLength(0);
        expect(fake.rows('aiMemoryCounter')).toHaveLength(0);
    });

    test('I2 : un « Tout effacer » juste avant la transaction de PUT : stale, rien n\'est écrit sous la clé disparue', async () => {
        fake.beforeTransaction = () => { keys().length = 0; };
        expect(await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody())).toEqual({ status: 409, body: { error: 'memory_key_stale' } });
        expect(entries()).toHaveLength(0);
    });

    test('« Tout effacer » retire aussi l\'entrée memory des délégations actives et prévient le runtime', async () => {
        fake.seed('aiRuntimeDelegation', { id: 'd1', userId: U, orgId: O1, runtimeId: 'rt1', status: 'active', scope: 'org', wrap: 'w', expiresAt: new Date(fake.now().getTime() + DAY) });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd1', kind: 'memory', ref: U, version: 1, ciphertext: 'sre1.x', writtenBy: 'client' });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd1', kind: 'thread', ref: 't1', version: 1, ciphertext: 'sre1.x', writtenBy: 'client' });
        await call(url('/'), 'DELETE', asU);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => e.kind)).toEqual(['thread']);
        expect(rec.notifications).toEqual([{ runtimeId: 'rt1', event: { type: 'delegation.entries_removed', delegationId: 'd1', entries: [{ kind: 'memory', ref: U, version: 1 }] } }]);
    });
});

describe('relecture crypto L17-mem-fix', () => {
    test('PC158 : le 404 de GET /key donne la version attendue, avant toute clé puis après « Tout effacer »', async () => {
        expect(await call(url('/key'), 'GET', asU)).toEqual({ status: 404, body: { error: 'not_found', nextMkVersion: 1 } });
        expect((await call(url('/key'), 'POST', asU, keyBody())).status).toBe(201);
        expect((await call(url('/'), 'DELETE', asU)).status).toBe(204);
        expect(await call(url('/key'), 'GET', asU)).toEqual({ status: 404, body: { error: 'not_found', nextMkVersion: 2 } });
        // Dans l'autre org, le compteur est distinct.
        expect(await call(url('/key', O2), 'GET', asU)).toEqual({ status: 404, body: { error: 'not_found', nextMkVersion: 1 } });
    });

    test('départ puis retour dans l\'org : le compteur survit, la réinscription reprend à la version suivante', async () => {
        expect((await call(url('/key'), 'POST', asU, keyBody())).status).toBe(201);
        await call(url(`/entries/${ENTRY}`), 'PUT', asU, entryBody());
        // Départ (revokeOrgMembership appelle deleteMemoryOf dans sa transaction), puis réinscription.
        await deleteMemoryOf(fake.asDb(), O1, U);
        expect(keys()).toHaveLength(0);
        expect(entries()).toHaveLength(0);
        expect(fake.rows('aiMemoryCounter').map((c) => c.lastMkVersion)).toEqual([1]);
        // L'ancienne enveloppe v1 (qu'un appareil a pu épingler) ne revient jamais sous le même numéro.
        expect(await call(url('/key'), 'GET', asU)).toEqual({ status: 404, body: { error: 'not_found', nextMkVersion: 2 } });
        expect(await call(url('/key'), 'POST', asU, keyBody())).toEqual({ status: 409, body: { error: 'memory_key_stale', nextMkVersion: 2 } });
        expect((await call(url('/key'), 'POST', asU, await signedEnvelope(2))).status).toBe(201);
        expect(keys().map((k) => k.mkVersion)).toEqual([2]);
    });

    test('GET /entries ne sert jamais un souvenir expiré, même avant la purge', async () => {
        fake.seed('aiMemoryKey', { userId: U, orgId: O1, mkVersion: 1, encryptedKey: 'k', commitment: 'c', signature: 's' });
        fake.seed('aiMemoryEntry', { id: ENTRY, userId: U, orgId: O1, mkVersion: 1, content: 'gcm1:x', length: 1, expiresAt: new Date(fake.now().getTime() - 1) });
        fake.seed('aiMemoryEntry', { id: ENTRY2, userId: U, orgId: O1, mkVersion: 1, content: 'gcm1:y', length: 1, expiresAt: new Date(fake.now().getTime() + DAY) });
        const page = (await call(url('/entries'), 'GET', asU)).body as { entries: Row[] };
        expect(page.entries.map((e) => e.id)).toEqual([ENTRY2]);
    });

    test('PC160 : interrupteur du compte, allumé par défaut ; corps strict', async () => {
        expect(await call(url('/settings'), 'GET', asU)).toEqual({ status: 200, body: { enabled: true } });
        expect((await call(url('/settings'), 'PUT', asU, { enabled: 'non' })).status).toBe(400);
        expect((await call(url('/settings'), 'PUT', asU, { enabled: false, userId: V })).status).toBe(400);
        expect(await call(url('/settings'), 'PUT', asU, { enabled: false })).toEqual({ status: 200, body: { enabled: false } });
        // Réglage du COMPTE : lu pareil depuis l'autre org, sans effet sur un autre membre.
        expect(await call(url('/settings', O2), 'GET', asU)).toEqual({ status: 200, body: { enabled: false } });
        expect(await call(url('/settings'), 'GET', asV)).toEqual({ status: 200, body: { enabled: true } });
        expect(await call(url('/settings'), 'PUT', asU, { enabled: true })).toEqual({ status: 200, body: { enabled: true } });
        expect(await call(url('/settings'), 'GET', asU)).toEqual({ status: 200, body: { enabled: true } });
    });

    test('PC160 : éteindre retire aussitôt l\'entrée memory des délégations actives, dans toutes les orgs, et prévient le runtime', async () => {
        const exp = new Date(fake.now().getTime() + DAY);
        fake.seed('aiRuntimeDelegation', { id: 'd1', userId: U, orgId: O1, runtimeId: 'rt1', status: 'active', scope: 'org', wrap: 'w', expiresAt: exp });
        fake.seed('aiRuntimeDelegation', { id: 'd2', userId: U, orgId: O2, runtimeId: 'rt2', status: 'active', scope: 'org', wrap: 'w', expiresAt: exp });
        fake.seed('aiRuntimeDelegation', { id: 'd3', userId: V, orgId: O1, runtimeId: 'rt1', status: 'active', scope: 'org', wrap: 'w', expiresAt: exp });
        for (const [d, ref] of [['d1', U], ['d2', U], ['d3', V]] as const) {
            fake.seed('aiRuntimeDelegationEntry', { delegationId: d, kind: 'memory', ref, version: 1, ciphertext: 'sre1.x', writtenBy: 'client' });
        }
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'd1', kind: 'thread', ref: 't1', version: 1, ciphertext: 'sre1.x', writtenBy: 'client' });
        expect((await call(url('/settings'), 'PUT', asU, { enabled: false })).status).toBe(200);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => `${e.delegationId}:${e.kind}`).sort()).toEqual(['d1:thread', 'd3:memory']);
        expect(rec.notifications.map((n) => n.runtimeId).sort()).toEqual(['rt1', 'rt2']);
        expect(rec.notifications.every((n) => n.event.type === 'delegation.entries_removed')).toBe(true);
    });
});

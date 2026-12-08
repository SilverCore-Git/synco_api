import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, depositBody, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { delegationDepositLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';
import { setMode } from '@/services/aiRuntime/featurePolicyService.js';
import type { ActiveFeature } from '@/services/aiRuntime/featurePolicyContract.js';
import { listMissingKeys } from '@/services/aiRuntime/delegationService.js';
import { createAiRuntimeDelegationsRouter } from './aiRuntimeDelegations.js';
import { createRuntimeConversationsRouter } from './runtimeInternal/conversations.js';
import { createRuntimeDelegationsRouter } from './runtimeInternal/delegations.js';
import { createRuntimeE2eeRouter } from './runtimeInternal/e2ee.js';
import { createRuntimeMemoryRouter } from './runtimeInternal/memory.js';

// Mémoire de l'agent côté runtime et délégations (03 §2, 07 §12, 15 §4.4) : le worker LIT, ne crée jamais, n'écrit jamais.

const DAY = 86_400_000;
const D = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const E1 = '3a4b5c6d-7e8f-4a1b-9c2d-3e4f5a6b7c8d';
const E2 = '4b5c6d7e-8f9a-4b2c-8d3e-4f5a6b7c8d9e';
const E3 = '5c6d7e8f-9a0b-4c3d-9e4f-5a6b7c8d9e0f';

let fake: FakeDb;
let allow = true;
let users: TestServer;
let channel: TestServer;

const U = (p: string, org: string = W.O1) => `${users.url}/api/orgs/${org}/ai/runtime/delegations${p}`;
const C = (p: string) => `${channel.url}/api/runtime/v1${p}`;
const asA = { 'x-test-user': W.A };
const HA = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };
const memKey = (userId: string, orgId: string, mkVersion = 1) =>
    fake.seed('aiMemoryKey', { userId, orgId, mkVersion, encryptedKey: 'k', commitment: 'c', signature: 's' });
const memEntry = (id: string, userId: string, orgId: string) =>
    fake.seed('aiMemoryEntry', { id, userId, orgId, mkVersion: 1, content: gcm1(id), length: 12, expiresAt: new Date(fake.now().getTime() + DAY) });

async function start() {
    const t = makeTestDeps(fake, { featurePolicy: () => ({ allowed: allow, enabled: allow }) });
    users = await startUserApp([['/api/orgs/:orgId/ai/runtime/delegations', createAiRuntimeDelegationsRouter(t.deps)]]);
    channel = await startChannelApp([
        createRuntimeDelegationsRouter(t.deps), createRuntimeConversationsRouter(t.deps), createRuntimeE2eeRouter(t.deps), createRuntimeMemoryRouter(t.deps),
    ]);
    return t;
}

beforeEach(async () => {
    allow = true;
    fake = new FakeDb();
    seedWorld(fake);
    delegationDepositLimiter.reset();
    fake.seed('aiRuntimeDelegation', {
        id: 'deleg-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
        wrap: 'srd1.x', mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    for (const [id, userId, authId] of [['conv-a', W.A, 'auth-a'], ['conv-b', W.B, 'auth-b']] as const) {
        fake.seed('aiChatSession', {
            id, userId, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'idle', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
        });
        fake.seed('aiSessionAuthorization', {
            id: authId, sessionId: id, activeSessionId: id, userId, orgId: W.O1, runtimeId: W.R1,
            delegationId: userId === W.A ? 'deleg-a' : 'deleg-a', expiresAt: new Date(fake.now().getTime() + DAY),
        });
    }
    await start();
});
afterEach(async () => {
    await users.close();
    await channel.close();
});

describe('délégation : kind memory (03 §2)', () => {
    const deposit = (entries: Array<{ kind: string; ref: string; version: number }>, org: string = W.O1) =>
        call(U('/', org), 'POST', asA, depositBody(fake, D, entries));

    test('MK courante du délégant, politique ouverte : acceptée et stockée', async () => {
        memKey(W.A, W.O1);
        const r = await deposit([{ kind: 'memory', ref: W.A, version: 1 }]);
        expect(r.status).toBe(201);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => [e.kind, e.ref, e.version])).toEqual([['memory', W.A, 1]]);
    });

    test('ref d\'un autre utilisateur : 400 invalid_body, même si cet utilisateur a une clé', async () => {
        memKey(W.A, W.O1);
        memKey(W.B, W.O1);
        expect(await deposit([{ kind: 'memory', ref: W.B, version: 1 }])).toEqual({ status: 400, body: { error: 'invalid_body' } });
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
    });

    test('politique agent_memory fermée : refusée (delegation_entry_forbidden)', async () => {
        memKey(W.A, W.O1);
        allow = false;
        expect(await deposit([{ kind: 'memory', ref: W.A, version: 1 }])).toEqual({ status: 403, body: { error: 'delegation_entry_forbidden' } });
        expect(fake.rows('aiRuntimeDelegation').filter((d) => d.id === D)).toHaveLength(0);
    });

    test.each([
        ['sans clé de mémoire', () => {}, 1],
        ['version qui n\'est pas la courante', () => memKey(W.A, W.O1), 2],
        ['clé d\'une autre org', () => memKey(W.A, W.O2), 1],
    ])('%s : refusée', async (_name, setup, version) => {
        setup();
        const r = await deposit([{ kind: 'memory', ref: W.A, version }]);
        expect(r).toEqual({ status: 403, body: { error: 'delegation_entry_forbidden' } });
    });

    test('version 0 : refusée dès la forme (400)', async () => {
        memKey(W.A, W.O1);
        expect((await deposit([{ kind: 'memory', ref: W.A, version: 0 }])).status).toBe(400);
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
    });

    test('seule la version la plus haute est courante (une seule version)', async () => {
        memKey(W.A, W.O1, 1);
        memKey(W.A, W.O1, 2);
        expect((await deposit([{ kind: 'memory', ref: W.A, version: 1 }])).status).toBe(403);
        expect((await deposit([{ kind: 'memory', ref: W.A, version: 2 }])).status).toBe(201);
    });

    test('P11 : la clé de mémoire figure parmi les clés manquantes seulement si la politique est ouverte', async () => {
        memKey(W.A, W.O1);
        const t = makeTestDeps(fake, { featurePolicy: () => ({ allowed: allow, enabled: allow }) });
        const ctx = await makeCtx(t.deps);
        const has = async () => {
            const r = await listMissingKeys(ctx, W.A, W.O1);
            return r.ok && r.value.some((k) => k.kind === 'memory');
        };
        expect(await has()).toBe(true);
        allow = false;
        expect(await has()).toBe(false);
    });

    test('I2 : la clé disparaît entre le contrôle et la transaction de dépôt : refusé, aucune délégation écrite', async () => {
        memKey(W.A, W.O1);
        fake.beforeTransaction = () => { fake.rows('aiMemoryKey').length = 0; };
        expect((await deposit([{ kind: 'memory', ref: W.A, version: 1 }])).status).toBe(403);
        expect(fake.rows('aiRuntimeDelegation').filter((d) => d.id === D)).toHaveLength(0);
    });

    test('m3 : fermer la politique agent_memory retire l\'entrée memory des délégations actives (dépôt suivant refusé)', async () => {
        memKey(W.A, W.O1);
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'deleg-a', kind: 'memory', ref: W.A, version: 1, ciphertext: `sre1.${'A'.repeat(80)}`, writtenBy: 'client' });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'deleg-a', kind: 'thread', ref: W.T1, version: 1, ciphertext: `sre1.${'A'.repeat(80)}`, writtenBy: 'client' });
        const t = makeTestDeps(fake, { featurePolicy: () => ({ allowed: allow, enabled: allow }) });
        const ctx = await makeCtx(t.deps);
        const feature = 'agent_memory' as unknown as ActiveFeature;
        await setMode(ctx, W.O1, feature, 'all', W.A);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => e.kind).sort()).toEqual(['memory', 'thread']);
        await setMode(ctx, W.O1, feature, 'none', W.A);
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => e.kind)).toEqual(['thread']);
        expect(t.recorded.notifications).toContainEqual({
            runtimeId: W.R1, event: { type: 'delegation.entries_removed', delegationId: 'deleg-a', entries: [{ kind: 'memory', ref: W.A, version: 1 }] },
        });
        allow = false; // la politique fermée : un dépôt qui la contient encore est refusé
        expect((await deposit([{ kind: 'memory', ref: W.A, version: 1 }])).body).toEqual({ error: 'delegation_entry_forbidden' });
    });

    test('le RUNTIME ne peut pas ajouter une entrée memory (03 §10 : seulement des clés qu\'il a créées)', async () => {
        memKey(W.A, W.O1);
        const r = await call(C('/delegations/deleg-a/entries'), 'POST', HA, { entries: [{ kind: 'memory', ref: W.A, version: 1, ciphertext: `sre1.${'A'.repeat(80)}` }] });
        expect(r.status).toBe(403);
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
    });
});

describe('GET /conversations/:sessionId/memory (07 §12) : lecture du worker parent', () => {
    const read = (session = 'conv-a', headers: Record<string, string> = HA) => call(C(`/conversations/${session}/memory`), 'GET', headers);
    const delegate = (userId = W.A, version = 1) =>
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'deleg-a', kind: 'memory', ref: userId, version, ciphertext: `sre1.${'A'.repeat(80)}`, writtenBy: 'client' });

    test('souvenirs du PROPRIÉTAIRE de la conversation, dans son org, rien d\'autre', async () => {
        memKey(W.A, W.O1);
        delegate();
        memEntry(E1, W.A, W.O1);
        memEntry(E2, W.A, W.O1);
        memEntry(E3, W.B, W.O1); // autre membre
        memEntry('6d7e8f9a-0b1c-4d4e-8f5a-6b7c8d9e0f1a', W.A, W.O2); // autre org
        const r = await read();
        expect(r.status).toBe(200);
        const page = r.body as { entries: Row[]; next: string | null };
        expect(page.entries.map((e) => e.id)).toEqual([E1, E2]);
        expect(page.next).toBeNull();
        expect(Object.keys(page.entries[0]!).sort()).toEqual(['content', 'createdAt', 'expiresAt', 'id', 'length', 'mkVersion', 'updatedAt']);
    });

    test('I2 : seuls les souvenirs de la clé COURANTE sont servis (jamais une version périmée)', async () => {
        memKey(W.A, W.O1, 2);
        delegate(W.A, 2);
        memEntry(E1, W.A, W.O1); // mkVersion 1 : périmé
        fake.seed('aiMemoryEntry', { id: E2, userId: W.A, orgId: W.O1, mkVersion: 2, content: gcm1(E2), length: 12, expiresAt: new Date(fake.now().getTime() + DAY) });
        expect(((await read()).body as { entries: Row[] }).entries.map((e) => e.id)).toEqual([E2]);
    });

    test('politique fermée : 403 feature_not_allowed, aucun contenu', async () => {
        memKey(W.A, W.O1);
        delegate();
        memEntry(E1, W.A, W.O1);
        allow = false;
        const r = await read();
        expect(r).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
    });

    test('MK non confiée à ce runtime (aucune entrée memory à la version courante) : 403 key_not_delegated', async () => {
        memKey(W.A, W.O1);
        memEntry(E1, W.A, W.O1);
        expect(await read()).toEqual({ status: 403, body: { error: 'key_not_delegated' } });
        delegate(W.A, 2); // mauvaise version
        expect((await read()).body).toEqual({ error: 'key_not_delegated' });
    });

    test('sans clé de mémoire : 404 ; conversation d\'un autre : out_of_scope, jamais ses souvenirs', async () => {
        expect((await read()).status).toBe(404);
        memKey(W.B, W.O1);
        memEntry(E3, W.B, W.O1);
        expect(await read('conv-b')).toEqual({ status: 403, body: { error: 'out_of_scope' } });
    });

    test('autorisation révoquée : refusée avant toute lecture', async () => {
        memKey(W.A, W.O1);
        delegate();
        memEntry(E1, W.A, W.O1);
        fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-a')!.revokedAt = fake.now();
        const r = await read();
        expect(r.status).toBe(403);
        expect(JSON.stringify(r.body)).not.toContain(E1);
    });
});

describe('invariant : aucun souvenir n\'est écrit sans action de l\'appareil, un worker ne peut pas écrire AiMemoryEntry', () => {
    test('aucune route d\'écriture sur le canal du runtime (toutes méthodes, tous chemins mémoire) : rien ne change', async () => {
        memKey(W.A, W.O1);
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'deleg-a', kind: 'memory', ref: W.A, version: 1, ciphertext: `sre1.${'A'.repeat(80)}`, writtenBy: 'client' });
        memEntry(E1, W.A, W.O1);
        const before = JSON.stringify([fake.rows('aiMemoryEntry'), fake.rows('aiMemoryKey')]);
        const body = { mkVersion: 1, content: gcm1('x'), length: 12 };
        const paths = [
            '/conversations/conv-a/memory', `/conversations/conv-a/memory/entries/${E2}`, `/conversations/conv-a/memory/entries/${E1}/keep`,
            '/conversations/conv-a/memory/key', `/memory/entries/${E2}`, '/memory/key', '/memory',
        ];
        for (const path of paths) {
            for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
                const r = await call(C(path), method, HA, body);
                expect([403, 404, 405], `${method} ${path}`).toContain(r.status);
            }
        }
        expect(JSON.stringify([fake.rows('aiMemoryEntry'), fake.rows('aiMemoryKey')])).toBe(before);
    });

    test('garde de code : AiMemoryEntry n\'est écrite que par memoryService.ts ; jamais par un fichier du canal runtime ni des outils', () => {
        const root = join(import.meta.dir, '..');
        const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
            const p = join(dir, f);
            return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
        });
        const writes = /\baiMemory(Entry|Key)\s*\.\s*(create|createMany|update|updateMany|upsert)\b/;
        const deletes = /\baiMemory(Entry|Key)\s*\.\s*(delete|deleteMany)\b/;
        const writers: string[] = [];
        const deleters: string[] = [];
        const touchers: string[] = [];
        for (const file of walk(root)) {
            const text = readFileSync(file, 'utf8');
            const rel = relative(root, file);
            if (writes.test(text)) writers.push(rel);
            if (deletes.test(text)) deleters.push(rel);
            if (/aiMemory(Entry|Key)\b/.test(text) && /^(routes\/runtimeInternal|services\/ai\/tools|services\/aiRuntime\/(conversationTools|actionPlan))/.test(rel)) touchers.push(rel);
        }
        expect(writers).toEqual(['services/ai/memory/memoryService.ts']);
        expect(deleters.sort()).toEqual(['privacy/purgeTasks.ts', 'services/ai/memory/memoryLifecycle.ts', 'services/ai/memory/memoryService.ts', 'services/aiRuntime/featurePolicyCleanup.ts']);
        // Le canal du runtime ne lit que par le service ; aucun accès direct à la table, a fortiori en écriture.
        expect(touchers).toEqual([]);
    });
});

describe('PC160 : interrupteur « Utiliser ma mémoire » éteint', () => {
    const deposit = (entries: Array<{ kind: string; ref: string; version: number }>) => call(U('/'), 'POST', asA, depositBody(fake, D, entries));
    const off = () => fake.seed('aiMemoryPreference', { userId: W.A, disabled: true });

    test('la lecture du worker est refusée (403 feature_not_allowed), aucun contenu', async () => {
        memKey(W.A, W.O1);
        fake.seed('aiRuntimeDelegationEntry', { delegationId: 'deleg-a', kind: 'memory', ref: W.A, version: 1, ciphertext: `sre1.${'A'.repeat(80)}`, writtenBy: 'client' });
        memEntry(E1, W.A, W.O1);
        expect((await call(C('/conversations/conv-a/memory'), 'GET', HA)).status).toBe(200);
        off();
        expect(await call(C('/conversations/conv-a/memory'), 'GET', HA)).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
    });

    test('MK n\'est plus une clé « détenue » : ni demandée au dépôt, ni acceptée', async () => {
        memKey(W.A, W.O1);
        off();
        const ctx = await makeCtx(makeTestDeps(fake, { featurePolicy: () => ({ allowed: true, enabled: true }) }).deps);
        const r = await listMissingKeys(ctx, W.A, W.O1);
        expect(r.ok && r.value.some((k) => k.kind === 'memory')).toBe(false);
        expect(await deposit([{ kind: 'memory', ref: W.A, version: 1 }])).toEqual({ status: 403, body: { error: 'delegation_entry_forbidden' } });
    });

    test('éteint entre le contrôle et la transaction du dépôt : refusé', async () => {
        memKey(W.A, W.O1);
        fake.beforeTransaction = () => { off(); };
        expect(await deposit([{ kind: 'memory', ref: W.A, version: 1 }])).toEqual({ status: 403, body: { error: 'delegation_entry_forbidden' } });
        expect(fake.rows('aiRuntimeDelegation').filter((d) => d.id === D)).toHaveLength(0);
    });
});

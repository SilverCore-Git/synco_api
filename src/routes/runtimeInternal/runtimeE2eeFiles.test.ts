import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, type Recorded, type TestDepsOptions, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld, sre1 } from '@/services/aiRuntime/conversationFixtures.js';
import { fileVersionOf, plainSizeOfStored } from '@/services/aiRuntime/runtimeFiles.js';
import { createRuntimeConversationsRouter } from './conversations.js';
import { createRuntimeE2eeRouter } from './e2ee.js';

// Relais CDN, étape 2 (synco_ai_runtime/docs/plan/10 §4.3 ; 04 §4.3) : `POST /e2ee/files/:fileId/download`. Les services
// de la base et du disque (accès au fichier, ticket) sont remplacés (conversationTestApp.ts) ; la porte d'outil, la
// portée de l'org, l'exclusion des MP et du support, l'entrée de clé d'espace et la borne de taille sont le VRAI code.

const DA = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const DAY = 86_400_000;
const IV = 'v2:4194304:AAECAwQFBgc=';
const BLOB = '0b7a2d8e-5b1f-4f55-8a33-2e4f5a6b7c8d';
/** Taille stockée d'un fichier de `plain` octets en clair (un seul morceau de 4 Mio, 16 octets d'étiquette). */
const stored = (plain: number) => plain + 16;

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;

async function start(options: TestDepsOptions = {}): Promise<void> {
    const t = makeTestDeps(fake, options);
    recorded = t.recorded;
    server = await startChannelApp([createRuntimeConversationsRouter(t.deps), createRuntimeE2eeRouter(t.deps)]);
}

function seedFile(id: string, extra: Record<string, unknown> = {}): void {
    fake.seed('storedFile', {
        id, ownerId: W.B, orgId: W.O1, workspaceId: W.S1, blobId: BLOB, size: BigInt(stored(1000)), mimeType: 'text/markdown',
        originalName: 'notes.md', encryptedFileKey: 'v3:AAAA:BBBB:CCCC', keyVersion: 1, iv: IV, ...extra,
    });
}

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    const exp = new Date(fake.now().getTime() + DAY);
    fake.seed('aiRuntimeDelegation', {
        mandateVersion: 2, mode: 'plan', id: DA, userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: exp,
        wrap: `srd1.${DA}.x`, mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'space', ref: W.S1, version: 1, ciphertext: sre1(), writtenBy: 'client' });
    fake.seed('aiChatSession', {
        id: 'conv-a', userId: W.A, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
        messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
    });
    fake.seed('aiSessionAuthorization', { id: 'auth-a', sessionId: 'conv-a', activeSessionId: 'conv-a', userId: W.A, orgId: W.O1, runtimeId: W.R1, delegationId: DA, expiresAt: exp });
    seedFile('file-1');
    await start();
});

afterEach(async () => {
    await server.close();
});

const url = (p: string) => `${server.url}/api/runtime/v1${p}`;
const A = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': 'auth-a' };

async function lease(): Promise<number> {
    const r = await call(url('/conversations/conv-a/lease'), 'POST', A, {});
    return (r.body as { leaseEpoch: number }).leaseEpoch;
}

async function download(fileId: string, body?: Record<string, unknown>) {
    return call(url(`/e2ee/files/${fileId}/download`), 'POST', A, body ?? { leaseEpoch: await lease() });
}

describe('POST /e2ee/files/:fileId/download', () => {
    test('fichier d’espace lisible et clé déléguée : ticket de 60 s, chemin d’objet et champs de chiffrement', async () => {
        const r = await download('file-1');
        expect(r.status).toBe(200);
        expect(r.body).toEqual({
            ticket: `sct1.test.${BLOB}.sig`,
            objectPath: `/v1/files/${BLOB}`,
            size: stored(1000),
            encryptedFileKey: 'v3:AAAA:BBBB:CCCC',
            keyVersion: 1,
            iv: IV,
            mimeType: 'text/markdown',
            version: fileVersionOf('file-1', BLOB),
            workspaceId: W.S1,
            originalName: 'notes.md',
        });
        expect(recorded.downloads).toEqual([{ userId: W.A, blobId: BLOB, ttlSecs: 60 }]);
        // `version` est opaque : jamais l'identifiant du blob.
        expect(String((r.body as { version: string }).version)).not.toContain(BLOB);
    });

    test('hors périmètre : autre org, fichier inconnu, sans espace, MP, support, accès perdu — même réponse, aucun ticket', async () => {
        seedFile('file-o2', { orgId: W.O2 });
        seedFile('file-nospace', { workspaceId: null });
        seedFile('file-dm', { dmMessageId: 'dm-1' });
        seedFile('file-support', { supportMessageId: 'sm-1', orgId: null });
        seedFile('file-ticket', { supportTicketId: 'st-1' });
        // A n'est plus propriétaire et n'est pas membre de l'espace S2 de l'org : accès perdu.
        fake.seed('workSpace', { id: 'space-2', orgId: W.O1, membersId: [W.B] });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'space', ref: 'space-2', version: 1, ciphertext: sre1('x'), writtenBy: 'client' });
        seedFile('file-nomember', { workspaceId: 'space-2' });
        const epoch = await lease();
        for (const id of ['file-o2', 'file-nospace', 'file-dm', 'file-support', 'file-ticket', 'file-nomember', 'file-inconnu']) {
            const r = await download(id, { leaseEpoch: epoch });
            expect({ id, status: r.status, body: r.body }).toEqual({ id, status: 403, body: { error: 'out_of_scope' } });
        }
        expect(recorded.downloads).toEqual([]);
    });

    test('le propriétaire du fichier qui a quitté l’espace n’y lit plus rien : out_of_scope, aucun ticket', async () => {
        fake.seed('workSpace', { id: 'space-4', orgId: W.O1, membersId: [W.B] });
        fake.seed('aiRuntimeDelegationEntry', { delegationId: DA, kind: 'space', ref: 'space-4', version: 1, ciphertext: sre1('y'), writtenBy: 'client' });
        seedFile('file-ex-owner', { ownerId: W.A, workspaceId: 'space-4' });
        const r = await download('file-ex-owner');
        expect({ status: r.status, body: r.body }).toEqual({ status: 403, body: { error: 'out_of_scope' } });
        expect(recorded.downloads).toEqual([]);
    });

    test('taille stockée au-delà de 256 Kio + 4 Kio : file_too_large même si le calcul en clair passerait', async () => {
        // Morceaux de 16 octets : 500 000 octets stockés ≈ 250 000 en clair (≤ 256 Kio), mais le stockage est démesuré.
        seedFile('file-padded', { size: 500_000n, iv: 'v2:16:AAECAwQFBgc=' });
        const r = await download('file-padded');
        expect({ status: r.status, body: r.body }).toEqual({ status: 413, body: { error: 'file_too_large' } });
        expect(recorded.downloads).toEqual([]);
    });

    test('espace non délégué ou autre version de clé : key_not_delegated, aucun ticket', async () => {
        seedFile('file-v2', { keyVersion: 2 });
        fake.seed('workSpace', { id: 'space-3', orgId: W.O1, membersId: [W.A] });
        seedFile('file-s3', { workspaceId: 'space-3' });
        const epoch = await lease();
        for (const id of ['file-v2', 'file-s3']) {
            expect((await download(id, { leaseEpoch: epoch })).body).toEqual({ error: 'key_not_delegated' });
        }
        expect(recorded.downloads).toEqual([]);
    });

    test('borne de taille : 256 Kio en clair permis, un octet de plus refusé 413 file_too_large', async () => {
        seedFile('file-max', { size: BigInt(stored(262_144)) });
        seedFile('file-big', { size: BigInt(stored(262_145)) });
        seedFile('file-huge', { size: BigInt(stored(50_000_000)), iv: 'v2:4194304:AAECAwQFBgc=' });
        const epoch = await lease();
        expect((await download('file-max', { leaseEpoch: epoch })).status).toBe(200);
        const big = await download('file-big', { leaseEpoch: epoch });
        expect(big.status).toBe(413);
        expect(big.body).toEqual({ error: 'file_too_large' });
        expect((await download('file-huge', { leaseEpoch: epoch })).status).toBe(413);
        expect(recorded.downloads).toHaveLength(1);
    });

    test('ancien format (sans v2:) ou taille incohérente : invalid_body, aucun ticket', async () => {
        seedFile('file-v1', { iv: 'AAECAwQFBgcICQoL' });
        seedFile('file-tiny', { size: 3n });
        const epoch = await lease();
        for (const id of ['file-v1', 'file-tiny']) expect((await download(id, { leaseEpoch: epoch })).body).toEqual({ error: 'invalid_body' });
        expect(recorded.downloads).toEqual([]);
    });

    test('bail périmé : lease_conflict, aucun ticket', async () => {
        const epoch = await lease();
        expect((await download('file-1', { leaseEpoch: epoch + 1 })).body).toEqual({ error: 'lease_conflict' });
        expect(recorded.downloads).toEqual([]);
    });

    test('read_file interdit par la politique de l’org : tool_denied_by_policy, aucun ticket', async () => {
        await server.close();
        await start({ policy: { toolPolicy: { read_file: 'deny' } } });
        expect((await download('file-1')).body).toEqual({ error: 'tool_denied_by_policy' });
        expect(recorded.downloads).toEqual([]);
    });

    test('module IA coupé : ai_disabled, aucun ticket', async () => {
        const epoch = await lease();
        fake.rows('organization').find((o) => o.id === W.O1)!.activeModules = { ai: false };
        expect((await download('file-1', { leaseEpoch: epoch })).body).toEqual({ error: 'ai_disabled' });
        expect(recorded.downloads).toEqual([]);
    });

    test('blob absent du disque : not_found', async () => {
        await server.close();
        await start({ missingBlobs: [BLOB] });
        expect((await download('file-1')).body).toEqual({ error: 'not_found' });
    });

    test('corps strict et identifiant du chemin contrôlés', async () => {
        const epoch = await lease();
        expect((await download('file-1', { leaseEpoch: epoch, workspaceId: W.S1 })).body).toEqual({ error: 'invalid_body' });
        expect((await download('file-1', {})).body).toEqual({ error: 'invalid_body' });
        expect((await download('file%20x', { leaseEpoch: epoch })).body).toEqual({ error: 'invalid_body' });
        expect(recorded.downloads).toEqual([]);
    });
});

describe('plainSizeOfStored', () => {
    test('un morceau de 4 Mio : taille stockée − 16 ; plusieurs morceaux : 16 par morceau', () => {
        expect(plainSizeOfStored(IV, 16)).toBe(0);
        expect(plainSizeOfStored(IV, 1016)).toBe(1000);
        const chunk = 4_194_304;
        expect(plainSizeOfStored(IV, chunk + 16 + 100 + 16)).toBe(chunk + 100);
        expect(plainSizeOfStored(IV, 15)).toBeNull();
        expect(plainSizeOfStored('v1', 100)).toBeNull();
        expect(plainSizeOfStored('v2:0:AAECAwQFBgc=', 100)).toBeNull();
    });
});

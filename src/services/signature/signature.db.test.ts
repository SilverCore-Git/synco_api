import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import express, { type Request, type Response } from 'express';
import type { Server } from 'http';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// Intégration contre la base locale (cf. shareLinks.db.test.ts) : vraies règles d'accès, vrai cachet
// (AC de dev générée par scripts/signature-dev-ca.sh), faux synco_cdn.

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'signature-'));
const sealDir = path.join(storageDir, 'seal');
execFileSync('sh', [path.join(import.meta.dir, '../../../scripts/signature-dev-ca.sh'), sealDir], { stdio: 'ignore' });

const { privateKey } = crypto.generateKeyPairSync('ed25519');
const cdnCalls: { path: string; body: string }[] = [];
const fakeCdn = express();
fakeCdn.use(express.raw({ type: () => true }));
fakeCdn.use((req: Request, res: Response) => {
    cdnCalls.push({ path: req.path, body: Buffer.isBuffer(req.body) ? req.body.toString() : '' });
    res.status(204).end();
});
const fakeCdnServer: Server = await new Promise((resolve) => { const s = fakeCdn.listen(0, () => resolve(s)); });
const portOf = (server: Server) => { const a = server.address(); return typeof a === 'object' && a ? a.port : 0; };

delete process.env.CDN_INTERNAL_SECRET_FILE;
delete process.env.CDN_TICKET_PRIVATE_KEY_FILE;
delete process.env.SIGN_SEAL_KEY;
delete process.env.SIGN_SEAL_CERT_CHAIN;
Object.assign(process.env, {
    FM_DATA_DIR: storageDir,
    CDN_URL: 'https://cdn.test',
    CDN_INTERNAL_URL: `http://127.0.0.1:${portOf(fakeCdnServer)}`,
    CDN_INTERNAL_SECRET: crypto.randomBytes(32).toString('hex'),
    CDN_TICKET_KID: 'test-1',
    CDN_TICKET_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    CDN_MAX_FILE_BYTES: String(1024 ** 3),
    SIGN_SEAL_KEY_FILE: path.join(sealDir, 'seal.key'),
    SIGN_SEAL_CERT_CHAIN_FILE: path.join(sealDir, 'seal-chain.pem'),
});

(await import('@/cdn/cdnConfig.js')).reloadCdnConfig();
const { resetSignatureConfig, signatureConfig } = await import('./signatureConfig.js');
resetSignatureConfig();
const { prisma } = await import('@/lib/prisma.js');
const { createSystemRoles } = await import('@/services/roleService.js');
const svc = await import('./signatureService.js');
const transfers = await import('@/cdn/cdnTransfers.js');
const { relayRevocation } = await import('./relays.js');
const { parseDetachedCms, verifyCmsSignature } = await import('@embedpdf/core-signature');

const RUN = `sig-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const ALICE = `${RUN}-alice`;
const BOB = `${RUN}-bob`;
const CAROL = `${RUN}-carol`; // membre de l'org, hors de l'espace
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
const USERS = [OWNER, ALICE, BOB, CAROL];

const UID = Buffer.alloc(16, 7).toString('base64');
const DEK = Buffer.alloc(40, 3).toString('base64');
const v3Key = (manifest = 'bWFuaWZlc3Q=', dek = DEK) => `v3:${UID}:${dek}:${manifest}`;
const IV = 'v2:65536:AAAAAAAAAAA=';
const meta = { ip: '203.0.113.7', userAgent: 'test-agent' };

const newId = () => crypto.randomBytes(16).toString('base64url');
const newAuth = () => crypto.randomBytes(32).toString('base64url');
const authHashOf = (a: string) => crypto.createHash('sha256').update(Buffer.from(a, 'base64url')).digest('hex');
const inOneDay = () => new Date(Date.now() + 24 * 3600 * 1000);
const digestB64 = () => crypto.randomBytes(32).toString('base64');

async function createFile(ownerId: string, options: { mime?: string; key?: string } = {}) {
    const blobId = crypto.randomUUID();
    await fs.writeFile(path.join(storageDir, `${blobId}.enc`), Buffer.alloc(32, 1));
    return prisma.storedFile.create({
        data: {
            originalName: 'contrat.pdf', mimeType: options.mime ?? 'application/pdf', size: 32n, hash: 'h', blobId,
            encryptedFileKey: options.key ?? v3Key(), keyVersion: 1, iv: IV, ownerId, orgId: ORG, workspaceId: SPACE,
        },
    });
}

async function newRequest(actor: string, file: { id: string; blobId: string }, extra: Record<string, unknown> = {}) {
    const auth = newAuth();
    const id = newId();
    const result = await svc.createRequest(actor, ORG, {
        id, fileId: file.id, keyVersion: 1, wrappedSecret: 'c2VjcmV0', authHash: authHashOf(auth),
        wrappedDek: `s1:${Buffer.alloc(60, 1).toString('base64')}`, sealedMeta: 'c2VhbGVk', expiresAt: inOneDay(),
        baseBlobId: file.blobId, baseSha256: 'a'.repeat(64), baseLength: 1000, fieldName: `zone-${newId()}`, ...extra,
    });
    return { id, auth, result };
}

beforeAll(async () => {
    for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: '{"kty":"RSA"}' } });
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['files'] } });
    for (const userId of USERS) {
        await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
    }
    await createSystemRoles(ORG);
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: [OWNER, ALICE, BOB] } });
});

beforeEach(() => { cdnCalls.length = 0; });

afterAll(async () => {
    await prisma.cdnTransfer.deleteMany({ where: { orgId: ORG } });
    await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
    await prisma.organization.delete({ where: { id: ORG } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: USERS } } });
    await prisma.user.deleteMany({ where: { id: { in: USERS } } });
    await prisma.$disconnect();
    fakeCdnServer.close();
    await fs.rm(storageDir, { recursive: true, force: true });
});

describe('cachet', () => {
    test('signe une empreinte : CMS CAdES valide, chaîne du cachet incluse', async () => {
        const config = (await signatureConfig())!;
        expect(config.sealHash).toBe('sha256');
        const file = await createFile(ALICE);
        const digest = digestB64();
        const result = await svc.selfSign(ALICE, { fileId: file.id, digest, algorithm: 'sha256' }, meta);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const cms = new Uint8Array(Buffer.from(result.data.cms, 'base64'));
        const parsed = parseDetachedCms(cms);
        expect(Buffer.from(parsed.messageDigest).toString('base64')).toBe(digest);
        expect(parsed.signingCertificateV2).toBeTruthy();
        expect(parsed.certificates.length).toBe(2);
        expect(await verifyCmsSignature(cms)).toBe('valid');
    });

    test('mauvais algorithme ou longueur refusés, signature directe journalisée', async () => {
        const file = await createFile(ALICE);
        expect((await svc.selfSign(ALICE, { fileId: file.id, digest: digestB64(), algorithm: 'sha512' }, meta)).ok).toBe(false);
        expect((await svc.selfSign(ALICE, { fileId: file.id, digest: crypto.randomBytes(20).toString('base64'), algorithm: 'sha256' }, meta)).ok).toBe(false);
        expect((await svc.selfSign(ALICE, { fileId: file.id, digest: digestB64(), algorithm: 'sha256' }, meta)).ok).toBe(true);
        const events = await prisma.signatureEvent.findMany({ where: { fileId: file.id } });
        expect(events.map((e) => e.type)).toEqual(['SELF_SIGNED']);
        expect(events[0]!.userId).toBe(ALICE);
        expect(events[0]!.ip).toBe(meta.ip);
    });

    test('signature directe : écriture requise, PDF seulement', async () => {
        const file = await createFile(ALICE);
        const other = await createFile(ALICE, { mime: 'text/plain' });
        expect(await svc.selfSign(CAROL, { fileId: file.id, digest: digestB64(), algorithm: 'sha256' }, meta)).toMatchObject({ ok: false, status: 403 });
        expect(await svc.selfSign(ALICE, { fileId: other.id, digest: digestB64(), algorithm: 'sha256' }, meta)).toMatchObject({ ok: false, status: 400 });
    });
});

describe('demande de signature', () => {
    test('création : partage + écriture, PDF v3, version courante', async () => {
        const file = await createFile(ALICE);
        expect((await newRequest(BOB, file)).result).toMatchObject({ ok: false, status: 403 });
        expect((await newRequest(ALICE, await createFile(ALICE, { mime: 'image/png' }))).result).toMatchObject({ ok: false, status: 400 });
        expect((await newRequest(ALICE, await createFile(ALICE, { key: 'legacy' }))).result).toMatchObject({ ok: false, status: 409 });
        expect((await newRequest(ALICE, { id: file.id, blobId: crypto.randomUUID() })).result).toMatchObject({ ok: false, status: 409 });
        expect((await newRequest(ALICE, file, { expiresAt: new Date(Date.now() + 1000) })).result).toMatchObject({ ok: false, status: 400 });
        expect((await newRequest(ALICE, file)).result.ok).toBe(true);
    });

    test('verrou : une demande par zone, plus d\'édition, signature directe toujours possible', async () => {
        const file = await createFile(ALICE);
        expect((await newRequest(ALICE, file, { fieldName: 'Signature1', signerLabel: 'Jean' })).result.ok).toBe(true);
        expect((await newRequest(ALICE, file, { fieldName: 'Signature2' })).result.ok).toBe(true);
        expect((await newRequest(ALICE, file, { fieldName: 'Signature1' })).result).toMatchObject({ ok: false, status: 409, error: 'zone_already_requested' });
        expect((await svc.selfSign(ALICE, { fileId: file.id, digest: digestB64(), algorithm: 'sha256' }, meta)).ok).toBe(true);
        await expect(transfers.openReplaceTransfer(ALICE, file.id, {
            size: 100, partSize: 65552, encryptedFileKey: v3Key(), keyVersion: 1, iv: IV,
        })).rejects.toMatchObject({ status: 409, message: 'file_locked_for_signature' });
        const list = await svc.listForFile(BOB, ORG, file.id);
        expect(list.ok && list.data.locked).toBe(true);
        expect(list.ok && list.data.requests.map((r) => r.fieldName).sort()).toEqual(['Signature1', 'Signature2']);
        expect(list.ok && list.data.requests.find((r) => r.fieldName === 'Signature1')?.signerLabel).toBe('Jean');
    });

    test('public : mauvaise preuve = 404 journalisé ; ouverture avec ticket', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        expect(await svc.publicOpen(id, newAuth(), meta)).toMatchObject({ ok: false, status: 404 });
        expect(await prisma.signatureEvent.count({ where: { requestId: id, type: 'AUTH_FAILED' } })).toBe(1);

        const opened = await svc.publicOpen(id, auth, meta);
        expect(opened.ok).toBe(true);
        if (!opened.ok) return;
        expect(opened.data.blobId).toBe(file.blobId);
        expect(opened.data.encryptedFileKey).toBe(file.encryptedFileKey);
        expect(opened.data.seal.algorithm).toBe('sha256');
        expect(opened.data.download.ticket).toStartWith('sct1.');
    });

    test('public : cinq signatures au plus, nom journalisé', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        const sign = () => svc.publicSign(id, auth, { digest: digestB64(), algorithm: 'sha256', signerName: 'Jeanne Martin' }, meta);
        for (let i = 0; i < 5; i++) expect((await sign()).ok).toBe(true);
        expect(await sign()).toMatchObject({ ok: false, status: 429 });
        const events = await prisma.signatureEvent.findMany({ where: { requestId: id, type: 'DIGEST_SIGNED' } });
        expect(events.length).toBe(5);
        expect(events[0]!.signerName).toBe('Jeanne Martin');
        expect(events[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
    });

    test('public : envoi du PDF signé seulement après signature, même DEK', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        const upload = (key: string, size = 100, expectedBlobId = file.blobId) =>
            svc.publicUpload(id, auth, { expectedBlobId, size, partSize: 65552, encryptedFileKey: key, iv: 'v2:65536:BBBBBBBBBBB=' }, meta);
        expect(await upload(v3Key('bmV3'))).toMatchObject({ ok: false, status: 409 });
        await svc.publicSign(id, auth, { digest: digestB64(), algorithm: 'sha256', signerName: 'Jeanne Martin' }, meta);
        expect(await upload(v3Key('bmV3', Buffer.alloc(40, 4).toString('base64')))).toMatchObject({ ok: false, status: 400 });
        expect(await upload(v3Key('bmV3'), 32 + 9 * 1024 * 1024 + 16)).toMatchObject({ ok: false, status: 400 });
        expect(await upload(v3Key('bmV3'), 20)).toMatchObject({ ok: false, status: 400 });
        expect(await upload(v3Key('bmV3'), 100, crypto.randomUUID())).toMatchObject({ ok: false, status: 409, error: 'file_changed' });
        expect((await upload(v3Key('bmV3'))).ok).toBe(true);
    });

    test('finalisation : bascule, version préparée conservée, verrou levé, preuve et notification', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        await svc.publicSign(id, auth, { digest: digestB64(), algorithm: 'sha256', signerName: 'Jeanne Martin' }, meta);
        const ticket = await svc.publicUpload(id, auth, { expectedBlobId: file.blobId, size: 100, partSize: 65552, encryptedFileKey: v3Key('bmV3'), iv: 'v2:65536:BBBBBBBBBBB=' }, meta);
        expect(ticket.ok).toBe(true);
        if (!ticket.ok) return;
        const transfer = await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: ticket.data.tid } });
        expect(transfer.ownerId).toBe(ALICE);
        expect(transfer.signatureRequestId).toBe(id);

        const done = await transfers.completeTransfer(transfer.id, { tid: transfer.id, fid: transfer.blobId, size: 100, hash: 'h2' });
        expect(done.status).toBe(200);

        const after = await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } });
        expect(after.blobId).toBe(transfer.blobId);
        expect(after.encryptedFileKey).toBe(v3Key('bmV3'));
        const request = await prisma.signatureRequest.findUniqueOrThrow({ where: { id } });
        expect(request.status).toBe('SIGNED');
        expect(request.signedBlobId).toBe(transfer.blobId);
        // Le blob préparé n'est pas supprimé.
        expect(await fs.stat(path.join(storageDir, `${file.blobId}.enc`)).then(() => true)).toBe(true);
        expect(await prisma.signatureEvent.count({ where: { requestId: id, type: 'SIGNED' } })).toBe(1);
        const notifications = await prisma.notification.findMany({ where: { userId: ALICE }, select: { title: true, body: true, data: true } });
        const notified = notifications.find((n) => n.title === 'Document entièrement signé' && n.body.includes('Jeanne Martin'));
        expect(notified).toBeTruthy();
        expect((notified!.data as { route?: string }).route).toBe(`/${ORG}/${SPACE}/files?select=${file.id}`);

        // Plus de verrou ; la demande ne sert plus.
        expect(await svc.publicOpen(id, auth, meta)).toMatchObject({ ok: false, status: 404 });
        expect((await svc.selfSign(ALICE, { fileId: file.id, digest: digestB64(), algorithm: 'sha256' }, meta)).ok).toBe(true);
        const base = await svc.baseDownload(BOB, id);
        expect(base.ok && base.data.blobId).toBe(file.blobId);
    });

    test('plusieurs signataires : chacun sa zone, l\'un après l\'autre, sur la version à jour', async () => {
        const file = await createFile(ALICE);
        const first = await newRequest(ALICE, file, { fieldName: 'Signature1', signerLabel: 'Jean' });
        const second = await newRequest(ALICE, file, { fieldName: 'Signature2', signerLabel: 'Léa' });
        const signAndUpload = async (r: { id: string; auth: string }, name: string, expectedBlobId: string, size: number, manifest: string) => {
            await svc.publicSign(r.id, r.auth, { digest: digestB64(), algorithm: 'sha256', signerName: name }, meta);
            return svc.publicUpload(r.id, r.auth, { expectedBlobId, size, partSize: 65552, encryptedFileKey: v3Key(manifest), iv: 'v2:65536:BBBBBBBBBBB=' }, meta);
        };

        // Les deux ouvrent la même version ; Jean envoie le premier.
        const t1 = await signAndUpload(first, 'Jean Dupont', file.blobId, 100, 'b25l');
        expect(t1.ok).toBe(true);
        if (!t1.ok) return;
        expect((await transfers.completeTransfer(t1.data.tid, { tid: t1.data.tid, fid: (await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: t1.data.tid } })).blobId, size: 100, hash: 'h1' })).status).toBe(200);
        const v2 = await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } });
        // Le faux CDN n'écrit rien : le blob de la version signée est posé à la main.
        await fs.writeFile(path.join(storageDir, `${v2.blobId}.enc`), Buffer.alloc(100, 2));
        let notes = await prisma.notification.findMany({ where: { userId: ALICE }, orderBy: { createdAt: 'desc' }, take: 1 });
        expect(notes[0]!.body).toContain('Encore 1 signature en attente');

        // Léa a signé l'ancienne version : refus, elle rouvre (version de Jean) et resigne.
        expect(await signAndUpload(second, 'Léa Martin', file.blobId, 140, 'dHdv')).toMatchObject({ ok: false, status: 409, error: 'file_changed' });
        const reopened = await svc.publicOpen(second.id, second.auth, meta);
        expect(reopened.ok && reopened.data.blobId).toBe(v2.blobId);
        const t2 = await signAndUpload(second, 'Léa Martin', v2.blobId, 140, 'dHdv');
        expect(t2.ok).toBe(true);
        if (!t2.ok) return;
        const transfer2 = await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: t2.data.tid } });
        expect((await transfers.completeTransfer(transfer2.id, { tid: transfer2.id, fid: transfer2.blobId, size: 140, hash: 'h2' })).status).toBe(200);

        const requests = await prisma.signatureRequest.findMany({ where: { fileId: file.id } });
        expect(requests.every((r) => r.status === 'SIGNED')).toBe(true);
        expect((await svc.listForFile(ALICE, ORG, file.id)).ok).toBe(true);
        notes = await prisma.notification.findMany({ where: { userId: ALICE }, orderBy: { createdAt: 'desc' }, take: 1 });
        expect(notes[0]!.title).toBe('Document entièrement signé');
        // La version préparée reste ; la version intermédiaire (contenue dans la suivante) est supprimée.
        expect(await fs.stat(path.join(storageDir, `${file.blobId}.enc`)).then(() => true)).toBe(true);
    });

    test('signature directe pendant une demande : envoi admis après le cachet, même DEK', async () => {
        const file = await createFile(ALICE);
        expect((await newRequest(ALICE, file, { fieldName: 'Signature2' })).result.ok).toBe(true);
        const input = { fileId: file.id, expectedBlobId: file.blobId, size: 100, partSize: 65552, encryptedFileKey: v3Key('bWluZQ=='), iv: 'v2:65536:CCCCCCCCCCC=' };
        expect(await svc.selfUpload(ALICE, input)).toMatchObject({ ok: false, status: 409 });
        await svc.selfSign(ALICE, { fileId: file.id, digest: digestB64(), algorithm: 'sha256' }, meta);
        expect(await svc.selfUpload(CAROL, input)).toMatchObject({ ok: false, status: 403 });
        expect(await svc.selfUpload(ALICE, { ...input, encryptedFileKey: v3Key('bWluZQ==', Buffer.alloc(40, 9).toString('base64')) })).toMatchObject({ ok: false, status: 400 });
        const ticket = await svc.selfUpload(ALICE, input);
        expect(ticket.ok).toBe(true);
        if (!ticket.ok) return;
        const transfer = await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: ticket.data.tid } });
        expect(transfer.selfSigned).toBe(true);
        expect((await transfers.completeTransfer(transfer.id, { tid: transfer.id, fid: transfer.blobId, size: 100, hash: 'h3' })).status).toBe(200);
        const after = await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } });
        expect(after.blobId).toBe(transfer.blobId);
        // La demande reste en attente, et son signataire ouvre la version signée.
        const list = await svc.listForFile(ALICE, ORG, file.id);
        expect(list.ok && list.data.locked).toBe(true);
    });

    test('une édition finalisée pendant la demande est refusée', async () => {
        const file = await createFile(ALICE);
        const ticket = await transfers.openReplaceTransfer(ALICE, file.id, { size: 100, partSize: 65552, encryptedFileKey: v3Key(), keyVersion: 1, iv: IV });
        expect((await newRequest(ALICE, file)).result.ok).toBe(true);
        const transfer = await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: ticket.tid } });
        const done = await transfers.completeTransfer(transfer.id, { tid: transfer.id, fid: transfer.blobId, size: 100, hash: 'h2' });
        expect(done).toMatchObject({ status: 409, body: { error: 'file_locked_for_signature' } });
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: file.id } })).blobId).toBe(file.blobId);
    });

    test('annulation : gestionnaire seulement, tickets révoqués, lien coupé', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        expect(await svc.cancelRequest(BOB, id, meta)).toMatchObject({ ok: false, status: 404 });
        expect((await svc.getSecret(OWNER, id)).ok).toBe(true);
        expect((await svc.cancelRequest(OWNER, id, meta)).ok).toBe(true);
        expect(cdnCalls.some((c) => c.path === '/internal/v1/revocations' && c.body.includes(`sig:${id}`))).toBe(true);
        expect(await svc.publicOpen(id, auth, meta)).toMatchObject({ ok: false, status: 404 });
        expect((await svc.cancelRequest(ALICE, id, meta)).ok).toBe(false);
        expect((await newRequest(ALICE, file)).result.ok).toBe(true);
    });

    test('expirée : plus de verrou ni d\'accès', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        await prisma.signatureRequest.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });
        expect(await svc.publicOpen(id, auth, meta)).toMatchObject({ ok: false, status: 404 });
        const list = await svc.listForFile(ALICE, ORG, file.id);
        expect(list.ok && list.data.requests[0]!.status).toBe('EXPIRED');
        expect(list.ok && list.data.locked).toBe(false);
    });

    test('créateur privé du droit d\'écriture : lien inutilisable', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        await prisma.workSpace.update({ where: { id: SPACE }, data: { membersId: [OWNER, BOB] } });
        await prisma.storedFile.update({ where: { id: file.id }, data: { ownerId: BOB } });
        expect(await svc.publicOpen(id, auth, meta)).toMatchObject({ ok: false, status: 404 });
        await prisma.workSpace.update({ where: { id: SPACE }, data: { membersId: [OWNER, ALICE, BOB] } });
    });

    test('preuve : propriétaire du fichier ou au-dessus, avec IP', async () => {
        const file = await createFile(ALICE);
        const { id, auth } = await newRequest(ALICE, file);
        await svc.publicSign(id, auth, { digest: digestB64(), algorithm: 'sha256', signerName: 'Jeanne Martin' }, meta);
        expect(await svc.proofForFile(BOB, file.id)).toMatchObject({ ok: false, status: 404 });
        const proof = await svc.proofForFile(OWNER, file.id);
        expect(proof.ok).toBe(true);
        if (!proof.ok) return;
        expect(proof.data.events.map((e) => e.type)).toEqual(['CREATED', 'DIGEST_SIGNED']);
        expect(proof.data.events[1]!.ip).toBe(meta.ip);
        expect(proof.data.seal?.certificateChain.length).toBe(2);
    });
});

describe('relais de révocation', () => {
    test('hôte hors liste refusé sans appel réseau', async () => {
        const config = (await signatureConfig())!;
        const relay = await relayRevocation(config, { kind: 'crl', url: 'http://169.254.169.254/latest/meta-data' });
        expect(relay.status).toBe(403);
    });
});

import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test';
import express, { NextFunction, Request, Response } from 'express';
import type { Server } from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// Intégration contre la base locale : vraies routes, vrai écouteur des
// rappels, faux synco_cdn (qui vérifie la signature HMAC de ce qu'il reçoit).
// Le CDN écrit les blobs : le test les écrit lui-même avant de rappeler
// /complete, comme le ferait le CDN.
//
// Lancer contre un schéma isolé pour ne pas toucher aux données de dev :
//   DATABASE_URL="postgresql://…/synco?schema=synco_cdn_test" bunx prisma db push
//   DATABASE_URL="postgresql://…/synco?schema=synco_cdn_test" bun test src/cdn

const emitted: { room: string; event: string; payload: any }[] = [];
mock.module('@/websocket/ws.js', () => ({
    io: { to: (room: string) => ({ emit: (event: string, payload: any) => { emitted.push({ room, event, payload }); } }) },
    // Stub ajouté pour compatibilité avec les autres fichiers mockant ce même
    // module (voir src/security/support-feature.db.test.ts) : bun:test
    // partage le registre de mocks entre tous les fichiers d'une exécution.
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdn-transfers-'));
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const SECRET_HEX = crypto.randomBytes(32).toString('hex');
const SECRET = Buffer.from(SECRET_HEX, 'hex');

// Faux CDN : enregistre les appels internes signés.
const cdnCalls: { method: string; path: string; body: string; signed: boolean }[] = [];
const { verifyInternal, signInternal } = await import('./internalAuth.js');
const fakeCdn = express();
fakeCdn.use(express.raw({ type: () => true }));
fakeCdn.use((req: Request, res: Response) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const signed = verifyInternal(SECRET, req.method, req.path, req.header('x-synco-timestamp'), req.header('x-synco-signature'), body);
    cdnCalls.push({ method: req.method, path: req.path, body: body.toString(), signed });
    res.status(signed ? 204 : 403).end();
});
const fakeCdnServer: Server = await new Promise((resolve) => { const s = fakeCdn.listen(0, () => resolve(s)); });
const portOf = (server: Server) => { const a = server.address(); return typeof a === 'object' && a ? a.port : 0; };

// Les *_FILE d'un .env de développement primeraient sur les valeurs de test.
delete process.env.CDN_INTERNAL_SECRET_FILE;
delete process.env.CDN_TICKET_PRIVATE_KEY_FILE;
Object.assign(process.env, {
    FM_DATA_DIR: storageDir,
    CDN_URL: 'https://cdn.test',
    CDN_INTERNAL_URL: `http://127.0.0.1:${portOf(fakeCdnServer)}`,
    CDN_INTERNAL_SECRET: SECRET_HEX,
    CDN_TICKET_KID: 'test-1',
    CDN_TICKET_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    CDN_MAX_FILE_BYTES: String(1024 ** 3),
});

(await import('./cdnConfig.js')).reloadCdnConfig();
const { prisma } = await import('@/lib/prisma.js');
const { default: cdnRouter } = await import('./cdnRoutes.js');
const { createCdnCallbackApp } = await import('./cdnInternalServer.js');
const { revokeUserTickets } = await import('./cdnClient.js');
const { expireTransfers, sweepOrphanBlobs, ORPHAN_MIN_AGE_MS } = await import('./cdnMaintenance.js');
const { MAX_OPEN_TRANSFERS_PER_USER } = await import('./storageQuota.js');

const RUN = `cdn-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const MEMBER = `${RUN}-member`;
const OUTSIDER = `${RUN}-outsider`;
const ORG = `${RUN}-org`;
const SMALL_ORG = `${RUN}-small`;
const SPACE = `${RUN}-space`;

// Format v2 : morceaux de 64 Kio en clair, 64 Kio + 16 chiffrés ; une part = 4 morceaux.
const CHUNK = 64 * 1024;
const IV = `v2:${CHUNK}:${Buffer.alloc(8, 7).toString('base64')}`;
const PART = (CHUNK + 16) * 4;

let api: Server;
let callbacks: Server;
let apiUrl = '';
let callbackUrl = '';

const call = (user: string, url: string, init: RequestInit = {}) =>
    fetch(`${apiUrl}${url}`, { ...init, headers: { 'x-test-user': user, ...(init.headers || {}) } });
const postJson = (user: string, url: string, body: unknown) =>
    call(user, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

/** Rappel signé, comme l'émet synco_cdn (api_client.rs). */
function callback(urlPath: string, body: object | string, secret = SECRET) {
    const raw = typeof body === 'string' ? body : JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    return fetch(`${callbackUrl}${urlPath}`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-synco-timestamp': String(ts),
            'x-synco-signature': signInternal(secret, 'POST', urlPath, ts, raw),
        },
        body: raw,
    });
}

const encryptedSize = (plain: number) => plain + Math.max(1, Math.ceil(plain / CHUNK)) * 16;

function decodeTicket(ticket: string) {
    const [prefix, kid, payload, signature] = ticket.split('.');
    const message = Buffer.concat([Buffer.from('synco-cdn-ticket\0', 'latin1'), Buffer.from(`${prefix}.${kid}.${payload}`)]);
    expect(crypto.verify(null, message, publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(kid).toBe('test-1');
    return JSON.parse(Buffer.from(payload, 'base64url').toString());
}

const openUpload = (user: string, extra: Record<string, unknown> = {}) => postJson(user, '/api/cdn/transfers/uploads', {
    orgId: ORG, workspaceId: SPACE, fileName: 'rapport.pdf', mimeType: 'application/pdf',
    size: encryptedSize(300_000), partSize: PART, encryptedFileKey: 'wrapped-key', keyVersion: 1, iv: IV, ...extra,
});

/** Ce que fait le CDN : blob écrit puis rappel /complete. */
async function cdnFinishes(open: { tid: string; size: number }, claims: { fid: string }) {
    await fs.writeFile(path.join(storageDir, `${claims.fid}.enc`), crypto.randomBytes(open.size));
    return callback(`/internal/cdn/uploads/${open.tid}/complete`, {
        tid: open.tid, fid: claims.fid, size: open.size, hash: `sha256p:${'ab'.repeat(32)}`,
    });
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

beforeAll(async () => {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/api/cdn', cdnRouter);
    api = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    callbacks = await new Promise((resolve) => { const s = createCdnCallbackApp().listen(0, '127.0.0.1', () => resolve(s)); });
    apiUrl = `http://127.0.0.1:${portOf(api)}`;
    callbackUrl = `http://127.0.0.1:${portOf(callbacks)}`;

    for (const id of [OWNER, MEMBER, OUTSIDER]) {
        await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
    }
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['files'], maxStorage: 0n } });
    await prisma.organization.create({ data: { id: SMALL_ORG, ownerId: OWNER, name: 'Petite', features: ['files'], maxStorage: 1_000_000n } });
    await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWNER, role: 'OWNER' } });
    await prisma.orgMember.create({ data: { organizationId: SMALL_ORG, userId: OWNER, role: 'OWNER' } });
    await prisma.orgMember.create({ data: { organizationId: ORG, userId: MEMBER, role: 'MEMBER' } });
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: [OWNER, MEMBER] } });
});

afterAll(async () => {
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await new Promise<void>((resolve) => callbacks.close(() => resolve()));
    await new Promise<void>((resolve) => fakeCdnServer.close(() => resolve()));
    await prisma.cdnTransfer.deleteMany({ where: { orgId: { in: [ORG, SMALL_ORG] } } });
    await prisma.storedFile.deleteMany({ where: { orgId: { in: [ORG, SMALL_ORG] } } });
    await prisma.workSpace.deleteMany({ where: { id: SPACE } });
    await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, SMALL_ORG] } } });
    await prisma.organization.deleteMany({ where: { id: { in: [ORG, SMALL_ORG] } } });
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, MEMBER, OUTSIDER] } } });
    await prisma.$disconnect();
    await fs.rm(storageDir, { recursive: true, force: true });
});

describe('envoi d\'un nouveau fichier', () => {
    let open: any;
    let claims: any;

    test('ouverture : ticket signé, géométrie du CDN, quota réservé', async () => {
        const res = await openUpload(OWNER);
        expect(res.status).toBe(201);
        open = await res.json() as any;
        claims = decodeTicket(open.ticket);

        expect(open.cdnUrl).toBe('https://cdn.test');
        expect(open.partCount).toBe(Math.ceil(open.size / PART));
        expect(claims).toMatchObject({ op: 'up', tid: open.tid, sub: OWNER, size: open.size, psz: PART });
        expect(claims.fid).not.toBe(open.fileId); // blob ≠ identité du fichier
        expect(claims.exp - claims.iat).toBe(3600);

        const row = await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.tid } });
        expect(row.status).toBe('OPEN');
        expect(row.blobId).toBe(claims.fid);
    });

    test('rappel mal signé : 403, rien n\'est créé', async () => {
        const res = await callback(`/internal/cdn/uploads/${open.tid}/complete`,
            { tid: open.tid, fid: claims.fid, size: open.size, hash: `sha256p:${'ab'.repeat(32)}` }, crypto.randomBytes(32));
        expect(res.status).toBe(403);
        expect(await prisma.storedFile.findUnique({ where: { id: open.fileId } })).toBeNull();
    });

    test('finalisation : StoredFile créé avec l\'id annoncé, événement émis', async () => {
        const res = await cdnFinishes(open, claims);
        expect(res.status).toBe(201);
        const meta = await res.json() as any;
        expect(meta).toMatchObject({
            id: open.fileId, blobId: claims.fid, size: open.size, mimeType: 'application/pdf',
            originalName: 'rapport.pdf', iv: IV, encryptedFileKey: 'wrapped-key', workspaceId: SPACE,
        });
        expect(emitted.some((e) => e.event === 'file-added' && e.room === `space:${SPACE}` && e.payload.file.id === open.fileId)).toBe(true);
        expect((await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.tid } })).status).toBe('COMPLETED');
    });

    test('rappel rejoué (réponse perdue) : même fichier, pas de doublon', async () => {
        const res = await cdnFinishes(open, claims);
        expect(res.status).toBe(200);
        expect((await res.json() as any).id).toBe(open.fileId);
        expect(await prisma.storedFile.count({ where: { blobId: claims.fid } })).toBe(1);
    });

    test('métadonnées : ticket de téléchargement lié à la taille et au mtime du blob', async () => {
        const res = await call(OWNER, `/api/cdn/meta/${open.fileId}`);
        expect(res.status).toBe(200);
        const meta = await res.json() as any;
        expect(meta.download.url).toBe(`https://cdn.test/v1/files/${claims.fid}`);
        const down = decodeTicket(meta.download.ticket);
        const stats = await fs.stat(path.join(storageDir, `${claims.fid}.enc`), { bigint: true });
        expect(down).toMatchObject({ op: 'down', fid: claims.fid, sub: OWNER, size: open.size, mtime: stats.mtimeNs.toString() });
        expect(down.exp - down.iat).toBe(900);
    });

    test('un utilisateur hors de l\'organisation n\'obtient ni métadonnées ni ticket', async () => {
        expect((await call(OUTSIDER, `/api/cdn/meta/${open.fileId}`)).status).toBe(403);
    });

    test('remplacement du contenu : nouveau blob, ancien supprimé, même identité', async () => {
        const res = await postJson(OWNER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, {
            size: encryptedSize(10_000), partSize: PART, encryptedFileKey: 'wrapped-key-2', keyVersion: 2, iv: IV,
        });
        expect(res.status).toBe(201);
        const replace = await res.json() as any;
        const replaceClaims = decodeTicket(replace.ticket);
        expect(replace.fileId).toBe(open.fileId);

        const done = await cdnFinishes(replace, replaceClaims);
        expect(done.status).toBe(200);
        const file = await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } });
        expect(file.blobId).toBe(replaceClaims.fid);
        expect(Number(file.size)).toBe(replace.size);
        expect(file.keyVersion).toBe(2);
        expect(await exists(path.join(storageDir, `${claims.fid}.enc`))).toBe(false);
        expect(await exists(path.join(storageDir, `${replaceClaims.fid}.enc`))).toBe(true);
        expect(emitted.some((e) => e.event === 'file-updated' && e.payload.file.id === open.fileId)).toBe(true);
    });

    test('remplacer le fichier d\'un autre sans droit d\'écriture : refusé', async () => {
        const res = await postJson(OUTSIDER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, {
            size: encryptedSize(10), partSize: PART, encryptedFileKey: 'k', keyVersion: 1, iv: IV,
        });
        expect(res.status).toBe(403);
    });

    const replaceBody = (extra: Record<string, unknown> = {}) => ({
        size: encryptedSize(10_000), partSize: PART, encryptedFileKey: 'wrapped-key-3', keyVersion: 2, iv: IV, ...extra,
    });

    test('remplacement avec expectedBlobId périmé : 409 file_changed dès l\'ouverture, droit contrôlé avant', async () => {
        const before = await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } });
        const stale = await postJson(OWNER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, replaceBody({ expectedBlobId: 'ancien-blob' }));
        expect(stale.status).toBe(409);
        expect((await stale.json() as any).error).toBe('file_changed');
        // Sans droit d'écriture : 403, jamais l'état du fichier.
        expect((await postJson(OUTSIDER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, replaceBody({ expectedBlobId: 'ancien-blob' }))).status).toBe(403);
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } })).blobId).toBe(before.blobId);
    });

    test('TOCTOU : le fichier change entre l\'ouverture et la finalisation, rien n\'est écrit (409 file_changed)', async () => {
        const base = await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } });
        const first = await (await postJson(OWNER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, replaceBody({ expectedBlobId: base.blobId }))).json() as any;
        const second = await (await postJson(OWNER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, replaceBody({ expectedBlobId: base.blobId }))).json() as any;
        const firstClaims = decodeTicket(first.ticket);
        const secondClaims = decodeTicket(second.ticket);

        expect((await cdnFinishes(second, secondClaims)).status).toBe(200);
        const afterSecond = await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } });
        expect(afterSecond.blobId).toBe(secondClaims.fid);

        // La première édition, lue sur l'ancien contenu, finalise après : refusée, le contenu de la seconde reste.
        const late = await cdnFinishes(first, firstClaims);
        expect(late.status).toBe(409);
        expect((await late.json() as any).error).toBe('file_changed');
        expect((await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } })).blobId).toBe(secondClaims.fid);
        expect((await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: first.tid } })).status).toBe('ABORTED');
        // Sans expectedBlobId : comportement inchangé (dernier écrit gagne).
        const free = await (await postJson(OWNER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, replaceBody())).json() as any;
        expect((await cdnFinishes(free, decodeTicket(free.ticket))).status).toBe(200);
    });

    test('plan d\'action : le remplacement réserve le fichier à l\'ouverture et enregistre la sortie à la finalisation (12 §8.5)', async () => {
        const planHeader = await import('@/services/aiRuntime/actionPlanHeader.js');
        const recorded: Array<{ id: string; spaceId?: string }> = [];
        const spy = spyOn(planHeader, 'recordPlanUploadFinalized').mockImplementation(async (_owner: string, out: { id: string; spaceId?: string }) => { recorded.push(out); });
        try {
            const t = await (await postJson(OWNER, `/api/cdn/transfers/uploads/replace/${open.fileId}`, replaceBody())).json() as any;
            expect((await cdnFinishes(t, decodeTicket(t.ticket))).status).toBe(200);
            expect(recorded).toEqual([{ id: open.fileId, spaceId: SPACE }]);
        } finally { spy.mockRestore(); }
    });

    test('déplacement vers le dossier d\'une autre organisation : refusé', async () => {
        const foreign = await prisma.folder.create({ data: { name: 'Ailleurs', orgId: SMALL_ORG, ownerId: OWNER } });
        const res = await call(OWNER, `/api/cdn/meta/${open.fileId}`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ update: { folderId: foreign.id } }),
        });
        expect(res.status).toBe(403);
        await prisma.folder.delete({ where: { id: foreign.id } });
        const renamed = await call(OWNER, `/api/cdn/meta/${open.fileId}`, {
            method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ update: { originalName: 'final.pdf' } }),
        });
        expect(renamed.status).toBe(200);
    });

    test('suppression : ligne et blob', async () => {
        const blobId = (await prisma.storedFile.findUniqueOrThrow({ where: { id: open.fileId } })).blobId;
        expect((await call(OWNER, `/api/cdn/${open.fileId}`, { method: 'DELETE' })).status).toBe(200);
        expect(await prisma.storedFile.findUnique({ where: { id: open.fileId } })).toBeNull();
        expect(await exists(path.join(storageDir, `${blobId}.enc`))).toBe(false);
    });
});

describe('salon d\'organisation (hors espace)', () => {
    test('les métadonnées indiquent le salon, dont la clé emballe la DEK', async () => {
        const category = await prisma.category.create({ data: { name: 'Cat', index: 0, ownerId: OWNER, organizationId: ORG, membersId: [OWNER] } });
        const thread = await prisma.thread.create({ data: { name: 'Général', type: 'text', index: 0, categoryId: category.id, ownerId: OWNER, organizationId: ORG, membersId: [OWNER] } });
        const message = await prisma.message.create({ data: { threadId: thread.id, senderId: OWNER, content: 'x', nonce: 'n' } });

        const open = await (await openUpload(OWNER, { workspaceId: undefined, messageId: message.id })).json() as any;
        const done = await (await cdnFinishes(open, decodeTicket(open.ticket))).json() as any;
        const meta = await (await call(OWNER, `/api/cdn/meta/${done.id}`)).json() as any;
        expect(meta.threadId).toBe(thread.id);
        expect(meta.workspaceId).toBeNull();

        await prisma.storedFile.deleteMany({ where: { messageId: message.id } });
        await prisma.message.delete({ where: { id: message.id } });
        await prisma.thread.delete({ where: { id: thread.id } });
        await prisma.category.delete({ where: { id: category.id } });
    });
});

describe('validation de l\'ouverture', () => {
    test('format de chiffrement autre que v2 : 400', async () => {
        expect((await openUpload(OWNER, { iv: 'AAAAAAAAAAAAAAAA' })).status).toBe(400);
    });

    test('part qui ne contient pas un nombre entier de morceaux chiffrés : 400', async () => {
        expect((await openUpload(OWNER, { partSize: PART + 1 })).status).toBe(400);
    });

    test('taille impossible pour un chiffré (moins d\'un tag) : 400', async () => {
        expect((await openUpload(OWNER, { size: 10 })).status).toBe(400);
    });

    test('au-delà de CDN_MAX_FILE_BYTES : 400', async () => {
        expect((await openUpload(OWNER, { size: 1024 ** 3 + PART })).status).toBe(400);
    });

    test('champ inconnu (isE2EE, hash…) : 400', async () => {
        expect((await openUpload(OWNER, { hash: 'x' })).status).toBe(400);
    });

    test('organisation dont on n\'est pas membre : 403', async () => {
        expect((await openUpload(OUTSIDER)).status).toBe(403);
    });
});

describe('quota', () => {
    test('ouvertures simultanées : la limite n\'est jamais dépassée ensemble', async () => {
        // 1 000 000 octets autorisés, 10 envois de 300 000 en parallèle : 3 passent.
        const size = 300_000 - (300_000 % (CHUNK + 16));
        const results = await Promise.all(Array.from({ length: 10 }, () => openUpload(OWNER, { orgId: SMALL_ORG, workspaceId: undefined, size })));
        const statuses = results.map((r) => r.status).sort();
        expect(statuses.filter((s) => s === 201).length).toBe(3);
        expect(statuses.filter((s) => s === 403).length).toBe(7);
        const reserved = await prisma.cdnTransfer.aggregate({ where: { orgId: SMALL_ORG, status: 'OPEN' }, _sum: { size: true } });
        expect(Number(reserved._sum.size)).toBeLessThanOrEqual(1_000_000);
    });

    test('annulation notifiée par le CDN : quota libéré, rappel tardif refusé', async () => {
        const open = await prisma.cdnTransfer.findFirstOrThrow({ where: { orgId: SMALL_ORG, status: 'OPEN' } });
        expect((await callback(`/internal/cdn/uploads/${open.id}/abort`, {})).status).toBe(204);
        expect((await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.id } })).status).toBe('ABORTED');

        const size = 300_000 - (300_000 % (CHUNK + 16));
        expect((await openUpload(OWNER, { orgId: SMALL_ORG, workspaceId: undefined, size })).status).toBe(201);

        const late = await callback(`/internal/cdn/uploads/${open.id}/complete`, {
            tid: open.id, fid: open.blobId, size: Number(open.size), hash: `sha256p:${'ab'.repeat(32)}`,
        });
        expect(late.status).toBe(409);
        expect((await callback(`/internal/cdn/uploads/${crypto.randomUUID()}/abort`, {})).status).toBe(404);
    });

    test(`au plus ${MAX_OPEN_TRANSFERS_PER_USER} envois ouverts par utilisateur`, async () => {
        const already = await prisma.cdnTransfer.count({ where: { ownerId: MEMBER, status: 'OPEN' } });
        const statuses: number[] = [];
        for (let i = already; i <= MAX_OPEN_TRANSFERS_PER_USER; i++) statuses.push((await openUpload(MEMBER)).status);
        expect(statuses[statuses.length - 1]).toBe(429);
        expect(statuses.slice(0, -1).every((s) => s === 201)).toBe(true);
        await prisma.cdnTransfer.updateMany({ where: { ownerId: MEMBER }, data: { status: 'ABORTED' } });
    });
});

describe('cohérence des rappels', () => {
    test('taille différente de celle du ticket : 409 et transfert annulé', async () => {
        const open = await (await openUpload(OWNER)).json() as any;
        const claims = decodeTicket(open.ticket);
        const res = await callback(`/internal/cdn/uploads/${open.tid}/complete`, {
            tid: open.tid, fid: claims.fid, size: open.size + 1, hash: `sha256p:${'ab'.repeat(32)}`,
        });
        expect(res.status).toBe(409);
        expect((await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.tid } })).status).toBe('ABORTED');
    });

    test('corps sans rapport avec le chemin : 400', async () => {
        const tid = crypto.randomUUID();
        const res = await callback(`/internal/cdn/uploads/${tid}/complete`, {
            tid: crypto.randomUUID(), fid: crypto.randomUUID(), size: 1, hash: `sha256p:${'ab'.repeat(32)}`,
        });
        expect(res.status).toBe(400);
    });

    test('transfert inconnu : 409 (le CDN supprime le blob)', async () => {
        const tid = crypto.randomUUID();
        const res = await callback(`/internal/cdn/uploads/${tid}/complete`, {
            tid, fid: crypto.randomUUID(), size: 1, hash: `sha256p:${'ab'.repeat(32)}`,
        });
        expect(res.status).toBe(409);
    });
});

describe('renouvellement', () => {
    test('le propriétaire obtient un nouveau ticket pour le même transfert', async () => {
        const open = await (await openUpload(MEMBER)).json() as any;
        const res = await call(MEMBER, `/api/cdn/transfers/uploads/${open.tid}/renew`, { method: 'POST' });
        expect(res.status).toBe(200);
        const renewed = await res.json() as any;
        expect(renewed.tid).toBe(open.tid);
        expect(decodeTicket(renewed.ticket)).toMatchObject({ tid: open.tid, fid: decodeTicket(open.ticket).fid });
        expect((await call(OWNER, `/api/cdn/transfers/uploads/${open.tid}/renew`, { method: 'POST' })).status).toBe(404);
    });

    test('droits retirés pendant l\'envoi : 403, annulation ici et côté CDN', async () => {
        const open = await (await openUpload(MEMBER)).json() as any;
        // Module Fichiers retiré de l'abonnement (les permissions de rôle,
        // elles, sont en cache 30 s : un vrai renouvellement arrive bien après).
        await prisma.organization.update({ where: { id: ORG }, data: { features: [] } });
        cdnCalls.length = 0;

        const res = await call(MEMBER, `/api/cdn/transfers/uploads/${open.tid}/renew`, { method: 'POST' });
        await prisma.organization.update({ where: { id: ORG }, data: { features: ['files'] } });
        expect(res.status).toBe(403);
        expect((await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.tid } })).status).toBe('ABORTED');
        await Bun.sleep(50);
        expect(cdnCalls).toContainEqual({ method: 'DELETE', path: `/internal/v1/uploads/${open.tid}`, body: '', signed: true });
    });
});

describe('appels vers le CDN', () => {
    test('révocation des tickets d\'un utilisateur, signée', async () => {
        cdnCalls.length = 0;
        expect(await revokeUserTickets(OUTSIDER)).toBe(true);
        expect(cdnCalls).toHaveLength(1);
        expect(cdnCalls[0]).toMatchObject({ method: 'POST', path: '/internal/v1/revocations', signed: true });
        expect(JSON.parse(cdnCalls[0].body).sub).toBe(OUTSIDER);
    });
});

describe('entretien', () => {
    test('transferts ouverts expirés depuis longtemps : abandonnés', async () => {
        const open = await (await openUpload(OWNER)).json() as any;
        expect(await expireTransfers(Date.now() + 5 * 60 * 60 * 1000)).toBeGreaterThan(0);
        expect((await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.tid } })).status).toBe('ABORTED');
    });

    test('blobs orphelins anciens supprimés, blobs référencés ou récents conservés', async () => {
        const open = await (await openUpload(OWNER)).json() as any;
        const claims = decodeTicket(open.ticket);
        const done = await (await cdnFinishes(open, claims)).json() as any;

        const orphan = path.join(storageDir, `${crypto.randomUUID()}.enc`);
        const recent = path.join(storageDir, `${crypto.randomUUID()}.enc`);
        const other = path.join(storageDir, 'revocations.json');
        await Promise.all([fs.writeFile(orphan, 'x'), fs.writeFile(recent, 'x'), fs.writeFile(other, '{}')]);
        const old = new Date(Date.now() - ORPHAN_MIN_AGE_MS - 60_000);
        await fs.utimes(orphan, old, old);
        await fs.utimes(path.join(storageDir, `${done.blobId}.enc`), old, old);
        await fs.utimes(other, old, old);

        expect(await sweepOrphanBlobs()).toBe(1);
        expect(await exists(orphan)).toBe(false);
        expect(await exists(recent)).toBe(true);
        expect(await exists(other)).toBe(true);
        expect(await exists(path.join(storageDir, `${done.blobId}.enc`))).toBe(true);
    });
});

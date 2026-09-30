import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { NextFunction, Request, Response } from 'express';
import type { Server } from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// Intégration HTTP contre la base locale (cf. aiSessionsE2ee.test.ts) :
// vraies routes CDN, vrai FileManager dans un répertoire temporaire. ws.ts
// ouvre un port dès son import : remplacé par un io factice qui enregistre
// les événements émis.
const emitted: { room: string; event: string; payload: any }[] = [];
mock.module('@/websocket/ws.js', () => ({
    io: { to: (room: string) => ({ emit: (event: string, payload: any) => { emitted.push({ room, event, payload }); } }) },
}));

const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdn-routes-'));
process.env.FM_DATA_DIR = storageDir;

const { prisma } = await import('@/lib/prisma.js');
const { default: cdnRouter } = await import('./cdnRoutes.js');

const RUN = `usr-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const OTHER = `${RUN}-other`;
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
const PART = 64 * 1024;

let server: Server;
let baseUrl = '';

const call = (user: string, url: string, init: RequestInit = {}) =>
    fetch(`${baseUrl}${url}`, { ...init, headers: { 'x-test-user': user, ...(init.headers || {}) } });

const postJson = (user: string, url: string, body: unknown) =>
    call(user, url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

const putPart = (user: string, uploadId: string, index: number, bytes: Buffer) =>
    call(user, `/cdn/uploads/${uploadId}/parts/${index}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes,
    });

const body = (res: globalThis.Response): Promise<any> => res.json();

const partOf = (data: Buffer, i: number) => data.subarray(i * PART, Math.min(data.length, (i + 1) * PART));

async function chunkedUpload(user: string, data: Buffer, extra: Record<string, unknown>) {
    const init = await postJson(user, '/cdn/uploads', {
        orgId: ORG, fileName: 'fichier.bin', size: data.length, partSize: PART, ...extra,
    });
    expect(init.status).toBe(201);
    const session = await body(init);
    const order = [...Array(session.partCount).keys()].reverse();
    const results = await Promise.all(order.map((i) => putPart(user, session.uploadId, i, partOf(data, i))));
    for (const r of results) expect(r.status).toBe(204);
    const complete = await call(user, `/cdn/uploads/${session.uploadId}/complete`, { method: 'POST' });
    return { session, complete };
}

beforeAll(async () => {
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/cdn', cdnRouter);
    await new Promise<void>((resolve) => { server = app.listen(0, () => resolve()); });
    const address = server.address();
    baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

    await prisma.user.create({ data: { id: OWNER, email: `${OWNER}@test.local`, name: 'Owner' } });
    await prisma.user.create({ data: { id: OTHER, email: `${OTHER}@test.local`, name: 'Other' } });
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['files'], maxStorage: 0n } });
    await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWNER, role: 'OWNER' } });
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: [OWNER] } });
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
    await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
    await prisma.organization.delete({ where: { id: ORG } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, OTHER] } } });
    await prisma.$disconnect();
    await fs.rm(storageDir, { recursive: true, force: true });
});

describe('upload par morceaux (E2EE)', () => {

    let fileId = '';
    const data = crypto.randomBytes(PART * 3 + 777);

    test('parts envoyées en parallèle dans le désordre, fichier stocké tel quel', async () => {
        const { session, complete } = await chunkedUpload(OWNER, data, {
            workspaceId: SPACE, mimeType: 'application/pdf', isE2EE: true,
            encryptedFileKey: 'wrapped-key', keyVersion: 1, iv: 'v2:65536:AAAAAAAAAAA=',
        });
        expect(session.partCount).toBe(4);
        expect(complete.status).toBe(201);
        const meta = await body(complete);
        fileId = meta.id;

        expect(meta.size).toBe(data.length);
        expect(meta.isE2EE).toBe(true);
        expect(meta.mimeType).toBe('application/pdf');

        const row = await prisma.storedFile.findUnique({ where: { id: fileId } });
        expect(row?.iv).toBe('v2:65536:AAAAAAAAAAA=');
        expect(row?.hash).toBe(crypto.createHash('sha256').update(data).digest('hex'));
        expect((await fs.readFile(path.join(storageDir, `${fileId}.enc`))).equals(data)).toBe(true);
        expect(emitted.some((e) => e.event === 'file-added' && e.payload.file.id === fileId)).toBe(true);

        // Plus aucun fichier partiel.
        expect(await fs.readdir(path.join(storageDir, '.uploads'))).toEqual([]);
    });

    test('download : Range renvoie exactement la plage demandée (206)', async () => {
        const start = PART;
        const end = PART * 2 + 15;
        const res = await call(OWNER, `/cdn/download/${fileId}`, { headers: { Range: `bytes=${start}-${end}` } });
        expect(res.status).toBe(206);
        expect(res.headers.get('accept-ranges')).toBe('bytes');
        const body = Buffer.from(await res.arrayBuffer());
        expect(body.equals(data.subarray(start, end + 1))).toBe(true);

        const full = await call(OWNER, `/cdn/download/${fileId}`);
        expect(full.status).toBe(200);
        expect(Buffer.from(await full.arrayBuffer()).equals(data)).toBe(true);
    });

});

describe('upload par morceaux (chiffrement serveur)', () => {

    test('fichier non E2EE chiffré à la finalisation, type détecté par signature', async () => {
        // PNG 1×1 valide suivi de données arbitraires, sur plusieurs parts.
        const png = Buffer.concat([
            Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
            crypto.randomBytes(PART * 2),
        ]);
        const { complete } = await chunkedUpload(OWNER, png, { mimeType: 'text/html', isE2EE: false });
        expect(complete.status).toBe(201);
        const meta = await body(complete);
        expect(meta.isE2EE).toBe(false);
        expect(meta.mimeType).toBe('image/png');

        const onDisk = await fs.readFile(path.join(storageDir, `${meta.id}.enc`));
        expect(onDisk.equals(png)).toBe(false);

        const res = await call(OWNER, `/cdn/download/${meta.id}`);
        expect(res.status).toBe(200);
        expect(Buffer.from(await res.arrayBuffer()).equals(png)).toBe(true);
    });

});

describe('contrôles', () => {

    test('un autre utilisateur ne voit ni ne complète la session', async () => {
        const init = await postJson(OWNER, '/cdn/uploads', { orgId: ORG, fileName: 'a', size: 10, partSize: PART, isE2EE: false });
        const { uploadId } = await body(init);
        expect((await putPart(OTHER, uploadId, 0, Buffer.alloc(10))).status).toBe(404);
        expect((await call(OTHER, `/cdn/uploads/${uploadId}`)).status).toBe(404);
        expect((await call(OTHER, `/cdn/uploads/${uploadId}/complete`, { method: 'POST' })).status).toBe(404);
        expect((await call(OWNER, `/cdn/uploads/${uploadId}`, { method: 'DELETE' })).status).toBe(204);
    });

    test('non-membre de l\'organisation : ouverture refusée', async () => {
        const res = await postJson(OTHER, '/cdn/uploads', { orgId: ORG, fileName: 'a', size: 10, partSize: PART, isE2EE: false });
        expect(res.status).toBe(403);
    });

    test('E2EE sans clé ni iv refusé', async () => {
        const res = await postJson(OWNER, '/cdn/uploads', { orgId: ORG, fileName: 'a', size: 10, partSize: PART, isE2EE: true });
        expect(res.status).toBe(400);
    });

    test('finalisation refusée tant que des parts manquent, reprise possible', async () => {
        const data = crypto.randomBytes(PART * 2);
        const init = await postJson(OWNER, '/cdn/uploads', { orgId: ORG, fileName: 'r.bin', size: data.length, partSize: PART, isE2EE: false });
        const { uploadId } = await body(init);
        await putPart(OWNER, uploadId, 1, partOf(data, 1));

        expect((await call(OWNER, `/cdn/uploads/${uploadId}/complete`, { method: 'POST' })).status).toBe(409);
        const status = await body(await call(OWNER, `/cdn/uploads/${uploadId}`));
        expect(status.receivedParts).toEqual([1]);

        await putPart(OWNER, uploadId, 0, partOf(data, 0));
        expect((await call(OWNER, `/cdn/uploads/${uploadId}/complete`, { method: 'POST' })).status).toBe(201);
    });

    test('quota : deux sessions concurrentes ne peuvent pas dépasser la limite ensemble', async () => {
        const agg = await prisma.storedFile.aggregate({ where: { orgId: ORG }, _sum: { size: true } });
        const used = agg._sum.size ?? 0n;
        await prisma.organization.update({ where: { id: ORG }, data: { maxStorage: used + BigInt(PART * 3) } });

        const open = () => postJson(OWNER, '/cdn/uploads', { orgId: ORG, fileName: 'q', size: PART * 2, partSize: PART, isE2EE: false });
        const [a, b] = await Promise.all([open(), open()]);
        expect([a.status, b.status].sort()).toEqual([201, 403]);

        // Abandon : la réservation est libérée, une nouvelle session passe.
        const winner = await body(a.status === 201 ? a : b);
        await call(OWNER, `/cdn/uploads/${winner.uploadId}`, { method: 'DELETE' });
        expect((await open()).status).toBe(201);

        await prisma.organization.update({ where: { id: ORG }, data: { maxStorage: 0n } });
    });

});

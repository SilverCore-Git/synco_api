import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { NextFunction, Request, Response } from 'express';
import type { Server } from 'http';
import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';

/**
 * Bout en bout avec le vrai synco_cdn : l'API émet les tickets, le binaire
 * Rust reçoit les parts, rappelle l'API pour finaliser et sert les
 * téléchargements. Ignoré sans CDN_E2E_BIN :
 *
 *   CDN_E2E_BIN=../synco_cdn/target/release/synco-cdn \
 *   DATABASE_URL="postgresql://…/synco?schema=synco_cdn_test" bun test src/cdn/cdnE2e.test.ts
 */

const CDN_BIN = process.env.CDN_E2E_BIN;
const run = CDN_BIN ? describe : describe.skip;

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }) },
    // Stub ajouté pour compatibilité avec les autres fichiers mockant ce même
    // module (voir src/security/support-feature.db.test.ts) : bun:test
    // partage le registre de mocks entre tous les fichiers d'une exécution,
    // y compris pour un describe.skip (ce mock.module s'exécute quand même).
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

const freePort = () => new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
        const port = (server.address() as net.AddressInfo).port;
        server.close(() => resolve(port));
    });
});

const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cdn-e2e-'));
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const SECRET_HEX = crypto.randomBytes(32).toString('hex');
const [publicPort, internalPort, callbackPort] = await Promise.all([freePort(), freePort(), freePort()]);
const CDN = `http://127.0.0.1:${publicPort}`;

// Les *_FILE d'un .env de développement primeraient sur les valeurs de test.
delete process.env.CDN_INTERNAL_SECRET_FILE;
delete process.env.CDN_TICKET_PRIVATE_KEY_FILE;
Object.assign(process.env, {
    FM_DATA_DIR: storageDir,
    CDN_URL: CDN,
    CDN_INTERNAL_URL: `http://127.0.0.1:${internalPort}`,
    CDN_INTERNAL_SECRET: SECRET_HEX,
    CDN_TICKET_KID: 'e2e-1',
    CDN_TICKET_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
});

(await import('./cdnConfig.js')).reloadCdnConfig();
const { prisma } = await import('@/lib/prisma.js');
const { default: cdnRouter } = await import('./cdnRoutes.js');
const { createCdnCallbackApp } = await import('./cdnInternalServer.js');
const { revokeUserTickets } = await import('./cdnClient.js');

const RUN = `e2e-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;

const CHUNK = 64 * 1024;
const IV = `v2:${CHUNK}:${Buffer.alloc(8, 3).toString('base64')}`;
const PART = (CHUNK + 16) * 4;
const encryptedSize = (plain: number) => plain + Math.max(1, Math.ceil(plain / CHUNK)) * 16;

let api: Server;
let callbacks: Server;
let apiUrl = '';
let cdn: ChildProcess | undefined;
let cdnLog = '';

const apiCall = (url: string, init: RequestInit = {}) =>
    fetch(`${apiUrl}${url}`, { ...init, headers: { 'x-test-user': OWNER, 'content-type': 'application/json', ...(init.headers || {}) } });
const bearer = (ticket: string) => ({ authorization: `Bearer ${ticket}` });

async function waitReady(): Promise<void> {
    for (let i = 0; i < 100; i++) {
        const ok = await fetch(`http://127.0.0.1:${internalPort}/readyz`).then((r) => r.ok, () => false);
        if (ok) return;
        await Bun.sleep(100);
    }
    throw new Error(`synco-cdn n'a pas démarré :\n${cdnLog}`);
}

/** Envoi complet comme le fera synco_app : ouverture API, parts au CDN en parallèle, finalisation au CDN. */
async function upload(open: any, data: Buffer): Promise<globalThis.Response> {
    expect((await fetch(`${CDN}/v1/uploads`, { method: 'POST', headers: bearer(open.ticket) })).ok).toBe(true);
    const parts = [...Array(open.partCount).keys()].reverse();
    const results = await Promise.all(parts.map((i) => fetch(`${CDN}/v1/uploads/${open.tid}/part`, {
        method: 'PUT',
        headers: { ...bearer(open.ticket), 'x-part-index': String(i), 'content-type': 'application/octet-stream' },
        body: data.subarray(i * open.partSize, Math.min(data.length, (i + 1) * open.partSize)),
    })));
    for (const r of results) expect(r.status).toBeLessThan(300);
    return fetch(`${CDN}/v1/uploads/${open.tid}/complete`, { method: 'POST', headers: bearer(open.ticket) });
}

async function openUpload(size: number) {
    const res = await apiCall('/api/cdn/transfers/uploads', {
        method: 'POST',
        body: JSON.stringify({ orgId: ORG, workspaceId: SPACE, fileName: 'video.mp4', mimeType: 'video/mp4', size, partSize: PART, encryptedFileKey: 'k', keyVersion: 1, iv: IV }),
    });
    expect(res.status).toBe(201);
    return res.json() as any;
}

async function downloadTicket(fileId: string) {
    const meta = await (await apiCall(`/api/cdn/meta/${fileId}`)).json() as any;
    expect(meta.download).toBeTruthy();
    return meta.download as { url: string; ticket: string };
}

beforeAll(async () => {
    if (!CDN_BIN) return;
    const app = express();
    app.use((req: Request, _res: Response, next: NextFunction) => {
        const sub = req.header('x-test-user');
        if (sub) (req as any).user = { sub };
        next();
    });
    app.use('/api/cdn', cdnRouter);
    api = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    apiUrl = `http://127.0.0.1:${(api.address() as net.AddressInfo).port}`;
    callbacks = await new Promise((resolve) => { const s = createCdnCallbackApp().listen(callbackPort, '127.0.0.1', () => resolve(s)); });

    const rawPublicKey = publicKey.export({ format: 'jwk' }).x!;
    const config = path.join(storageDir, '..', `${path.basename(storageDir)}.toml`);
    await fs.writeFile(config, `
[listen]
public = "127.0.0.1:${publicPort}"
internal = "127.0.0.1:${internalPort}"
[storage]
data_dir = "${storageDir}"
min_free_bytes = "1MiB"
min_free_percent = 0
[tickets]
public_keys = { "e2e-1" = "${rawPublicKey}" }
[api]
internal_url = "http://127.0.0.1:${callbackPort}"
internal_secret = "${SECRET_HEX}"
[cors]
allowed_origins = ["http://localhost:5173"]
[log]
level = "warn"
format = "text"
`);
    cdn = spawn(CDN_BIN, ['--config', config], { stdio: ['ignore', 'pipe', 'pipe'] });
    cdn.stdout?.on('data', (d) => { cdnLog += d; });
    cdn.stderr?.on('data', (d) => { cdnLog += d; });
    await waitReady();

    await prisma.user.create({ data: { id: OWNER, email: `${OWNER}@test.local`, name: 'Owner' } });
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['files'], maxStorage: 0n } });
    await prisma.orgMember.create({ data: { organizationId: ORG, userId: OWNER, role: 'OWNER' } });
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: [OWNER] } });
}, 30_000);

afterAll(async () => {
    if (!CDN_BIN) return;
    cdn?.kill('SIGTERM');
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await new Promise<void>((resolve) => callbacks.close(() => resolve()));
    await prisma.cdnTransfer.deleteMany({ where: { orgId: ORG } });
    await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
    await prisma.workSpace.deleteMany({ where: { id: SPACE } });
    await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
    await prisma.organization.deleteMany({ where: { id: ORG } });
    await prisma.user.deleteMany({ where: { id: OWNER } });
    await prisma.$disconnect();
    await fs.rm(storageDir, { recursive: true, force: true });
    await fs.rm(`${storageDir}.toml`, { force: true });
});

run('synco_api + synco_cdn', () => {
    let fileId = '';
    const data = crypto.randomBytes(encryptedSize(1_500_000));

    test('envoi : parts au CDN, finalisation rappelée vers l\'API, StoredFile créé', async () => {
        const open = await openUpload(data.length);
        const complete = await upload(open, data);
        expect(complete.status).toBe(201);
        const meta = await complete.json() as any;
        expect(meta).toMatchObject({ id: open.fileId, size: data.length, mimeType: 'video/mp4' });
        expect(meta.hash).toMatch(/^sha256p:[0-9a-f]{64}$/);
        fileId = open.fileId;
        const row = await prisma.storedFile.findUniqueOrThrow({ where: { id: fileId } });
        expect((await fs.readFile(path.join(storageDir, `${row.blobId}.enc`))).equals(data)).toBe(true);
    });

    test('téléchargement complet et par plages : octets identiques', async () => {
        const { url, ticket } = await downloadTicket(fileId);
        const full = await fetch(url, { headers: bearer(ticket) });
        expect(full.status).toBe(200);
        expect(Buffer.from(await full.arrayBuffer()).equals(data)).toBe(true);

        const ranged = await fetch(url, { headers: { ...bearer(ticket), range: 'bytes=100000-299999' } });
        expect(ranged.status).toBe(206);
        expect(Buffer.from(await ranged.arrayBuffer()).equals(data.subarray(100000, 300000))).toBe(true);
    });

    test('contenu remplacé : l\'ancien ticket ne sert plus, le nouveau sert le nouveau contenu', async () => {
        const old = await downloadTicket(fileId);
        const next = crypto.randomBytes(encryptedSize(200_000));
        const res = await apiCall(`/api/cdn/transfers/uploads/replace/${fileId}`, {
            method: 'POST',
            body: JSON.stringify({ size: next.length, partSize: PART, encryptedFileKey: 'k2', keyVersion: 2, iv: IV }),
        });
        expect(res.status).toBe(201);
        // Le CDN répond 201 au client dès que l'API accepte (200 ou 201).
        expect((await upload(await res.json() as any, next)).status).toBe(201);

        expect((await fetch(old.url, { headers: bearer(old.ticket) })).status).toBeGreaterThanOrEqual(400);
        const fresh = await downloadTicket(fileId);
        const body = Buffer.from(await (await fetch(fresh.url, { headers: bearer(fresh.ticket) })).arrayBuffer());
        expect(body.equals(next)).toBe(true);
    });

    test('abandon côté CDN : l\'API libère le transfert', async () => {
        const open = await openUpload(encryptedSize(500_000));
        expect((await fetch(`${CDN}/v1/uploads`, { method: 'POST', headers: bearer(open.ticket) })).ok).toBe(true);
        expect((await fetch(`${CDN}/v1/uploads/${open.tid}`, { method: 'DELETE', headers: bearer(open.ticket) })).status).toBeLessThan(300);
        let status = '';
        for (let i = 0; i < 50 && status !== 'ABORTED'; i++) {
            status = (await prisma.cdnTransfer.findUniqueOrThrow({ where: { id: open.tid } })).status;
            if (status !== 'ABORTED') await Bun.sleep(50);
        }
        expect(status).toBe('ABORTED');
    });

    test('révocation : les tickets déjà émis sont refusés, les nouveaux acceptés', async () => {
        const before = await downloadTicket(fileId);
        await Bun.sleep(1100); // until est à la seconde : le prochain ticket doit être postérieur
        expect(await revokeUserTickets(OWNER)).toBe(true);
        expect((await fetch(before.url, { headers: bearer(before.ticket) })).status).toBe(401);

        await Bun.sleep(1100);
        const after = await downloadTicket(fileId);
        expect((await fetch(after.url, { headers: bearer(after.ticket) })).status).toBe(200);
    });
});

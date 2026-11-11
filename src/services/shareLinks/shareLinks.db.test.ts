import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import express, { type Request, type Response } from 'express';
import type { Server } from 'http';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// Intégration contre la base locale (cf. cdnTransfers.test.ts) : vraies
// règles d'accès, faux synco_cdn qui enregistre les révocations signées.

mock.module('@/websocket/ws.js', () => ({
    io: { to: () => ({ emit: () => {} }) },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
}));

// Annuaire Keycloak simulé : e-mail → id.
const directory = new Map<string, string>();
mock.module('@/lib/keycloak.js', () => ({
    getAdminClient: async () => ({
        users: {
            find: async ({ email }: { email: string }) => {
                const id = directory.get(email);
                return id ? [{ id, email, enabled: true }] : [];
            },
        },
    }),
    updateUserSettings: async () => {},
    verifyUserPassword: async () => false,
}));

const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'share-links-'));
const { privateKey } = crypto.generateKeyPairSync('ed25519');
const SECRET_HEX = crypto.randomBytes(32).toString('hex');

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
Object.assign(process.env, {
    FM_DATA_DIR: storageDir,
    CDN_URL: 'https://cdn.test',
    CDN_INTERNAL_URL: `http://127.0.0.1:${portOf(fakeCdnServer)}`,
    CDN_INTERNAL_SECRET: SECRET_HEX,
    CDN_TICKET_KID: 'test-1',
    CDN_TICKET_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    CDN_MAX_FILE_BYTES: String(1024 ** 3),
});

(await import('@/cdn/cdnConfig.js')).reloadCdnConfig();
const { prisma } = await import('@/lib/prisma.js');
const { createSystemRoles } = await import('@/services/roleService.js');
const access = await import('./access.js');
const svc = await import('./shareLinkService.js');
const { publicLinksRouter } = await import('@/routes/shareLinks.js');

const RUN = `sl-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const ADMIN = `${RUN}-admin`;
const ALICE = `${RUN}-alice`;
const BOB = `${RUN}-bob`;
const CAROL = `${RUN}-carol`; // membre de l'org, hors de l'espace
const RECIP = `${RUN}-recip`; // compte Synco hors de l'org
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
const RECIP_KEY = '{"kty":"RSA","n":"recip"}';

let F = '';   // dossier d'Alice
let F2 = '';  // sous-dossier d'Alice
let G = '';   // autre dossier
const files: Record<string, string> = {};

let n = 0;
const newLinkId = () => crypto.randomBytes(16).toString('base64url');
const auth = () => crypto.randomBytes(32).toString('base64url');
const authHashOf = (a: string) => crypto.createHash('sha256').update(Buffer.from(a, 'base64url')).digest('hex');
const item = (fileId: string) => ({ fileId, wrappedDek: `l1:${Buffer.alloc(60, ++n).toString('base64')}`, sealedMeta: 'c2VhbGVk' });
const inOneDay = () => new Date(Date.now() + 24 * 3600 * 1000);

async function createFile(key: string, ownerId: string, folderId: string | null, encryptedFileKey = 'legacy-key') {
    const blobId = crypto.randomUUID();
    await fs.writeFile(path.join(storageDir, `${blobId}.enc`), Buffer.alloc(32, 1));
    const file = await prisma.storedFile.create({
        data: { originalName: `${key}.bin`, mimeType: 'application/octet-stream', size: 32n, hash: 'h', blobId, encryptedFileKey, keyVersion: 1, iv: 'v2:65536:AAAAAAAAAAA=', ownerId, orgId: ORG, workspaceId: SPACE, folderId },
    });
    files[key] = file.id;
    return file.id;
}

async function publicLink(actor: string, fileId: string, extra: Record<string, unknown> = {}) {
    const a = auth();
    const id = newLinkId();
    const result = await svc.createLink(actor, ORG, {
        id, mode: 'PUBLIC', fileId, keyVersion: 1, wrappedSecret: 'c2VjcmV0', authHash: authHashOf(a),
        expiresAt: inOneDay(), items: [item(fileId)], ...extra,
    } as any);
    return { id, auth: a, result };
}

beforeAll(async () => {
    for (const id of [OWNER, ADMIN, ALICE, BOB, CAROL, RECIP]) {
        await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: id === RECIP ? RECIP_KEY : '{"kty":"RSA"}' } });
    }
    directory.set(`${RECIP}@test.local`, RECIP);
    await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['files'] } });
    for (const userId of [OWNER, ADMIN, ALICE, BOB, CAROL]) {
        await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
    }
    await createSystemRoles(ORG);
    const adminRole = await prisma.role.findFirstOrThrow({ where: { orgId: ORG, name: 'ADMIN' } });
    const adminMember = await prisma.orgMember.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: ORG, userId: ADMIN } } });
    await prisma.memberRole.create({ data: { memberId: adminMember.id, roleId: adminRole.id } });
    await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: [OWNER, ADMIN, ALICE, BOB] } });

    F = (await prisma.folder.create({ data: { name: 'F', orgId: ORG, workspaceId: SPACE, ownerId: ALICE } })).id;
    F2 = (await prisma.folder.create({ data: { name: 'F2', orgId: ORG, workspaceId: SPACE, ownerId: ALICE, parentId: F } })).id;
    G = (await prisma.folder.create({ data: { name: 'G', orgId: ORG, workspaceId: SPACE, ownerId: ALICE } })).id;

    await createFile('alice', ALICE, F);
    await createFile('alice2', ALICE, F2);
    await createFile('bob', BOB, F);
    await createFile('other', ALICE, G);
    await createFile('owner', OWNER, F);
    await createFile('v3', ALICE, F, `v3:${Buffer.alloc(16, 9).toString('base64')}:d3JhcHBlZA==:bWFuaWZlc3Q=`);
});

beforeEach(() => {
    cdnCalls.length = 0;
    svc.resetDownloadCounter();
});

afterAll(async () => {
    await prisma.shareLinkEvent.deleteMany({ where: { linkId: { in: (await prisma.shareLink.findMany({ where: { orgId: ORG }, select: { id: true } })).map(l => l.id) } } });
    await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
    await prisma.folder.deleteMany({ where: { orgId: ORG } });
    await prisma.organization.delete({ where: { id: ORG } }).catch(() => {});
    await prisma.notification.deleteMany({ where: { userId: { in: [OWNER, ADMIN, ALICE, BOB, CAROL, RECIP] } } });
    await prisma.user.deleteMany({ where: { id: { in: [OWNER, ADMIN, ALICE, BOB, CAROL, RECIP] } } });
    await prisma.$disconnect();
    fakeCdnServer.close();
    await fs.rm(storageDir, { recursive: true, force: true });
});

const fileRow = (key: string) => prisma.storedFile.findUniqueOrThrow({ where: { id: files[key] }, select: access.shareableFileSelect });

describe('qui peut partager', () => {
    test('le propriétaire, ou un rang strictement au-dessus', async () => {
        const alice = await fileRow('alice');
        expect(await access.canShareFile(ALICE, alice)).toBe(true);
        expect(await access.canShareFile(ADMIN, alice)).toBe(true);
        expect(await access.canShareFile(OWNER, alice)).toBe(true);
        expect(await access.canShareFile(BOB, alice)).toBe(false);   // même rang
        expect(await access.canShareFile(CAROL, alice)).toBe(false); // même rang, hors espace
        expect(await access.canShareFile(ADMIN, await fileRow('owner'))).toBe(false); // le propriétaire de l'org est au-dessus
    });

    test('une pièce jointe ne se partage pas par lien', async () => {
        const alice = await fileRow('alice');
        expect(access.isFileManagerFile({ ...alice, messageId: 'm' })).toBe(false);
        expect(access.isFileManagerFile({ ...alice, dmMessageId: 'd' })).toBe(false);
        expect(access.isFileManagerFile({ ...alice, taskId: 't' })).toBe(false);
        expect(access.isFileManagerFile({ ...alice, workspaceId: null })).toBe(false);
    });

    test('création refusée à un membre de même rang', async () => {
        const { result } = await publicLink(BOB, files.alice);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.status).toBe(403);
    });

    test('lien de dossier : seuls les fichiers du sous-arbre que l\'acteur peut partager', async () => {
        const make = (actor: string, ids: string[]) => svc.createLink(actor, ORG, {
            id: newLinkId(), mode: 'PUBLIC', folderId: F, keyVersion: 1, wrappedSecret: 'c2VjcmV0',
            authHash: authHashOf(auth()), expiresAt: inOneDay(), items: ids.map(item),
        } as any);
        expect((await make(ALICE, [files.alice, files.alice2])).ok).toBe(true);
        expect((await make(ALICE, [files.alice, files.bob])).ok).toBe(false);   // fichier de Bob, même rang
        expect((await make(ALICE, [files.alice, files.other])).ok).toBe(false); // hors du dossier
        expect((await make(ADMIN, [files.alice, files.bob])).ok).toBe(true);
        expect((await make(BOB, [files.bob])).ok).toBe(false);                 // dossier d'Alice
    });
});

describe('candidats', () => {
    test('dossier : fichiers partageables avec leur chemin, les autres comptés', async () => {
        const result = await svc.listCandidates(ALICE, ORG, { folderId: F });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        const ids = result.data.files.map(f => f.id);
        expect(ids).toContain(files.alice);
        expect(ids).toContain(files.alice2);
        expect(ids).not.toContain(files.bob);
        expect(ids).not.toContain(files.other);
        expect(result.data.excluded).toBe(2); // Bob (même rang), propriétaire de l'org
        expect(result.data.files.find(f => f.id === files.alice2)?.path).toBe('F2');
        expect(result.data.files.find(f => f.id === files.alice)?.path).toBe('');
    });

    test('can-share suit la même règle', async () => {
        const check = async (actor: string, target: { fileId?: string; folderId?: string }) => {
            const r = await svc.canShareTarget(actor, ORG, target);
            return r.ok && r.data.canShare;
        };
        expect(await check(ALICE, { fileId: files.alice })).toBe(true);
        expect(await check(ADMIN, { folderId: F })).toBe(true);
        expect(await check(BOB, { fileId: files.alice })).toBe(false);
        expect(await check(BOB, { folderId: F })).toBe(false);
    });

    test('refusé à qui ne peut pas partager', async () => {
        expect((await svc.listCandidates(BOB, ORG, { folderId: F })).ok).toBe(false);
        expect((await svc.listCandidates(BOB, ORG, { fileId: files.alice })).ok).toBe(false);
    });
});

describe('accès public', () => {
    test('mauvaise preuve : 404 et journal ; bonne preuve : éléments', async () => {
        const { id, auth: a, result } = await publicLink(ALICE, files.alice);
        expect(result.ok).toBe(true);

        const wrong = await svc.publicOpen(id, auth());
        expect(wrong.ok).toBe(false);
        if (!wrong.ok) expect(wrong.status).toBe(404);
        expect(await prisma.shareLinkEvent.count({ where: { linkId: id, type: 'AUTH_FAILED' } })).toBe(1);

        const opened = await svc.publicOpen(id, a);
        expect(opened.ok).toBe(true);
        if (opened.ok) {
            expect(opened.data.items).toHaveLength(1);
            expect(opened.data.items[0]!.fileRef).toBe(`file:${files.alice}`);
            expect(opened.data.items[0]!.manifest).toBeNull();
            // Rien sur l'organisation ni le créateur : la page est anonyme.
            expect(Object.keys(opened.data).sort()).toEqual(['expiresAt', 'items', 'kind']);
        }
    });

    test('fichier v3 : fileUid et manifeste, jamais la DEK emballée par l\'espace', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.v3);
        const opened = await svc.publicOpen(id, a);
        expect(opened.ok).toBe(true);
        if (opened.ok) {
            expect(opened.data.items[0]!.fileRef).toBe(Buffer.alloc(16, 9).toString('base64'));
            expect(opened.data.items[0]!.manifest).toBe('bWFuaWZlc3Q=');
            expect(JSON.stringify(opened.data)).not.toContain('d3JhcHBlZA');
        }
    });

    test('ticket CDN au nom du lien, compté une fois par personne et par fichier', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice, { maxDownloads: 1 });
        const opened = await svc.publicOpen(id, a);
        const itemId = opened.ok ? opened.data.items[0]!.id : '';

        const first = await svc.publicDownload(id, itemId, a, 'ip:1');
        expect(first.ok).toBe(true);
        if (first.ok) {
            const payload = JSON.parse(Buffer.from(first.data.download.ticket.split('.')[2]!, 'base64url').toString());
            expect(payload.sub).toBe(`link:${id}`);
            expect(payload.op).toBe('down');
        }
        // Reprise par la même personne : pas de nouveau crédit consommé.
        expect((await svc.publicDownload(id, itemId, a, 'ip:1')).ok).toBe(true);
        // Limite atteinte pour quelqu'un d'autre.
        expect((await svc.publicDownload(id, itemId, a, 'ip:2')).ok).toBe(false);
        expect((await prisma.shareLink.findUniqueOrThrow({ where: { id } })).downloadCount).toBe(1);
    });

    test('révocation : plus rien servi, tickets coupés au CDN', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice);
        expect((await svc.revokeLink(BOB, ORG, id)).ok).toBe(false); // ni créateur ni au-dessus
        expect((await svc.revokeLink(ADMIN, ORG, id)).ok).toBe(true);
        expect((await svc.publicOpen(id, a)).ok).toBe(false);
        expect(cdnCalls.some(c => c.path === '/internal/v1/revocations' && JSON.parse(c.body).sub === `link:${id}`)).toBe(true);
    });

    test('le créateur qui perd l\'accès à l\'espace désactive son lien', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice);
        expect((await svc.publicOpen(id, a)).ok).toBe(true);
        await prisma.workSpace.update({ where: { id: SPACE }, data: { membersId: [OWNER, ADMIN, BOB] } });
        try {
            expect((await svc.publicOpen(id, a)).ok).toBe(false);
        } finally {
            await prisma.workSpace.update({ where: { id: SPACE }, data: { membersId: [OWNER, ADMIN, ALICE, BOB] } });
        }
    });

    test('un fichier sorti du dossier partagé n\'est plus servi', async () => {
        const a = auth();
        const id = newLinkId();
        await svc.createLink(ALICE, ORG, { id, mode: 'PUBLIC', folderId: F, keyVersion: 1, wrappedSecret: 'c2VjcmV0', authHash: authHashOf(a), expiresAt: inOneDay(), items: [item(files.alice), item(files.alice2)] } as any);
        await prisma.storedFile.update({ where: { id: files.alice2 }, data: { folderId: G } });
        try {
            const opened = await svc.publicOpen(id, a);
            expect(opened.ok && opened.data.items.length).toBe(1);
        } finally {
            await prisma.storedFile.update({ where: { id: files.alice2 }, data: { folderId: F2 } });
        }
    });

    test('contenu remplacé : élément périmé, plus servi', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice);
        await prisma.shareLinkItem.updateMany({ where: { linkId: id }, data: { stale: true } });
        const opened = await svc.publicOpen(id, a);
        expect(opened.ok && opened.data.items.length).toBe(0);
    });

    test('suspendu après trop d\'échecs, même avec la bonne preuve ensuite', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice);
        await prisma.shareLinkEvent.createMany({ data: Array.from({ length: svc.SUSPEND_AFTER_FAILURES - 1 }, () => ({ linkId: id, type: 'AUTH_FAILED' })) });
        await svc.publicOpen(id, auth());
        expect((await prisma.shareLink.findUniqueOrThrow({ where: { id } })).suspendedAt).not.toBeNull();
        expect((await svc.publicOpen(id, a)).ok).toBe(false);
        expect(cdnCalls.some(c => JSON.parse(c.body || '{}').sub === `link:${id}`)).toBe(true);
    });

    test('route publique : preuve absente ou dans l\'URL = 404', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice);
        const app = express();
        app.use(express.json());
        app.use('/api/public/links', publicLinksRouter);
        const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
        const base = `http://127.0.0.1:${portOf(server)}/api/public/links`;
        try {
            expect((await fetch(`${base}/${id}/open`, { method: 'POST' })).status).toBe(404);
            expect((await fetch(`${base}/${id}/open?auth=${a}`, { method: 'POST' })).status).toBe(404);
            const ok = await fetch(`${base}/${id}/open`, { method: 'POST', headers: { 'X-Link-Auth': a } });
            expect(ok.status).toBe(200);
            expect(ok.headers.get('cache-control')).toBe('no-store');
            const info = await (await fetch(`${base}/${id}`)).json();
            expect(info).toEqual({ mode: 'PUBLIC', kdf: null });
        } finally {
            server.close();
        }
    });
});

describe('liens réservés à des utilisateurs', () => {
    test('recherche par e-mail : compte avec clé publique, empreinte', async () => {
        const found = await svc.lookupRecipient(ALICE, ORG, `${RECIP}@test.local`);
        expect(found.ok).toBe(true);
        if (found.ok) expect(found.data.fingerprint).toBe(svc.publicKeyFingerprint(RECIP_KEY));
        expect((await svc.lookupRecipient(ALICE, ORG, 'nobody@test.local')).ok).toBe(false);
        expect((await svc.lookupRecipient(RECIP, ORG, `${ALICE}@test.local`)).ok).toBe(false); // hors de l'org
    });

    test('clé du destinataire changée entre-temps : refus', async () => {
        const result = await svc.createLink(ALICE, ORG, {
            id: newLinkId(), mode: 'USERS', fileId: files.alice, keyVersion: 1, wrappedSecret: 'c2VjcmV0',
            expiresAt: inOneDay(), items: [item(files.alice)],
            recipients: [{ userId: RECIP, wrappedSecret: 'cnNh', keyFingerprint: svc.publicKeyFingerprint('{"old":1}') }],
        } as any);
        expect(result.ok).toBe(false);
    });

    test('seuls les destinataires ouvrent ; le retrait coupe les tickets', async () => {
        const id = newLinkId();
        const created = await svc.createLink(ALICE, ORG, {
            id, mode: 'USERS', fileId: files.alice, keyVersion: 1, wrappedSecret: 'c2VjcmV0',
            expiresAt: inOneDay(), items: [item(files.alice)],
            recipients: [
                { userId: RECIP, wrappedSecret: 'cnNh', keyFingerprint: svc.publicKeyFingerprint(RECIP_KEY) },
                { userId: BOB, wrappedSecret: 'cnNi', keyFingerprint: svc.publicKeyFingerprint('{"kty":"RSA"}') },
            ],
        } as any);
        expect(created.ok).toBe(true);

        const opened = await svc.openForRecipient(RECIP, id);
        expect(opened.ok).toBe(true);
        if (opened.ok) expect(opened.data.wrappedSecret).toBe('cnNh');
        expect((await svc.openForRecipient(CAROL, id)).ok).toBe(false);
        expect((await svc.publicInfo(id)).ok && (await svc.publicOpen(id, auth())).ok).toBe(false);

        const received = await svc.listReceived(RECIP);
        expect(received.ok && received.data.some(r => r.id === id)).toBe(true);

        expect((await svc.updateLink(ALICE, ORG, id, { recipients: { add: [], remove: [BOB] } })).ok).toBe(true);
        expect((await svc.openForRecipient(BOB, id)).ok).toBe(false);
        expect(cdnCalls.some(c => JSON.parse(c.body || '{}').sub === `link:${id}`)).toBe(true);
    });
});

describe('gestion', () => {
    test('liste : le créateur et les rangs au-dessus ; secret réservé aux membres de l\'espace', async () => {
        const { id } = await publicLink(ALICE, files.alice);
        const forAdmin = await svc.listLinks(ADMIN, ORG, { scope: 'all' });
        expect(forAdmin.ok && forAdmin.data.find(l => l.id === id)?.wrappedSecret).toBe('c2VjcmV0');
        expect(forAdmin.ok && forAdmin.data.find(l => l.id === id)?.targetName).toBe('alice.bin');
        const forBob = await svc.listLinks(BOB, ORG, { scope: 'all' });
        expect(forBob.ok && forBob.data.some(l => l.id === id)).toBe(false);
    });

    test('prolonger ne dépasse pas 90 jours après la création', async () => {
        const { id } = await publicLink(ALICE, files.alice);
        const tooFar = new Date(Date.now() + 91 * 24 * 3600 * 1000);
        expect((await svc.updateLink(ALICE, ORG, id, { expiresAt: tooFar })).ok).toBe(false);
        expect((await svc.updateLink(ALICE, ORG, id, { expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000) })).ok).toBe(true);
    });

    test('ré-emballage d\'un élément périmé', async () => {
        const { id, auth: a } = await publicLink(ALICE, files.alice);
        await prisma.shareLinkItem.updateMany({ where: { linkId: id }, data: { stale: true } });
        expect((await svc.updateLink(BOB, ORG, id, { items: { upsert: [item(files.alice)], remove: [] } })).ok).toBe(false);
        expect((await svc.updateLink(ALICE, ORG, id, { items: { upsert: [item(files.alice)], remove: [] } })).ok).toBe(true);
        const opened = await svc.publicOpen(id, a);
        expect(opened.ok && opened.data.items.length).toBe(1);
    });
});

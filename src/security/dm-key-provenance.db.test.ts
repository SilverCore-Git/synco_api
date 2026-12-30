import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Origine d'une clé de MP : enveloppe posée après coup par un participant qui connaît la clé, et nouvelle clé demandée par
 * un participant qui ne peut pas écrire avec l'actuelle.
 */
const emitted: Array<{ room: string; event: string }> = [];
mock.module('@/websocket/ws.js', () => ({
  io: { to: (room: string) => ({ emit: (event: string) => { emitted.push({ room, event }); } }), emit: () => {} },
  disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));
const { prisma } = await import('@/lib/prisma.js');

const RUN = `dmprov-${Date.now()}`;
const A = `${RUN}-a`, B = `${RUN}-b`, C = `${RUN}-c`, ORG = `${RUN}-org`;
const keys = new Map<string, CryptoKeyPair>();
const COMMIT = Buffer.alloc(32, 7).toString('base64');
const OTHER = Buffer.alloc(32, 9).toString('base64');
const chain = (c: string) => `skc1.${c.repeat(80)}`;

let server: Server;
let baseUrl = '';
const send = (user: string, method: string, path: string, b?: unknown) =>
  fetch(`${baseUrl}/api/dm${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: b === undefined ? undefined : JSON.stringify(b) });
const newIdentity = async (id: string) => {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  keys.set(id, k);
  await prisma.user.update({ where: { id }, data: { publicSignKey: JSON.stringify(await crypto.subtle.exportKey('jwk', k.publicKey)) } });
};
const envelope = async (signer: string, peer: string, commitment = COMMIT, version = 1) => ({
  commitment,
  signature: Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.get(signer)!.privateKey, new TextEncoder().encode(`synco-key-envelope-v1|dm:${peer}|${version}|${commitment}`))).toString('base64'),
});
const rows = async () => (await prisma.dMConversationKey.findMany({ where: { ownerId: { in: [A, B] } }, orderBy: [{ version: 'asc' }, { ownerId: 'asc' }] }));
const seen = async () => (await rows()).map((r) => `${r.ownerId.slice(-1)}${r.version}`);
const manual = async (from: number, o: object = {}, me = A, peer = B) => ({
  manual: true, fromVersion: from, encryptedKeyForMe: `me${from + 1}`, encryptedKeyForPeer: `peer${from + 1}`, chain: chain('A'), ...(await envelope(me, peer, COMMIT, from + 1)), ...o,
});

beforeAll(async () => {
  const { default: dm } = await import('@/routes/dmKeys.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => { (req as any).user = { sub: req.header('x-test-user') }; next(); });
  app.use('/api/dm', dm);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const a = server.address();
  baseUrl = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  await prisma.user.createMany({ data: [A, B, C].map((id) => ({ id, email: `${id}@t.local`, name: id })) });
  await prisma.organization.create({ data: { id: ORG, name: 'Org', ownerId: A } });
  await prisma.orgMember.createMany({ data: [A, B].map((userId) => ({ organizationId: ORG, userId })) });
});

beforeEach(async () => {
  await prisma.dMConversationKey.deleteMany({ where: { ownerId: { in: [A, B] } } });
  await prisma.e2eeKeyChainLink.deleteMany({ where: { kind: 'dm', ref: { contains: RUN } } });
  await prisma.user.updateMany({ where: { id: { in: [A, B] } }, data: { e2eeV5At: null } });
  await newIdentity(A); await newIdentity(B); await newIdentity(C);
  await send(A, 'POST', `/${B}/key`, { encryptedKeyForMe: 'a1', encryptedKeyForPeer: 'b1' });
  emitted.length = 0;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.e2eeKeyChainLink.deleteMany({ where: { kind: 'dm', ref: { contains: RUN } } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: [A, B, C] } } });
  await prisma.$disconnect();
});

describe('POST /api/dm/:peerId/key/envelope', () => {
  test('copies sans enveloppe : complétées, clé scellée intacte, les deux participants prévenus', async () => {
    expect(((await (await send(A, 'GET', `/${B}/key`)).json()) as any).unsigned).toBe(true);
    const env = await envelope(B, A);
    expect((await send(B, 'POST', `/${A}/key/envelope`, { version: 1, ...env })).status).toBe(200);
    expect((await rows()).map((r) => [r.creatorId, r.commitment, r.signature, r.encryptedKey])).toEqual([[B, env.commitment, env.signature, 'a1'], [B, env.commitment, env.signature, 'b1']]);
    expect(emitted.map((e) => `${e.event}>${e.room}`).sort()).toEqual([`dm:key-signed>user:${A}`, `dm:key-signed>user:${B}`]);
    expect(((await (await send(A, 'GET', `/${B}/key`)).json()) as any).unsigned).toBe(false);
  });

  test('l’enveloppe signée par l’autre participant n’est jamais remplacée ; la sienne se renouvelle', async () => {
    await send(B, 'POST', `/${A}/key/envelope`, { version: 1, ...(await envelope(B, A)) });
    const mine = await envelope(A, B, OTHER);
    expect((await send(A, 'POST', `/${B}/key/envelope`, { version: 1, ...mine })).status).toBe(200);
    expect((await rows()).map((r) => [r.ownerId, r.creatorId])).toEqual([[A, A], [B, B]]);
  });

  test('signature d’un autre, autre contexte, version sans copie, tiers : refusés sans rien écrire', async () => {
    expect((await send(A, 'POST', `/${B}/key/envelope`, { version: 1, ...(await envelope(B, B)) })).status).toBe(400);
    expect((await send(A, 'POST', `/${B}/key/envelope`, { version: 1, ...(await envelope(A, C)) })).status).toBe(400);
    expect((await send(A, 'POST', `/${B}/key/envelope`, { version: 2, ...(await envelope(A, B, COMMIT, 2)) })).status).toBe(403);
    expect((await send(C, 'POST', `/${B}/key/envelope`, { version: 1, ...(await envelope(C, B)) })).status).toBe(403);
    expect((await rows()).map((r) => r.signature)).toEqual([null, null]);
  });
});

describe('nouvelle clé demandée à la main', () => {
  test('clé non signée : nouvelle version avec maillon, même entre deux comptes v4', async () => {
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1))).status).toBe(200);
    expect(await seen()).toEqual(['a2', 'b2']);
    expect(((await (await send(B, 'GET', `/${A}/key/chain`)).json()) as any).links).toEqual([{ version: 2, chain: chain('A') }]);
  });

  test('clé déjà signée par une identité actuelle : pas de nouvelle clé ; signataire réinitialisé : permise', async () => {
    await send(B, 'POST', `/${A}/key/envelope`, { version: 1, ...(await envelope(B, A)) });
    const r = await send(A, 'POST', `/${B}/key/rotate`, await manual(1));
    expect([r.status, ((await r.json()) as any).reason]).toEqual([409, 'not_needed']);
    await newIdentity(B);
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1))).status).toBe(200);
  });

  test('sans maillon (compte réinitialisé) : l’autre garde ses anciennes copies, même après une rotation suivante', async () => {
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1, { chain: undefined }))).status).toBe(200);
    expect(await seen()).toEqual(['b1', 'a2', 'b2']);
    await newIdentity(A); // la clé 2 n'est plus signée par une identité actuelle
    expect((await send(B, 'POST', `/${A}/key/rotate`, await manual(2, { chain: chain('B') }, B, A))).status).toBe(200);
    expect(await seen()).toEqual(['b1', 'a3', 'b3']);
    expect(((await (await send(B, 'GET', `/${A}/key?version=1`)).json()) as any).encryptedKey).toBe('b1');
  });

  test('copie disparue : la version courante est annoncée, et une nouvelle clé reste possible', async () => {
    await prisma.dMConversationKey.deleteMany({ where: { ownerId: A } });
    const r = await send(A, 'GET', `/${B}/key`);
    expect([r.status, ((await r.json()) as any).currentVersion]).toEqual([404, 1]);
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1))).status).toBe(409); // maillon d'une clé qu'il ne détient pas
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1, { chain: undefined }))).status).toBe(200);
  });

  test('copie de la mauvaise génération, version dépassée, tiers : refusés', async () => {
    await prisma.user.update({ where: { id: B }, data: { e2eeV5At: new Date() } });
    const r = await send(A, 'POST', `/${B}/key/rotate`, await manual(1));
    expect([r.status, ((await r.json()) as any).reason]).toEqual([409, 'stale_recipient']);
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(3, { encryptedKeyForPeer: 'pq1:b' }))).status).toBe(409);
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1, { encryptedKeyForPeer: 'pq1:b' }))).status).toBe(200);
    expect((await send(C, 'POST', `/${B}/key/rotate`, await manual(2, {}, C, B))).status).toBe(403);
  });

  test('sans `manual` : le maillon reste exigé', async () => {
    expect((await send(A, 'POST', `/${B}/key/rotate`, await manual(1, { manual: undefined, chain: undefined }))).status).toBe(400);
  });
});

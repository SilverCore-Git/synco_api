import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/** Rotation de la clé de MP quand les deux participants sont en v5 (P4, D47). */

const emitted: Array<{ room: string; event: string }> = [];
mock.module('@/websocket/ws.js', () => ({
  io: { to: (room: string) => ({ emit: (event: string) => { emitted.push({ room, event }); } }), emit: () => {} },
  disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));
const { prisma } = await import('@/lib/prisma.js');

const RUN = `e5dm-${Date.now()}`;
const A = `${RUN}-a`, B = `${RUN}-b`, C = `${RUN}-c`, ORG = `${RUN}-org`;
const chain = (c: string) => `skc1.${c.repeat(80)}`;
const body = (o: object = {}) => ({ fromVersion: 1, encryptedKeyForMe: 'pq1:me', encryptedKeyForPeer: 'pq1:peer', commitment: 'c', signature: 's', chain: chain('A'), ...o });

let server: Server;
let baseUrl = '';
const send = (user: string, method: string, path: string, b?: unknown) =>
  fetch(`${baseUrl}/api/dm${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: b === undefined ? undefined : JSON.stringify(b) });

beforeAll(async () => {
  process.env.E2EE_V5 = 'on'; process.env.E2EE_V5_MIGRATION_OPENS_AT = '2020-01-01T00:00:00Z';
  const { default: dm } = await import('@/routes/dmKeys.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => { (req as any).user = { sub: req.header('x-test-user') }; next(); });
  app.use('/api/dm', dm);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const a = server.address();
  baseUrl = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
  await prisma.user.createMany({ data: [A, B, C].map((id) => ({ id, email: `${id}@t.local`, name: id, e2eeV5At: id === A ? new Date() : null })) });
  await prisma.organization.create({ data: { id: ORG, name: 'Org', ownerId: A } });
  await prisma.orgMember.createMany({ data: [A, B].map((userId) => ({ organizationId: ORG, userId })) });
  await send(A, 'POST', `/${B}/key`, { encryptedKeyForMe: 'pq1:a1', encryptedKeyForPeer: 'rsa-b1' });
});

afterAll(async () => {
  delete process.env.E2EE_V5; delete process.env.E2EE_V5_MIGRATION_OPENS_AT;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.e2eeKeyChainLink.deleteMany({ where: { kind: 'dm', ref: { contains: RUN } } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: [A, B, C] } } });
  await prisma.$disconnect();
});

const due = async (user: string, peer: string) => ((await (await send(user, 'GET', `/${peer}/key`)).json()) as any).rotationDue;

describe('rotation de la clé de MP', () => {
  test('un participant encore en v4 : la clé reste (D47)', async () => {
    const r = await send(A, 'POST', `/${B}/key/rotate`, body());
    expect([r.status, ((await r.json()) as any).reason]).toEqual([409, 'not_v5']);
    expect(await due(A, B)).toBe(false);
  });

  test('scellé RSA, maillon mal formé, tiers : refusés', async () => {
    await prisma.user.update({ where: { id: B }, data: { e2eeV5At: new Date() } });
    expect([await due(A, B), await due(B, A)]).toEqual([true, true]);
    expect((await send(A, 'POST', `/${B}/key/rotate`, body({ encryptedKeyForPeer: 'rsa' }))).status).toBe(400);
    expect((await send(A, 'POST', `/${B}/key/rotate`, body({ chain: 'skc1.x' }))).status).toBe(400);
    expect((await send(C, 'POST', `/${B}/key/rotate`, body())).status).toBe(403);
  });

  test('deux rotations simultanées : une seule gagne, anciennes copies supprimées, maillon lisible des deux côtés', async () => {
    const rs = await Promise.all([send(A, 'POST', `/${B}/key/rotate`, body()), send(B, 'POST', `/${A}/key/rotate`, body({ chain: chain('B') }))]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    const rows = await prisma.dMConversationKey.findMany({ where: { ownerId: { in: [A, B] } } });
    expect(rows.map((r) => r.version)).toEqual([2, 2]);
    const winner = rs[0]!.status === 200 ? A : B;
    expect(rows.find((r) => r.ownerId === winner)!.encryptedKey).toBe('pq1:me');
    const links = await Promise.all([[A, B], [B, A]].map(async ([u, p]) => ((await (await send(u!, 'GET', `/${p}/key/chain`)).json()) as any).links));
    expect(links[0]).toEqual([{ version: 2, chain: chain(winner === A ? 'A' : 'B') }]);
    expect(links[1]).toEqual(links[0]);
    expect((await send(C, 'GET', `/${B}/key/chain`)).status).toBe(403);
    expect(emitted.filter((e) => e.event === 'dm:key-rotated').map((e) => e.room).sort()).toEqual([`user:${A}`, `user:${B}`]);
  });

  test('clé déjà post-quantique : pas de seconde rotation', async () => {
    expect((await send(A, 'POST', `/${B}/key/rotate`, body({ fromVersion: 2 }))).status).toBe(409);
    expect(await due(A, B)).toBe(false);
  });
});

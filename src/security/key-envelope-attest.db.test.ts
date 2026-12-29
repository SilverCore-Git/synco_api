import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Enveloppe posée après coup sur les copies d'une clé de salon ou d'espace : signée par l'appelant, qui détient la clé ;
 * elle complète les copies sans enveloppe, ne remplace jamais celle d'un signataire encore vérifiable, et ne touche
 * jamais la clé scellée.
 */
const emitted: Array<{ room: string; event: string }> = [];
mock.module('@/websocket/ws.js', () => ({
  io: { to: (room: string) => ({ emit: (event: string) => { emitted.push({ room, event }); } }), emit: () => {} },
  disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({ default: (_req: unknown, _res: unknown, next: () => void) => next() }));

const { prisma } = await import('@/lib/prisma.js');
const { copiesNeedEnvelope } = await import('@/services/keyEnvelopeService.js');

const RUN = `kenv-${Date.now()}`;
const [ALICE, BOB, CAROL, GONE, OUTSIDER] = ['alice', 'bob', 'carol', 'gone', 'outsider'].map((n) => `${RUN}-${n}`) as [string, string, string, string, string];
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
const CAT = `c${Date.now()}kenvpaddingpaddingpad`.slice(0, 25);
const keys = new Map<string, CryptoKeyPair>();
const COMMIT = Buffer.alloc(32, 7).toString('base64');
const OTHER = Buffer.alloc(32, 9).toString('base64');
let server: Server;
let baseUrl = '';

const send = (user: string, path: string, body: unknown) =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': user }, body: JSON.stringify(body) });
const newKey = async (id: string) => {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  keys.set(id, k);
  return JSON.stringify(await crypto.subtle.exportKey('jwk', k.publicKey));
};
const envelope = async (signer: string, ctx: string, commitment = COMMIT, version = 1) => ({
  version, commitment,
  signature: Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.get(signer)!.privateKey, new TextEncoder().encode(`synco-key-envelope-v1|${ctx}|${version}|${commitment}`))).toString('base64'),
});
interface Copy { userId: string; by?: string; commitment?: string }
const room = async (copies: Copy[]) => {
  const t = await prisma.thread.create({ data: { name: 's', type: 'text', index: 0, categoryId: CAT, ownerId: ALICE, membersId: [ALICE, BOB, CAROL], organizationId: ORG } as any });
  for (const c of copies) {
    const env = c.by && c.commitment ? await envelope(c.by, `thread:${t.id}`, c.commitment) : null;
    await prisma.threadKey.create({ data: { threadId: t.id, userId: c.userId, encryptedKey: `sealed-${c.userId}`, creatorId: c.by ?? ALICE, commitment: env?.commitment ?? null, signature: env?.signature ?? null } });
  }
  return t.id;
};
const copies = async (threadId: string) => Object.fromEntries((await prisma.threadKey.findMany({ where: { threadId } })).map((k) => [k.userId, k]));

beforeAll(async () => {
  const [{ default: threads }, { default: spaces }] = await Promise.all([import('@/routes/threads.js'), import('@/routes/spaces.js')]);
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/threads', threads);
  app.use('/api/spaces', spaces);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  for (const id of [ALICE, BOB, CAROL, GONE, OUTSIDER]) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicSignKey: await newKey(id) } });
  await prisma.organization.create({ data: { id: ORG, ownerId: ALICE, name: 'Org' } as any });
  await prisma.orgMember.createMany({ data: [ALICE, BOB, CAROL].map((userId) => ({ organizationId: ORG, userId, role: userId === ALICE ? 'OWNER' : 'MEMBER' })) });
  await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: ALICE, name: 'Espace', membersId: [ALICE, BOB, CAROL] } });
  await prisma.category.create({ data: { id: CAT, index: 0, name: 'Accueil', organizationId: ORG, ownerId: ALICE, membersId: [] } as any });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.threadKey.deleteMany({ where: { thread: { organizationId: ORG } } });
  await prisma.thread.deleteMany({ where: { organizationId: ORG } });
  await prisma.workspaceKey.deleteMany({ where: { workspaceId: SPACE } });
  await prisma.category.deleteMany({ where: { id: CAT } });
  await prisma.workSpace.deleteMany({ where: { id: SPACE } });
  await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: [ALICE, BOB, CAROL, GONE, OUTSIDER] } } });
  await prisma.$disconnect();
});

describe('POST /api/threads/:id/key-envelope', () => {
  test('copies sans enveloppe : complétées par un détenteur, clé scellée intacte, membres prévenus', async () => {
    const id = await room([{ userId: ALICE }, { userId: BOB }, { userId: CAROL }]);
    expect(await copiesNeedEnvelope('thread', id, 1)).toBe(true);
    emitted.length = 0;
    const env = await envelope(BOB, `thread:${id}`);
    const res = await send(BOB, `/api/threads/${id}/key-envelope`, { ctx: 'ignoré', ...env });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signed: 3 });
    for (const [userId, k] of Object.entries(await copies(id))) {
      expect(k).toMatchObject({ creatorId: BOB, commitment: env.commitment, signature: env.signature, encryptedKey: `sealed-${userId}` });
    }
    // BOB signe : ses AUTRES appareils attendent peut-être cette preuve.
    expect(emitted.map((e) => `${e.event}>${e.room}`).sort()).toEqual([ALICE, BOB, CAROL].map((u) => `thread:key-signed>user:${u}`).sort());
    expect(await copiesNeedEnvelope('thread', id, 1)).toBe(false);

    // Tout est déjà signé : personne n'est redérangé.
    emitted.length = 0;
    expect((await send(BOB, `/api/threads/${id}/key-envelope`, { ctx: 'ignoré', ...env })).status).toBe(200);
    expect(emitted).toEqual([]);
  });

  test('refus : signature d\'un autre, autre salon, sans copie, hors organisation, version inconnue', async () => {
    const id = await room([{ userId: ALICE }, { userId: BOB }]);
    const post = async (user: string, body: unknown) => (await send(user, `/api/threads/${id}/key-envelope`, body)).status;
    expect(await post(BOB, await envelope(ALICE, `thread:${id}`))).toBe(400);
    expect(await post(BOB, await envelope(BOB, 'thread:autre'))).toBe(400);
    expect(await post(CAROL, await envelope(CAROL, `thread:${id}`))).toBe(403);
    expect(await post(OUTSIDER, await envelope(OUTSIDER, `thread:${id}`))).toBe(403);
    expect(await post(BOB, await envelope(BOB, `thread:${id}`, COMMIT, 2))).not.toBe(200);
    expect(Object.values(await copies(id)).every((k) => k.signature === null)).toBe(true);
  });

  test('une enveloppe encore vérifiable n\'est jamais remplacée, même par un engagement différent', async () => {
    const id = await room([{ userId: ALICE, by: ALICE, commitment: COMMIT }, { userId: BOB, by: ALICE, commitment: COMMIT }, { userId: CAROL }]);
    const res = await send(CAROL, `/api/threads/${id}/key-envelope`, await envelope(CAROL, `thread:${id}`, OTHER));
    expect(await res.json()).toEqual({ signed: 1 });
    const after = await copies(id);
    expect([after[ALICE]!.creatorId, after[BOB]!.creatorId, after[CAROL]!.creatorId]).toEqual([ALICE, ALICE, CAROL]);
  });

  test('signataire parti : remplacé seulement à engagement égal', async () => {
    const id = await room([{ userId: ALICE, by: GONE, commitment: COMMIT }, { userId: BOB, by: GONE, commitment: COMMIT }]);
    expect(await copiesNeedEnvelope('thread', id, 1)).toBe(true);
    expect(await (await send(BOB, `/api/threads/${id}/key-envelope`, await envelope(BOB, `thread:${id}`, OTHER))).json()).toEqual({ signed: 1 });
    expect((await copies(id))[ALICE]!.creatorId).toBe(GONE);
    expect(await (await send(BOB, `/api/threads/${id}/key-envelope`, await envelope(BOB, `thread:${id}`))).json()).toEqual({ signed: 2 });
    expect((await copies(id))[ALICE]!.creatorId).toBe(BOB);
  });

  test('copie posée par le runtime : jamais modifiée pour un autre', async () => {
    const id = await room([{ userId: ALICE }, { userId: BOB }]);
    await prisma.threadKey.updateMany({ where: { threadId: id }, data: { creatorId: 'rt1:d1' } });
    expect(await copiesNeedEnvelope('thread', id, 1)).toBe(false);
    expect(await (await send(BOB, `/api/threads/${id}/key-envelope`, await envelope(BOB, `thread:${id}`))).json()).toEqual({ signed: 1 });
    expect((await copies(id))[ALICE]!.creatorId).toBe('rt1:d1');
  });
});

test('clé d\'espace : même règle, et indice rendu au détenteur', async () => {
  await prisma.workspaceKey.createMany({ data: [ALICE, BOB].map((userId) => ({ workspaceId: SPACE, userId, version: 1, encryptedKey: `s-${userId}`, creatorId: ALICE })) });
  const missing = async () => (await (await fetch(`${baseUrl}/api/spaces/${SPACE}/key/missing`, { headers: { 'x-test-user': BOB } })).json()) as { unsigned: boolean };
  expect((await missing()).unsigned).toBe(true);
  const res = await send(BOB, `/api/spaces/${SPACE}/key-envelope`, await envelope(BOB, `space:${SPACE}`));
  expect(await res.json()).toEqual({ signed: 2 });
  expect((await missing()).unsigned).toBe(false);
});

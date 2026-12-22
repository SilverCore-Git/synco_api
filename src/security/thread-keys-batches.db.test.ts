import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Salons dans une organisation de plus de 500 membres.
 *
 * La création (POST /api/threads/{org|space}/:id) n'accepte que 500 ThreadKey : au-delà, le créateur envoie le
 * reste par lots sur POST /api/threads/:threadId/keys. Chaque destinataire d'un lot doit avoir accès au salon
 * (membre de l'org, de l'espace, ou de la liste d'un salon privé).
 */

const emitted: Array<{ room: string; event: string }> = [];
mock.module('@/websocket/ws.js', () => ({
  io: { to: (room: string) => ({ emit: (event: string) => { emitted.push({ room, event }); } }), emit: () => {} },
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { prisma } = await import('@/lib/prisma.js');

const RUN = `tkb-${Date.now()}`;
const N = 600;
const OWNER = `${RUN}-owner`;
const MEMBERS = Array.from({ length: N - 1 }, (_, i) => `${RUN}-m${String(i).padStart(3, '0')}`);
const ALL = [OWNER, ...MEMBERS];
const OUTSIDER = `${RUN}-outsider`;
const ORG = `${RUN}-org`;
const OTHER_ORG = `${RUN}-org2`;
const SPACE = `${RUN}-space`;
// Espace à 40 membres seulement : les 559 autres membres de l'org n'y ont pas accès.
const SPACE_MEMBERS = ALL.slice(0, 40);
const cuid = (tag: string) => `c${Date.now()}${tag}paddingpaddingpad`.slice(0, 25);
const ORG_CAT = cuid('o');
const SPACE_CAT = cuid('s');

let server: Server;
let baseUrl = '';

const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const sealed = (ids: string[]) => ids.map((userId) => ({ userId, encryptedKey: `sealed-${userId}` }));

beforeAll(async () => {
  const { default: threadsRouter } = await import('@/routes/threads.js');
  const app = express();
  // Même plafond que src/index.ts : un lot de 500 clés RSA doit y tenir.
  app.use(express.json({ limit: '1mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const sub = req.header('x-test-user');
    if (sub) (req as any).user = { sub };
    next();
  });
  app.use('/api/threads', threadsRouter);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  await prisma.user.createMany({
    data: [...ALL, OUTSIDER].map((id) => ({ id, email: `${id}@test.local`, name: id, publicKey: '{"kty":"RSA"}' })),
  });
  await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Grande org' } as any });
  await prisma.organization.create({ data: { id: OTHER_ORG, ownerId: OUTSIDER, name: 'Autre org' } as any });
  await prisma.orgMember.createMany({
    data: ALL.map((userId) => ({ organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' })),
  });
  await prisma.orgMember.create({ data: { organizationId: OTHER_ORG, userId: OUTSIDER, role: 'OWNER' } as any });
  await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Espace', membersId: SPACE_MEMBERS } });
  await prisma.category.create({ data: { id: ORG_CAT, index: 0, name: 'Accueil', organizationId: ORG, ownerId: OWNER, membersId: [] } as any });
  await prisma.category.create({ data: { id: SPACE_CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWNER, membersId: SPACE_MEMBERS } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const threads = { OR: [{ organizationId: ORG }, { workspaceId: SPACE }] };
  await prisma.threadKey.deleteMany({ where: { thread: threads } });
  await prisma.thread.deleteMany({ where: threads });
  await prisma.category.deleteMany({ where: { id: { in: [ORG_CAT, SPACE_CAT] } } });
  await prisma.workSpace.deleteMany({ where: { id: SPACE } });
  await prisma.orgMember.deleteMany({ where: { organizationId: { in: [ORG, OTHER_ORG] } } });
  await prisma.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
  await prisma.user.deleteMany({ where: { id: { in: [...ALL, OUTSIDER] } } });
  await prisma.$disconnect();
});

const createOrgThread = (body: Record<string, unknown>) =>
  send(OWNER, 'POST', `/api/threads/org/${ORG}`, { name: 'annonces', type: 'text', index: 0, categoryId: ORG_CAT, ...body });

const keyHolders = async (threadId: string) =>
  (await prisma.threadKey.findMany({ where: { threadId }, select: { userId: true } })).map((k) => k.userId).sort();

describe('salon public d\'une org de 600 membres', () => {
  test('600 clés en une seule création : refusé (plafond de 500 par requête)', async () => {
    const res = await createOrgThread({ keys: sealed(ALL) });
    expect(res.status).toBe(400);
  });

  test('500 clés à la création, puis 100 par lot : les 600 membres ont la clé et sont membres du salon', async () => {
    const res = await createOrgThread({ keys: sealed(ALL.slice(0, 500)) });
    expect(res.status).toBe(201);
    const thread: any = await res.json();

    emitted.length = 0;
    const batch = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keyVersion: 1, keys: sealed(ALL.slice(500)) });
    expect(batch.status).toBe(201);
    expect(((await batch.json()) as any).count).toBe(100);

    expect(await keyHolders(thread.id)).toEqual([...ALL].sort());
    const row = await prisma.thread.findUnique({ where: { id: thread.id }, select: { membersId: true } });
    expect([...row!.membersId].sort()).toEqual([...ALL].sort());
    expect(emitted.filter((e) => e.event === 'keys-distributed').map((e) => e.room).sort())
      .toEqual(ALL.slice(500).map((id) => `user:${id}`).sort());

    // Rejouer un lot (réessai après un échec réseau) ne remplace rien et n'ajoute personne deux fois.
    const replay = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, {
      keyVersion: 1, keys: ALL.slice(500).map((userId) => ({ userId, encryptedKey: 'substituee' })),
    });
    expect(replay.status).toBe(201);
    expect(((await replay.json()) as any).count).toBe(0);
    const again = await prisma.thread.findUnique({ where: { id: thread.id }, select: { membersId: true } });
    expect(again!.membersId.length).toBe(N);
    const kept = await prisma.threadKey.findUnique({ where: { threadId_userId: { threadId: thread.id, userId: ALL[550]! } } });
    expect(kept?.encryptedKey).toBe(`sealed-${ALL[550]}`);
  });

  test('un lot ne peut viser qu\'un membre qui a accès au salon, et seul le créateur l\'envoie', async () => {
    const res = await createOrgThread({ keys: sealed(ALL.slice(0, 10)) });
    const thread: any = await res.json();

    const outsider = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed([ALL[20]!, OUTSIDER]) });
    expect(outsider.status).toBe(400);
    expect(await keyHolders(thread.id)).toEqual(ALL.slice(0, 10).sort());

    // Un membre qui a reçu la clé n'est pas le créateur : il passe par distribute-thread-keys, pas par les lots.
    const notCreator = await send(ALL[1]!, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed([ALL[20]!]) });
    expect(notCreator.status).toBe(403);

    const dup = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed([ALL[20]!, ALL[20]!]) });
    expect(dup.status).toBe(400);

    const tooMany = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed(ALL.slice(0, 501)) });
    expect(tooMany.status).toBe(400);
  });
});

describe('salon d\'espace et salon privé', () => {
  test('salon public d\'espace : un membre de l\'org hors de l\'espace ne reçoit pas de lot', async () => {
    const res = await send(OWNER, 'POST', `/api/threads/space/${SPACE}`, {
      name: 'général', type: 'text', index: 0, categoryId: SPACE_CAT, keys: sealed(SPACE_MEMBERS.slice(0, 20)),
    });
    expect(res.status).toBe(201);
    const thread: any = await res.json();

    const ok = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed(SPACE_MEMBERS.slice(20)) });
    expect(ok.status).toBe(201);
    const outside = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed([ALL[100]!]) });
    expect(outside.status).toBe(400);
    expect(await keyHolders(thread.id)).toEqual([...SPACE_MEMBERS].sort());
  });

  test('salon privé de 600 membres : accessMembersId complet à la création, clés au-delà de 500 par lots', async () => {
    const res = await createOrgThread({ isPrivate: true, accessMembersId: ALL, keys: sealed(ALL.slice(0, 500)) });
    expect(res.status).toBe(201);
    const thread: any = await res.json();
    expect(thread.membersId.length).toBe(N);

    const batch = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keyVersion: 1, keys: sealed(ALL.slice(500)) });
    expect(batch.status).toBe(201);
    expect(await keyHolders(thread.id)).toEqual([...ALL].sort());
  });

  test('salon privé : un membre de l\'org absent de la liste ne reçoit pas de lot', async () => {
    const res = await createOrgThread({ isPrivate: true, accessMembersId: ALL.slice(0, 5), keys: sealed(ALL.slice(0, 5)) });
    const thread: any = await res.json();
    const outside = await send(OWNER, 'POST', `/api/threads/${thread.id}/keys`, { keys: sealed([ALL[5]!]) });
    expect(outside.status).toBe(400);
    const row = await prisma.thread.findUnique({ where: { id: thread.id }, select: { membersId: true } });
    expect(row!.membersId).not.toContain(ALL[5]);
  });
});

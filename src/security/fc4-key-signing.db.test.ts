import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type { Server } from 'http';

/**
 * Tests de non-régression — FC4 §2 (branche feature/fc4-key-signing).
 *
 * Vérifie que l'enveloppe signée (creatorId/commitment/signature) fait bien
 * l'aller-retour à travers chaque route qui crée ou sert une copie de clé
 * symétrique, et que le serveur ignore toujours ce que le client prétend
 * pour creatorId (c'est l'appelant authentifié, jamais une valeur du corps).
 */

mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },

  // Export stub ajouté pour compatibilité avec les autres fichiers de ce
  // dossier (ex. support-feature.db.test.ts, qui importe routes/admin.js) :
  // bun:test partage le registre de mocks entre tous les fichiers d'une même
  // exécution, et admin.ts a besoin de ces trois exports au link-time.
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { prisma } = await import('@/lib/prisma.js');

const RUN = `fc4-${Date.now()}`;
const OWNER = `${RUN}-owner`;
const BOB = `${RUN}-bob`;
const USERS = [OWNER, BOB];
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
// createThreadSchema exige un categoryId au format cuid (z.string().cuid()).
const CAT = `c${Date.now()}fc4categoryidpadding`.slice(0, 25);

let server: Server;
let baseUrl = '';

function mount(routers: Record<string, Router>) {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const sub = req.header('x-test-user');
    if (sub) (req as any).user = { sub };
    next();
  });
  for (const [path, router] of Object.entries(routers)) app.use(path, router);
  return app;
}

const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeAll(async () => {
  const { default: usersRouter } = await import('@/routes/users.js');
  const { default: spacesRouter } = await import('@/routes/spaces.js');
  const { default: threadsRouter } = await import('@/routes/threads.js');
  const { default: dmKeysRouter } = await import('@/routes/dmKeys.js');
  const { default: aiSessionKeyRouter } = await import('@/routes/aiSessionKey.js');

  const app = mount({
    '/api/users': usersRouter,
    '/api/spaces': spacesRouter,
    '/api/threads': threadsRouter,
    '/api/dm': dmKeysRouter,
    '/api/orgs/:orgId/ai/key': aiSessionKeyRouter,
  });
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  for (const id of USERS) {
    await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: '{"kty":"RSA"}' } });
  }
  await prisma.organization.create({ data: { id: ORG, ownerId: OWNER, name: 'Org', features: ['ai'], activeModules: { ai: true } } as any });
  for (const userId of USERS) {
    await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === OWNER ? 'OWNER' : 'MEMBER' } });
  }
  await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: OWNER, name: 'Space', membersId: USERS } });
  await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: OWNER, membersId: USERS } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.threadKey.deleteMany({ where: { thread: { workspaceId: SPACE } } });
  await prisma.workspaceKey.deleteMany({ where: { workspaceId: SPACE } });
  await prisma.aiSessionKey.deleteMany({ where: { orgId: ORG } });
  await prisma.dMConversationKey.deleteMany({ where: { userOneId: { in: USERS } } });
  await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
  await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
  await prisma.workSpace.deleteMany({ where: { orgId: ORG } });
  await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('FC4 §2 — clé de signature d\'identité', () => {
  test('PATCH /me/signKey enregistre publicSignKey pour l\'appelant, personne d\'autre', async () => {
    const res = await send(OWNER, 'PATCH', '/api/users/me/signKey', { publicSignKey: '{"kty":"EC","crv":"P-256"}' });
    expect(res.status).toBe(200);
    const stored = await prisma.user.findUnique({ where: { id: OWNER }, select: { publicSignKey: true } });
    expect(stored?.publicSignKey).toBe('{"kty":"EC","crv":"P-256"}');
    const bobStill = await prisma.user.findUnique({ where: { id: BOB }, select: { publicSignKey: true } });
    expect(bobStill?.publicSignKey).toBeNull();
  });

  test('PATCH /me/signKey refuse un payload hors schéma', async () => {
    const res = await send(OWNER, 'PATCH', '/api/users/me/signKey', { publicSignKey: '' });
    expect(res.status).toBe(400);
  });
});

describe('FC4 §2 — ThreadKey signée', () => {
  test('la création de salon stocke creatorId/commitment/signature, jamais un creatorId usurpé', async () => {
    const res = await send(OWNER, 'POST', `/api/threads/space/${SPACE}`, {
      name: 'T', type: 'text', index: 0, categoryId: CAT,
      keys: [{ userId: OWNER, encryptedKey: 'sealed-for-owner' }],
      commitment: 'commit-abc',
      signature: 'sig-abc',
    });
    expect(res.status).toBe(201);
    const thread: any = await res.json();
    const row = await prisma.threadKey.findUnique({
      where: { threadId_userId: { threadId: thread.id, userId: OWNER } },
    });
    expect(row?.creatorId).toBe(OWNER);
    expect(row?.commitment).toBe('commit-abc');
    expect(row?.signature).toBe('sig-abc');
  });

  test('creatorId usurpé dans le corps est ignoré : c\'est toujours l\'appelant authentifié', async () => {
    const res = await send(BOB, 'POST', `/api/threads/space/${SPACE}`, {
      name: 'T2', type: 'text', index: 1, categoryId: CAT,
      keys: [{ userId: BOB, encryptedKey: 'sealed-for-bob' }],
      // Champ non prévu par le schéma de validation — doit être ignoré ;
      // c'est exactement ce que ce test vérifie.
      creatorId: OWNER,
      commitment: 'commit-xyz',
      signature: 'sig-xyz',
    });
    expect(res.status).toBe(201);
    const thread: any = await res.json();
    const row = await prisma.threadKey.findUnique({
      where: { threadId_userId: { threadId: thread.id, userId: BOB } },
    });
    expect(row?.creatorId).toBe(BOB);
  });
});

describe('FC4 §2 — WorkspaceKey signée', () => {
  test('POST /:spaceId/key (bootstrap v1) stocke l\'enveloppe', async () => {
    const res = await send(OWNER, 'POST', `/api/spaces/${SPACE}/key`, {
      keys: [{ userId: OWNER, encryptedKey: 'sealed-ws-owner' }],
      version: 1,
      commitment: 'ws-commit-1',
      signature: 'ws-sig-1',
    });
    expect(res.status).toBe(201);
    const row = await prisma.workspaceKey.findFirst({ where: { workspaceId: SPACE, userId: OWNER, version: 1 } });
    expect(row?.creatorId).toBe(OWNER);
    expect(row?.commitment).toBe('ws-commit-1');
    expect(row?.signature).toBe('ws-sig-1');
  });

  test('GET /:spaceId/key renvoie l\'enveloppe au destinataire', async () => {
    const res = await send(OWNER, 'GET', `/api/spaces/${SPACE}/key`);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.creatorId).toBe(OWNER);
    expect(body.commitment).toBe('ws-commit-1');
    expect(body.signature).toBe('ws-sig-1');
  });

  test('POST /:spaceId/key/share propage l\'enveloppe aux nouvelles copies', async () => {
    const res = await send(OWNER, 'POST', `/api/spaces/${SPACE}/key/share`, {
      version: 1,
      keys: [{ userId: BOB, encryptedKey: 'sealed-ws-bob' }],
      commitment: 'ws-commit-1',
      signature: 'ws-sig-1',
    });
    expect(res.status).toBe(201);
    const row = await prisma.workspaceKey.findFirst({ where: { workspaceId: SPACE, userId: BOB, version: 1 } });
    expect(row?.creatorId).toBe(OWNER);
    expect(row?.commitment).toBe('ws-commit-1');
  });
});

describe('FC4 §2 — DMConversationKey signée', () => {
  test('POST /:peerId/key signe les deux copies avec le même creatorId', async () => {
    const res = await send(OWNER, 'POST', `/api/dm/${BOB}/key`, {
      encryptedKeyForMe: 'sealed-dm-owner',
      encryptedKeyForPeer: 'sealed-dm-bob',
      commitment: 'dm-commit-1',
      signature: 'dm-sig-1',
    });
    expect(res.status).toBe(201);
    const [a, b] = await Promise.all([OWNER, BOB].map((ownerId) =>
      prisma.dMConversationKey.findFirst({ where: { ownerId, version: 1 } })
    ));
    expect(a?.creatorId).toBe(OWNER);
    expect(b?.creatorId).toBe(OWNER);
    expect(a?.commitment).toBe('dm-commit-1');
    expect(b?.signature).toBe('dm-sig-1');
  });
});

describe('FC4 §2 — AiSessionKey signée', () => {
  test('POST /:orgId/ai/key stocke l\'enveloppe pour l\'auto-provisionnement', async () => {
    const res = await send(OWNER, 'POST', `/api/orgs/${ORG}/ai/key`, {
      encryptedKey: 'sealed-ai-owner',
      version: 1,
      commitment: 'ai-commit-1',
      signature: 'ai-sig-1',
    });
    expect(res.status).toBe(201);
    const row = await prisma.aiSessionKey.findFirst({ where: { orgId: ORG, userId: OWNER } });
    expect(row?.creatorId).toBe(OWNER);
    expect(row?.commitment).toBe('ai-commit-1');
  });

  test('le partage à un autre membre attribue creatorId au distributeur, pas au destinataire', async () => {
    const res = await send(OWNER, 'POST', `/api/orgs/${ORG}/ai/key`, {
      encryptedKey: 'sealed-ai-bob',
      version: 1,
      targetUserId: BOB,
      commitment: 'ai-commit-1',
      signature: 'ai-sig-1',
    });
    expect(res.status).toBe(201);
    const row = await prisma.aiSessionKey.findFirst({ where: { orgId: ORG, userId: BOB } });
    expect(row?.creatorId).toBe(OWNER);
  });
});

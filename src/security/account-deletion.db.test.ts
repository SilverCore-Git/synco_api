import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Suppression de compte (DELETE /api/users/me, services/accountDeletion.ts).
 *
 * Règle produit : tout le personnel disparaît, les contenus d'organisation
 * restent (messages, fichiers, tâches, DM échangés avec quelqu'un d'autre).
 * Avant ce correctif, `prisma.user.delete()` les effaçait en cascade.
 */

mock.module('@/websocket/ws.js', () => {
  const room = { emit: () => {}, disconnectSockets: () => {}, socketsLeave: () => {} };
  return {
    io: { to: () => room, in: () => room, emit: () => {} },
    disconnectBannedUser: async () => {},
    notifyOrgBanned: () => {},
    notifyOrgUnbanned: () => {},
  };
});

const kcDeleted: string[] = [];
mock.module('@/lib/keycloak.js', () => ({
  getAdminClient: async () => ({
    users: {
      findOne: async ({ id }: { id: string }) => ({ id, username: `${id}@test.local` }),
      del: async ({ id }: { id: string }) => { kcDeleted.push(id); },
    },
  }),
  updateUserSettings: async () => {},
  verifyUserPassword: async (_u: string, password: string) => password === 'bon-mot-de-passe',
}));

const { prisma } = await import('@/lib/prisma.js');

const RUN = `accdel-${Date.now()}`;
const ALICE = `${RUN}-alice`;   // supprime son compte
const BOB = `${RUN}-bob`;       // propriétaire de l'org
const USERS = [ALICE, BOB];
const ORG = `${RUN}-org`;
const SPACE = `${RUN}-space`;
const CAT = `${RUN}-cat`;
const THREAD = `${RUN}-thread`;

let server: Server;
let baseUrl = '';

const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const ids: Record<string, string> = {};

beforeAll(async () => {
  const { default: usersRouter } = await import('@/routes/users.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const sub = req.header('x-test-user');
    if (sub) (req as any).user = { sub };
    next();
  });
  app.use('/api/users', usersRouter);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  for (const id of USERS) {
    await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, publicKey: '{"kty":"RSA"}', avatarUrl: 'data:image/png;base64,AAAA' } });
  }
  await prisma.organization.create({ data: { id: ORG, ownerId: BOB, name: 'Org' } as any });
  for (const userId of USERS) {
    await prisma.orgMember.create({ data: { organizationId: ORG, userId, role: userId === BOB ? 'OWNER' : 'MEMBER' } });
  }
  await prisma.workSpace.create({ data: { id: SPACE, orgId: ORG, ownerId: BOB, name: 'Space', membersId: USERS } });
  await prisma.category.create({ data: { id: CAT, index: 0, name: 'Cat', workspaceId: SPACE, ownerId: BOB, membersId: USERS } });
  await prisma.thread.create({ data: { id: THREAD, index: 0, name: 'T', categoryId: CAT, workspaceId: SPACE, ownerId: BOB, membersId: USERS } as any });

  ids.message = (await prisma.message.create({ data: { threadId: THREAD, senderId: ALICE, content: 'salut', nonce: 'n' } as any })).id;
  ids.file = (await prisma.storedFile.create({
    data: { originalName: 'doc.pdf', mimeType: 'application/pdf', size: 1n, blobId: `${RUN}-blob`, hash: 'h', encryptedFileKey: 'k', keyVersion: 1, iv: 'iv', ownerId: ALICE, orgId: ORG, workspaceId: SPACE } as any,
  })).id;
  ids.dmToBob = (await prisma.dMMessage.create({ data: { senderId: ALICE, recipientId: BOB, content: 'coucou', nonce: 'n' } as any })).id;
  ids.dmFromBob = (await prisma.dMMessage.create({ data: { senderId: BOB, recipientId: ALICE, content: 're', nonce: 'n' } as any })).id;
  ids.dmSelf = (await prisma.dMMessage.create({ data: { senderId: ALICE, recipientId: ALICE, content: 'note perso', nonce: 'n' } as any })).id;
  ids.task = (await prisma.task.create({ data: { title: 'Tâche', creatorId: ALICE, organizationId: ORG, assignees: { connect: [{ id: ALICE }, { id: BOB }] } } as any })).id;
  await prisma.notification.create({ data: { userId: ALICE, type: 'MESSAGE', title: 't', body: 'b' } as any });
  await prisma.userDevice.create({ data: { id: `${RUN}-dev`, userId: ALICE, name: 'PC', platform: 'web', devicePublicKey: 'k', certificate: 'c', deviceEnvelope: 'e' } as any });
  ids.link = (await prisma.shareLink.create({
    data: { id: `${RUN}-link`, mode: 'PUBLIC', orgId: ORG, createdById: ALICE, fileId: ids.file, workspaceId: SPACE, keyVersion: 1, wrappedSecret: 's', expiresAt: new Date(Date.now() + 86_400_000) } as any,
  })).id;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.shareLink.deleteMany({ where: { orgId: ORG } });
  await prisma.task.deleteMany({ where: { organizationId: ORG } });
  await prisma.dMMessage.deleteMany({ where: { OR: [{ senderId: { in: USERS } }, { recipientId: { in: USERS } }] } });
  await prisma.storedFile.deleteMany({ where: { orgId: ORG } });
  await prisma.message.deleteMany({ where: { threadId: THREAD } });
  await prisma.thread.deleteMany({ where: { workspaceId: SPACE } });
  await prisma.category.deleteMany({ where: { workspaceId: SPACE } });
  await prisma.workSpace.deleteMany({ where: { orgId: ORG } });
  await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('Suppression de compte', () => {
  test('GET /me/deletion : le propriétaire d\'une org est bloqué, pas un simple membre', async () => {
    const bob = await (await send(BOB, 'GET', '/api/users/me/deletion')).json() as any;
    expect(bob.blockers.map((b: any) => b.code)).toContain('OWNS_ORGS');

    const alice = await (await send(ALICE, 'GET', '/api/users/me/deletion')).json() as any;
    expect(alice.blockers).toEqual([]);
    expect(alice.memberships.map((m: any) => m.id)).toEqual([ORG]);
  });

  test('refuse sans mot de passe, avec un mauvais mot de passe, et pour un propriétaire d\'org', async () => {
    expect((await send(ALICE, 'DELETE', '/api/users/me', {})).status).toBe(400);
    expect((await send(ALICE, 'DELETE', '/api/users/me', { password: 'faux' })).status).toBe(400);
    expect((await send(BOB, 'DELETE', '/api/users/me', { password: 'bon-mot-de-passe' })).status).toBe(409);
    expect(kcDeleted).toEqual([]);
  });

  test('supprime l\'identité et le personnel, garde les contenus d\'organisation', async () => {
    const res = await send(ALICE, 'DELETE', '/api/users/me', { password: 'bon-mot-de-passe' });
    expect(res.status).toBe(200);
    expect(kcDeleted).toEqual([ALICE]);

    // Fiche anonyme
    const user = await prisma.user.findUnique({ where: { id: ALICE } });
    expect(user?.deletedAt).not.toBeNull();
    expect(user?.name).toBe('Utilisateur supprimé');
    expect(user?.email).toBe('');
    expect(user?.avatarUrl).toBeNull();
    expect(user?.publicKey).toBeNull();

    // Contenus d'organisation conservés
    expect(await prisma.message.findUnique({ where: { id: ids.message } })).not.toBeNull();
    expect(await prisma.storedFile.findUnique({ where: { id: ids.file } })).not.toBeNull();
    expect(await prisma.dMMessage.findUnique({ where: { id: ids.dmToBob } })).not.toBeNull();
    expect(await prisma.dMMessage.findUnique({ where: { id: ids.dmFromBob } })).not.toBeNull();
    const task = await prisma.task.findUnique({ where: { id: ids.task }, include: { assignees: { select: { id: true } } } });
    expect(task).not.toBeNull();
    expect(task!.assignees.map(a => a.id)).toEqual([BOB]);

    // Personnel supprimé
    expect(await prisma.dMMessage.findUnique({ where: { id: ids.dmSelf } })).toBeNull();
    expect(await prisma.notification.count({ where: { userId: ALICE } })).toBe(0);
    expect(await prisma.userDevice.count({ where: { userId: ALICE } })).toBe(0);

    // A quitté l'organisation
    expect(await prisma.orgMember.count({ where: { userId: ALICE } })).toBe(0);
    const space = await prisma.workSpace.findUnique({ where: { id: SPACE }, select: { membersId: true } });
    expect(space?.membersId).toEqual([BOB]);

    // Lien de partage révoqué, fichier toujours là
    const link = await prisma.shareLink.findUnique({ where: { id: ids.link } });
    expect(link?.revokedAt).not.toBeNull();
  });

  test('le jeton encore valide ne permet plus rien', async () => {
    const { getBanState } = await import('@/services/banService.js');
    expect((await getBanState(ALICE)).deleted).toBe(true);
  });
});

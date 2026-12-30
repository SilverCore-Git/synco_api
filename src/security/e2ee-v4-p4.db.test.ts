import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * E2EE v4, phase 4 (interface) — compléments côté API :
 * - les anciennes routes PIN / clés refusent un compte v4 (sinon une session volée remplacerait
 *   publicSignKey et ferait accepter ses propres appareils, ou réintroduirait un PIN testable) ;
 * - /rotate peut retirer plusieurs appareils d'un coup (appareils non certifiés à purger) ;
 * - /reset : réinitialisation de dernier recours, protégée par le code reçu par e-mail.
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));
mock.module('@/middleware/authMiddleware.js', () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const { prisma } = await import('@/lib/prisma.js');
const { withProof } = await import('./v4Proof.testutil.js');

const RUN = `e4p4-${Date.now()}`;
const V4 = `${RUN}-v4`;
const V3 = `${RUN}-v3`;
const USERS = [V4, V3];

let server: Server;
let baseUrl = '';
const uuid = () => crypto.randomUUID();

const signPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const SIGN_PUB = JSON.stringify(await crypto.subtle.exportKey('jwk', signPair.publicKey));
const jwk = (tag: string) => JSON.stringify({ kty: 'EC', crv: 'P-256', x: `x-${tag}-${'a'.repeat(30)}`, y: `y-${tag}-${'b'.repeat(30)}` });
const envelope = (tag: string) => `env-${tag}-${'c'.repeat(40)}`;
const certify = async (key: CryptoKey, userId: string, id: string, platform: string, publicKey: string) => {
  const d = JSON.parse(publicKey);
  const canonical = JSON.stringify({ kty: 'EC', crv: 'P-256', x: d.x, y: d.y });
  const msg = new TextEncoder().encode(`synco-e4-device-cert|${userId}|${id}|${platform}|${canonical}`);
  return Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, msg)).toString('base64');
};
const device = async (tag: string, userId: string, key = signPair.privateKey) => {
  const id = uuid();
  const publicKey = jwk(tag);
  return { id, name: `Appareil ${tag}`, platform: 'web', publicKey, certificate: await certify(key, userId, id, 'web', publicKey), envelope: envelope(tag) };
};
const rewrap = () => ({
  encryptedPrivateKey: 'new-priv-' + 'd'.repeat(40), keyIv: 'iv2-' + 'e'.repeat(20),
  encryptedSignPrivateKey: 'new-sign-' + 'f'.repeat(40), signKeyIv: 'iv2-' + 'g'.repeat(20),
});

const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const addDevice = async (tag: string) => {
  const d = await device(tag, V4);
  await prisma.userDevice.create({ data: { id: d.id, userId: V4, name: d.name, platform: d.platform, devicePublicKey: d.publicKey, certificate: d.certificate, deviceEnvelope: d.envelope } });
  return d.id;
};

beforeAll(async () => {
  const { default: v4Router } = await import('@/routes/e2eeV4.js');
  const { default: usersRouter } = await import('@/routes/users.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const sub = req.header('x-test-user');
    if (sub) (req as any).user = { sub };
    next();
  });
  app.use('/api/e2ee/v4', v4Router);
  app.use('/api/users', usersRouter);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
  await prisma.user.update({ where: { id: V4 }, data: { pinSalt: 'v4:', publicKey: '{"kty":"RSA","n":"old"}', publicSignKey: SIGN_PUB, encryptedPrivateKey: 'old-priv', keyIv: 'old-iv' } });
  await prisma.user.update({ where: { id: V3 }, data: { pinSalt: 'v3:salt', publicKey: '{"kty":"RSA","n":"abc"}', publicSignKey: SIGN_PUB } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.deviceLinkRequest.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.accountRecovery.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userDevice.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.pinResetRequest.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.notification.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userPinSecret.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('anciennes routes PIN / clés pour un compte v4', () => {
  test('toutes refusées (409), et rien n\'est modifié', async () => {
    const attacker = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'evil', y: 'evil' });
    const calls: Array<[string, string, unknown]> = [
      ['PATCH', '/api/users/me/signKey', { publicSignKey: attacker }],
      ['PATCH', '/api/users/me/publicKey', { publicKey: '{"kty":"RSA","n":"evil"}' }],
      ['POST', '/api/users/me/initE2EE', { iv: 'a', pinSalt: 'v3:x', publicKey: 'p', encryptedPrivateKey: 'e' }],
      ['POST', '/api/users/me/resetE2EE', { iv: 'a', pinSalt: 'v3:x', publicKey: 'p', encryptedPrivateKey: 'e' }],
      ['POST', '/api/users/me/pin/migrate', { pinSalt: 'v3:x', iv: 'a', encryptedPrivateKey: 'e', verifier: 'v', wrapSecret: 'w' }],
      ['POST', '/api/users/me/pin/unlock', { verifier: 'v'.repeat(44) }],
    ];
    for (const [method, path, body] of calls) {
      expect([method, path, (await send(V4, method, path, body)).status]).toEqual([method, path, 409]);
    }
    const user = await prisma.user.findUnique({ where: { id: V4 }, select: { pinSalt: true, publicSignKey: true, publicKey: true, encryptedPrivateKey: true } });
    expect(user).toEqual({ pinSalt: 'v4:', publicSignKey: SIGN_PUB, publicKey: '{"kty":"RSA","n":"old"}', encryptedPrivateKey: 'old-priv' });
  });

  test('un compte v3 garde l\'accès à ces routes', async () => {
    const res = await send(V3, 'PATCH', '/api/users/me/signKey', { publicSignKey: SIGN_PUB });
    expect(res.status).toBe(200);
  });
});

describe('POST /rotate : plusieurs appareils retirés', () => {
  test('removeDeviceIds retire tous les appareils listés en une transaction', async () => {
    const keep = await addDevice('keep');
    const bad1 = await addDevice('bad1');
    const bad2 = await addDevice('bad2');

    // il manque l'enveloppe d'un appareil restant
    const partial = await send(V4, 'POST', '/api/e2ee/v4/rotate', await withProof(signPair.privateKey, V4, 'rotate', { removeDeviceIds: [bad1], identity: rewrap(), envelopes: [{ deviceId: keep, envelope: envelope('k') }] }));
    expect(partial.status).toBe(409);
    // un identifiant inconnu fait échouer le tout
    const unknown = await send(V4, 'POST', '/api/e2ee/v4/rotate', await withProof(signPair.privateKey, V4, 'rotate', { removeDeviceIds: [bad1, bad2, uuid()], identity: rewrap(), envelopes: [{ deviceId: keep, envelope: envelope('k') }] }));
    expect(unknown.status).toBe(404);

    const ok = await send(V4, 'POST', '/api/e2ee/v4/rotate', await withProof(signPair.privateKey, V4, 'rotate', { removeDeviceIds: [bad1, bad2], identity: rewrap(), envelopes: [{ deviceId: keep, envelope: envelope('k2') }] }));
    expect(ok.status).toBe(200);
    const left = await prisma.userDevice.findMany({ where: { userId: V4 }, select: { id: true, deviceEnvelope: true } });
    expect(left).toEqual([{ id: keep, deviceEnvelope: envelope('k2') }]);
  });
});

describe('POST /reset (dernier recours)', () => {
  const newIdentity = () => ({ ...rewrap(), publicKey: '{"kty":"RSA","n":"fresh"}', publicSignKey: SIGN_PUB });

  test('sans code e-mail validé : refusé, rien ne change', async () => {
    const before = await prisma.userDevice.count({ where: { userId: V4 } });
    const res = await send(V4, 'POST', '/api/e2ee/v4/reset', { device: await device('r0', V4), identity: newIdentity() });
    expect(res.status).toBe(403);
    expect(await prisma.userDevice.count({ where: { userId: V4 } })).toBe(before);
  });

  test('compte non v4 : refusé', async () => {
    const res = await send(V3, 'POST', '/api/e2ee/v4/reset', { device: await device('r1', V3), identity: newIdentity() });
    expect(res.status).toBe(409);
  });

  test('certificat non signé par la nouvelle identité : refusé', async () => {
    const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    await prisma.pinResetRequest.upsert({ where: { userId: V4 }, create: { userId: V4, codeHash: 'h', expiresAt: new Date(Date.now() + 60_000), verifiedAt: new Date() }, update: { verifiedAt: new Date() } });
    const res = await send(V4, 'POST', '/api/e2ee/v4/reset', { device: await device('r2', V4, other.privateKey), identity: newIdentity() });
    expect(res.status).toBe(400);
    // le code n'a pas été consommé par une requête invalide
    expect(await prisma.pinResetRequest.findUnique({ where: { userId: V4 } })).not.toBeNull();
  });

  test('copies de clé d\'espace : retirées si un autre membre détient la clé, gardées sinon', async () => {
    const org = await prisma.organization.create({ data: { id: uuid(), name: 'reset', ownerId: V3 } });
    const [shared, alone] = await Promise.all(['a', 'b'].map((name) => prisma.workSpace.create({ data: { id: uuid(), name, orgId: org.id, ownerId: V3, membersId: [V3, V4] } })));
    await prisma.workspaceKey.createMany({ data: [
      { workspaceId: shared!.id, userId: V4, encryptedKey: 'x' }, { workspaceId: shared!.id, userId: V3, encryptedKey: 'y' }, { workspaceId: alone!.id, userId: V4, encryptedKey: 'z' },
    ] });
    try {
      await prisma.pinResetRequest.upsert({ where: { userId: V4 }, create: { userId: V4, codeHash: 'h', expiresAt: new Date(Date.now() + 60_000), verifiedAt: new Date() }, update: { verifiedAt: new Date() } });
      expect((await send(V4, 'POST', '/api/e2ee/v4/reset', { device: await device('ws', V4), identity: newIdentity() })).status).toBe(200);
      const left = await prisma.workspaceKey.findMany({ where: { workspaceId: { in: [shared!.id, alone!.id] } }, select: { workspaceId: true, userId: true } });
      expect(left).toHaveLength(2);
      expect(left).toEqual(expect.arrayContaining([{ workspaceId: shared!.id, userId: V3 }, { workspaceId: alone!.id, userId: V4 }]));
    } finally {
      await prisma.workspaceKey.deleteMany({ where: { workspaceId: { in: [shared!.id, alone!.id] } } });
      await prisma.workSpace.deleteMany({ where: { orgId: org.id } });
      await prisma.organization.delete({ where: { id: org.id } });
    }
  });

  test('avec code validé : appareils, récupération et liaisons remplacés, code à usage unique', async () => {
    await prisma.accountRecovery.upsert({ where: { userId: V4 }, create: { userId: V4, recoveryEnvelope: 'old-rec' }, update: { recoveryEnvelope: 'old-rec' } });
    await prisma.deviceLinkRequest.create({ data: { id: uuid(), userId: V4, devicePublicKey: jwk('l'), name: 'l', platform: 'web', expiresAt: new Date(Date.now() + 60_000) } });
    await prisma.pinResetRequest.upsert({ where: { userId: V4 }, create: { userId: V4, codeHash: 'h', expiresAt: new Date(Date.now() + 60_000), verifiedAt: new Date() }, update: { verifiedAt: new Date() } });

    const fresh = await device('fresh', V4);
    const res = await send(V4, 'POST', '/api/e2ee/v4/reset', { device: fresh, identity: newIdentity(), recoveryEnvelope: envelope('new-rec') });
    expect(res.status).toBe(200);

    expect((await prisma.userDevice.findMany({ where: { userId: V4 }, select: { id: true } })).map((d) => d.id)).toEqual([fresh.id]);
    expect((await prisma.accountRecovery.findUnique({ where: { userId: V4 } }))?.recoveryEnvelope).toBe(envelope('new-rec'));
    expect(await prisma.deviceLinkRequest.count({ where: { userId: V4 } })).toBe(0);
    const user = await prisma.user.findUnique({ where: { id: V4 }, select: { pinSalt: true, publicKey: true } });
    expect(user).toEqual({ pinSalt: 'v4:', publicKey: '{"kty":"RSA","n":"fresh"}' });

    const again = await send(V4, 'POST', '/api/e2ee/v4/reset', { device: await device('again', V4), identity: newIdentity() });
    expect(again.status).toBe(403);
  });
});

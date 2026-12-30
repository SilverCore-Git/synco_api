import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { ml_dsa44, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

/**
 * E2EE v5 (P1, D26-D28) : certificats de clé de messages.
 * - publication vérifiée contre l'identité ML-DSA-87 du compte (et refusée pour un compte v4) ;
 * - une seule clé active par appareil ; lecture par mkid, seule ou par lot ;
 * - retrait d'un appareil (/v4/rotate) : la clé est révoquée, jamais supprimée.
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('@/lib/prisma.js');
const { withProof } = await import('./v4Proof.testutil.js');
const { MKC1_DOMAIN, messageKeyId, mkc1Bytes } = await import('@/utils/messageKeyCert.js');

const RUN = `e5mk-${Date.now()}`;
const V5 = `${RUN}-v5`;
const V4 = `${RUN}-v4`;
const V4R = `${RUN}-v4r`;
const USERS = [V5, V4, V4R];

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const akp = (alg: string, pub: Uint8Array) => JSON.stringify({ alg, kty: 'AKP', pub: b64u(pub) });

const identity = ml_dsa87.keygen(new Uint8Array(32).fill(0x51));
const otherIdentity = ml_dsa87.keygen(new Uint8Array(32).fill(0x52));
const IDENTITY_PUB = akp('ML-DSA-87', identity.publicKey);

let seedByte = 0x60;
const newMessageKey = () => akp('ML-DSA-44', ml_dsa44.keygen(new Uint8Array(32).fill(seedByte++)).publicKey);

const certify = (userId: string, deviceId: string, publicKey: string, issuedAt = Date.now(), secretKey = identity.secretKey) => {
  const mkid = messageKeyId(publicKey);
  const certificate = Buffer.from(ml_dsa87.sign(mkc1Bytes({ userId, deviceId, mkid, publicKey, issuedAt }), secretKey, { context: new TextEncoder().encode(MKC1_DOMAIN) })).toString('base64');
  return { mkid, body: { deviceId, publicKey, issuedAt, certificate } };
};

// Compte à identité ECDSA pour /v4/rotate : la preuve V4A1 y est encore en ECDSA.
const ecdsa = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const ECDSA_PUB = JSON.stringify(await crypto.subtle.exportKey('jwk', ecdsa.publicKey));

let server: Server;
let baseUrl = '';
const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const addDevice = async (userId: string) => {
  const id = crypto.randomUUID();
  await prisma.userDevice.create({ data: { id, userId, name: id.slice(0, 4), platform: 'web', devicePublicKey: '{}', certificate: 'c', deviceEnvelope: 'e' } });
  return id;
};

beforeAll(async () => {
  const { default: v4Router } = await import('@/routes/e2eeV4.js');
  const { default: v5Router } = await import('@/routes/e2eeV5.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const sub = req.header('x-test-user');
    if (sub) (req as any).user = { sub };
    next();
  });
  app.use('/api/e2ee/v4', v4Router);
  app.use('/api/e2ee/v5', v5Router);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;

  for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
  await prisma.user.update({ where: { id: V5 }, data: { pinSalt: 'v4:', publicKey: '{"alg":"ML-KEM-1024","kty":"AKP","pub":"x"}', publicSignKey: IDENTITY_PUB } });
  await prisma.user.update({ where: { id: V4 }, data: { pinSalt: 'v4:', publicKey: '{"kty":"RSA","n":"abc"}', publicSignKey: '{"crv":"P-256","kty":"EC","x":"a","y":"b"}' } });
  await prisma.user.update({ where: { id: V4R }, data: { pinSalt: 'v4:', publicKey: '{"kty":"RSA","n":"abc"}', publicSignKey: ECDSA_PUB, encryptedPrivateKey: 'old-priv', keyIv: 'old-iv' } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.messageKeyCertificate.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userDevice.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.deviceLinkRequest.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.notification.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('POST /api/e2ee/v5/message-keys', () => {
  test('certificat valide : enregistré, relu par mkid', async () => {
    const dev = await addDevice(V5);
    const pk = newMessageKey();
    const { mkid, body } = certify(V5, dev, pk);
    const res = await send(V5, 'POST', '/api/e2ee/v5/message-keys', body);
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ mkid });

    const got = await send(V4, 'GET', `/api/e2ee/v5/message-keys/${mkid}`);
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual({ mkid, userId: V5, deviceId: dev, publicKey: pk, issuedAt: body.issuedAt, certificate: body.certificate, revokedAt: null });
  });

  test('refusé : autre identité, autre appareil, appareil d\'un autre compte, date hors tolérance, clé 87', async () => {
    const dev = await addDevice(V5);
    const foreignDev = await addDevice(V4);
    const pk = newMessageKey();
    const post = (body: unknown) => send(V5, 'POST', '/api/e2ee/v5/message-keys', body);

    expect((await post(certify(V5, dev, pk, Date.now(), otherIdentity.secretKey).body)).status).toBe(400);
    expect((await post({ ...certify(V5, dev, pk).body, deviceId: await addDevice(V5) })).status).toBe(400);
    expect((await post(certify(V5, foreignDev, pk).body)).status).toBe(404);
    expect((await post(certify(V5, dev, pk, Date.now() - 3_600_000).body)).status).toBe(400);
    expect((await post({ ...certify(V5, dev, pk).body, publicKey: IDENTITY_PUB })).status).toBe(400);
    expect(await prisma.messageKeyCertificate.count({ where: { id: messageKeyId(pk) } })).toBe(0);
  });

  test('compte sans identité v5 : 409', async () => {
    const dev = await addDevice(V4);
    expect((await send(V4, 'POST', '/api/e2ee/v5/message-keys', certify(V4, dev, newMessageKey()).body)).status).toBe(409);
  });

  test('nouvelle clé pour un appareil : la précédente est révoquée ; même mkid publié deux fois : 409', async () => {
    const dev = await addDevice(V5);
    const first = certify(V5, dev, newMessageKey());
    const second = certify(V5, dev, newMessageKey());
    expect((await send(V5, 'POST', '/api/e2ee/v5/message-keys', first.body)).status).toBe(201);
    expect((await send(V5, 'POST', '/api/e2ee/v5/message-keys', second.body)).status).toBe(201);
    expect((await send(V5, 'POST', '/api/e2ee/v5/message-keys', second.body)).status).toBe(409);

    const rows = await prisma.messageKeyCertificate.findMany({ where: { deviceId: dev }, select: { id: true, revokedAt: true } });
    expect(rows.find((r) => r.id === first.mkid)?.revokedAt).toBeInstanceOf(Date);
    expect(rows.find((r) => r.id === second.mkid)?.revokedAt).toBeNull();
  });
});

describe('lecture', () => {
  test('lot : mkid inconnus absents, mkid mal formés refusés', async () => {
    const dev = await addDevice(V5);
    const { mkid, body } = certify(V5, dev, newMessageKey());
    expect((await send(V5, 'POST', '/api/e2ee/v5/message-keys', body)).status).toBe(201);
    const res = await send(V4, 'POST', '/api/e2ee/v5/message-keys/lookup', { mkids: [mkid, 'A'.repeat(22), mkid] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Array<{ mkid: string }>).map((c: { mkid: string }) => c.mkid)).toEqual([mkid]);
    expect((await send(V4, 'POST', '/api/e2ee/v5/message-keys/lookup', { mkids: ['court'] })).status).toBe(400);
    expect((await send(V4, 'GET', '/api/e2ee/v5/message-keys/court')).status).toBe(400);
    expect((await send(V4, 'GET', `/api/e2ee/v5/message-keys/${'B'.repeat(22)}`)).status).toBe(404);
  });
});

describe('chaînes de transitions, lecture groupée', () => {
  test('mêmes données que la lecture une par une, dans l\'ordre ; personne sans chaîne : liste vide ; bornes', async () => {
    const row = (userId: string, seq: number) => ({ userId, seq, oldPublicSignKey: `o${seq}`, newPublicKey: `k${seq}`, newPublicSignKey: `s${seq}`, signature: `sig${seq}` });
    await prisma.identityTransition.createMany({ data: [row(V5, 1), row(V5, 0), row(V4, 0)] });
    try {
      const res = await send(V4, 'POST', '/api/e2ee/v5/transitions/lookup', { userIds: [V5, V4, V4R, 'inconnu', V5] });
      expect(res.status).toBe(200);
      const { chains } = (await res.json()) as { chains: Record<string, Array<{ seq: number }>> };
      expect(Object.keys(chains).sort()).toEqual([V5, V4, V4R, 'inconnu'].sort());
      for (const id of [V5, V4, V4R]) expect(chains[id]).toEqual(await (await send(V4, 'GET', `/api/e2ee/v4/users/${id}/transitions`)).json() as never);
      expect(chains[V5]!.map((t) => t.seq)).toEqual([0, 1]);
      expect(chains.inconnu).toEqual([]);
      expect((await send(V4, 'POST', '/api/e2ee/v5/transitions/lookup', { userIds: [] })).status).toBe(400);
      expect((await send(V4, 'POST', '/api/e2ee/v5/transitions/lookup', { userIds: Array.from({ length: 51 }, (_, i) => `u${i}`) })).status).toBe(400);
    } finally {
      await prisma.identityTransition.deleteMany({ where: { userId: { in: USERS } } });
    }
  });
});

describe('retrait d\'appareil (/v4/rotate)', () => {
  test('la clé de messages de l\'appareil retiré est révoquée, pas supprimée', async () => {
    const keep = await addDevice(V4R);
    const gone = await addDevice(V4R);
    const kept = certify(V4R, keep, newMessageKey());
    const removed = certify(V4R, gone, newMessageKey());
    for (const c of [kept, removed]) {
      await prisma.messageKeyCertificate.create({
        data: { id: c.mkid, userId: V4R, deviceId: c.body.deviceId, publicKey: c.body.publicKey, issuedAt: new Date(c.body.issuedAt), certificate: c.body.certificate },
      });
    }
    const body = await withProof(ecdsa.privateKey, V4R, 'rotate', {
      removeDeviceId: gone,
      identity: { encryptedPrivateKey: 'p'.repeat(40), keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) },
      envelopes: [{ deviceId: keep, envelope: 'env-' + 'x'.repeat(40) }],
    });
    const res = await send(V4R, 'POST', '/api/e2ee/v4/rotate', body);
    expect(res.status).toBe(200);

    const after = await prisma.messageKeyCertificate.findMany({ where: { id: { in: [kept.mkid, removed.mkid] } }, select: { id: true, revokedAt: true } });
    expect(after.find((r) => r.id === removed.mkid)?.revokedAt).toBeInstanceOf(Date);
    expect(after.find((r) => r.id === kept.mkid)?.revokedAt).toBeNull();
    expect(await prisma.userDevice.count({ where: { id: gone } })).toBe(0);
  });
});

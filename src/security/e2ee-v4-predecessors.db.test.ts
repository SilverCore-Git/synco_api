import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * Anciennes clés de signature reconnues par la clé ACTUELLE du compte : seule sa signature fait foi, sur des clés que le
 * compte a vraiment portées, et une liste publiée ne rétrécit jamais.
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/middleware/authMiddleware.js', () => ({ default: (_req: unknown, _res: unknown, next: () => void) => next() }));
mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));
const { prisma } = await import('@/lib/prisma.js');
const { canonicalEc, canonicalRsa, identityPredecessorsMessage, identityTransitionMessage, signKeyFingerprint } = await import('@/services/e2eeV4Service.js');
const { withProof } = await import('./v4Proof.testutil.js');

const RUN = `e4pre-${Date.now()}`;
const U = `${RUN}-u`;
const FRESH = `${RUN}-fresh`;
let server: Server;
let baseUrl = '';
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');
const send = (method: string, path: string, body?: unknown, as = U) =>
  fetch(`${baseUrl}/api/e2ee/v4${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': as }, body: body === undefined ? undefined : JSON.stringify(body) });

interface Key { priv: CryptoKey; pub: string; fp: string }
const ec = async (): Promise<Key> => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = canonicalEc(JSON.stringify(await crypto.subtle.exportKey('jwk', pair.publicKey)))!;
  return { priv: pair.privateKey, pub, fp: await signKeyFingerprint(pub) };
};
const rsaPub = async () => canonicalRsa(JSON.stringify(await crypto.subtle.exportKey('jwk', (await crypto.subtle.generateKey(
  { name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt'])).publicKey)))!;
const sign = async (key: Key, message: Uint8Array) => b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.priv, Uint8Array.from(message)));
const list = async (signer: Key, keys: string[], userId = U, about = signer.pub) => ({ keys, signature: await sign(signer, identityPredecessorsMessage(userId, about, keys)) });
const transition = async (seq: number, from: Key, to: Key) => {
  const pub = await rsaPub();
  return { userId: U, seq, oldPublicSignKey: from.pub, newPublicKey: pub, newPublicSignKey: to.pub, signature: await sign(from, identityTransitionMessage(U, seq, from.pub, pub, to.pub)) };
};
const served = async () => (await (await send('GET', `/users/${U}/transitions`)).json()) as Array<{ predecessors: string[] | null; predecessorsSignature: string | null }>;

let a: Key, b: Key, c: Key, other: Key;
const device = crypto.randomUUID();
const deviceKey = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) });

beforeAll(async () => {
  const { default: router } = await import('@/routes/e2eeV4.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/e2ee/v4', router);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  [a, b, c, other] = await Promise.all([ec(), ec(), ec(), ec()]) as [Key, Key, Key, Key];
  for (const [id, key] of [[U, c], [FRESH, other]] as const) {
    await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, pinSalt: 'v4:', publicKey: await rsaPub(), publicSignKey: key.pub, encryptedPrivateKey: 'priv-' + 'd'.repeat(40) } });
  }
  await prisma.identityTransition.create({ data: await transition(0, a, b) });
  await prisma.identityTransition.create({ data: await transition(1, b, c) });
  await prisma.userDevice.create({ data: { id: device, userId: U, name: 'd', platform: 'web', devicePublicKey: deviceKey, certificate: 'c', deviceEnvelope: 'e' } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.identityTransition.deleteMany({ where: { userId: U } });
  await prisma.userDevice.deleteMany({ where: { userId: U } });
  await prisma.notification.deleteMany({ where: { userId: U } });
  await prisma.user.deleteMany({ where: { id: { in: [U, FRESH] } } });
  await prisma.$disconnect();
});

describe('PUT /identity/predecessors', () => {
  test('refus : mauvais signataire, clé étrangère au compte, ordre changé, doublon, clé actuelle, autre compte', async () => {
    const bad = [
      await list(b, [a.fp]),
      await list(b, [a.fp], U, c.pub),
      await list(c, [other.fp]),
      await list(c, [b.fp, a.fp]),
      await list(c, [a.fp, a.fp]),
      await list(c, [a.fp, c.fp]),
      await list(c, [a.fp, b.fp], FRESH),
    ];
    for (const body of bad) expect((await send('PUT', '/identity/predecessors', body)).status).toBe(400);
    expect((await served()).every((t) => t.predecessors === null && t.predecessorsSignature === null)).toBe(true);
  });

  test('compte sans renouvellement : 404', async () => {
    expect((await send('PUT', '/identity/predecessors', await list(other, [a.fp], FRESH), FRESH)).status).toBe(404);
  });

  test('liste valide : servie sur la transition qui a introduit la clé actuelle ; elle ne rétrécit jamais', async () => {
    const partial = await list(c, [b.fp]);
    expect((await send('PUT', '/identity/predecessors', partial)).status).toBe(200);
    expect(await served()).toMatchObject([{ predecessors: null }, { predecessors: [b.fp], predecessorsSignature: partial.signature }]);
    const full = await list(c, [a.fp, b.fp]);
    expect((await send('PUT', '/identity/predecessors', full)).status).toBe(200);
    expect((await send('PUT', '/identity/predecessors', partial)).status).toBe(409);
    expect((await served())[1]).toMatchObject({ predecessors: [a.fp, b.fp], predecessorsSignature: full.signature });
  });
});

describe('POST /rotate-identity avec les anciennes clés', () => {
  const rotation = async (to: Key, predecessors?: { keys: string[]; signature: string }) => {
    const { userId: _u, newPublicKey, newPublicSignKey, oldPublicSignKey: _o, ...t } = await transition(2, c, to);
    const d = JSON.parse(deviceKey);
    const cert = await sign(to, new TextEncoder().encode(`synco-e4-device-cert|${U}|${device}|web|${JSON.stringify({ kty: 'EC', crv: 'P-256', x: d.x, y: d.y })}`));
    return withProof(c.priv, U, 'rotate-identity', {
      transition: { ...t, publicKey: newPublicKey, publicSignKey: newPublicSignKey, ...(predecessors ? { predecessors } : {}) },
      identity: { encryptedPrivateKey: 'p'.repeat(40), keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) },
      devices: [{ deviceId: device, envelope: 'e'.repeat(40), certificate: cert }], identityArchive: 'a'.repeat(40),
    });
  };

  test('liste non signée par la NOUVELLE clé : refusée ; liste valide : enregistrée avec la transition', async () => {
    const d = await ec();
    const keys = [a.fp, b.fp, c.fp];
    expect((await send('POST', '/rotate-identity', await rotation(d, await list(c, keys, U, d.pub)))).status).toBe(400);
    expect(await prisma.identityTransition.count({ where: { userId: U } })).toBe(2);
    expect((await send('POST', '/rotate-identity', await rotation(d, await list(d, keys)))).status).toBe(200);
    expect((await served())[2]).toMatchObject({ predecessors: keys });
  });
});

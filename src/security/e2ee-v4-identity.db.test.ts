import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * E2EE v4, P7 — rotation d'identité : la transition doit être signée par la clé de signature
 * ACTUELLE (une session volée ne suffit pas), chaque appareil restant doit recevoir un certificat
 * de la NOUVELLE identité, l'archive des anciennes clés suit chaque rotation d'AK.
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/middleware/authMiddleware.js', () => ({
  default: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));
const { prisma } = await import('@/lib/prisma.js');
const { canonicalEc, canonicalRsa, identityTransitionMessage } = await import('@/services/e2eeV4Service.js');
const { withProof } = await import('./v4Proof.testutil.js');

const RUN = `e4id-${Date.now()}`;
const U = `${RUN}-u`;
let server: Server;
let baseUrl = '';
const b64 = (b: ArrayBuffer) => Buffer.from(b).toString('base64');
const env = (t: string) => `env-${t}-${'c'.repeat(40)}`;
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}/api/e2ee/v4${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': U }, body: body === undefined ? undefined : JSON.stringify(body) });

const ecPair = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const jwk = async (k: CryptoKey) => JSON.stringify(await crypto.subtle.exportKey('jwk', k));
const rsaPub = async () => jwk((await crypto.subtle.generateKey({ name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['encrypt', 'decrypt'])).publicKey);
const certify = async (key: CryptoKey, id: string, platform: string, publicKey: string) => {
  const d = JSON.parse(publicKey);
  const msg = new TextEncoder().encode(`synco-e4-device-cert|${U}|${id}|${platform}|${JSON.stringify({ kty: 'EC', crv: 'P-256', x: d.x, y: d.y })}`);
  return b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, msg));
};
const identity = { encryptedPrivateKey: 'p'.repeat(40), keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) };

let current: CryptoKeyPair;
const deviceKey = JSON.stringify({ kty: 'EC', crv: 'P-256', x: 'x'.repeat(43), y: 'y'.repeat(43) });
const devA = crypto.randomUUID();
const devB = crypto.randomUUID();

async function body(opts: { signer?: CryptoKey; seq?: number; certKey?: CryptoKey; devices?: string[]; remove?: string[]; archive?: string } = {}) {
  const next = await ecPair();
  const newPub = canonicalRsa(await rsaPub())!;
  const newSign = canonicalEc(await jwk(next.publicKey))!;
  const oldSign = canonicalEc(await jwk(current.publicKey))!;
  const seq = opts.seq ?? await prisma.identityTransition.count({ where: { userId: U } });
  const signature = b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, opts.signer ?? current.privateKey, identityTransitionMessage(U, seq, oldSign, newPub, newSign)));
  const devices = await Promise.all((opts.devices ?? [devA, devB]).map(async (deviceId) => ({
    deviceId, envelope: env(deviceId.slice(0, 4)), certificate: await certify(opts.certKey ?? next.privateKey, deviceId, 'web', deviceKey),
  })));
  const raw = { transition: { seq, publicKey: newPub, publicSignKey: newSign, signature }, identity, devices, identityArchive: opts.archive ?? env('archive'), ...(opts.remove ? { removeDeviceIds: opts.remove } : {}) };
  return { next, payload: await withProof(opts.signer ?? current.privateKey, U, 'rotate-identity', raw) };
}

beforeAll(async () => {
  const { default: router } = await import('@/routes/e2eeV4.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/e2ee/v4', router);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  current = await ecPair();
  await prisma.user.create({ data: { id: U, email: `${U}@test.local`, name: U, pinSalt: 'v4:', publicKey: await rsaPub(), publicSignKey: await jwk(current.publicKey), encryptedPrivateKey: 'priv-' + 'd'.repeat(40) } });
  for (const id of [devA, devB]) await prisma.userDevice.create({ data: { id, userId: U, name: id.slice(0, 4), platform: 'web', devicePublicKey: deviceKey, certificate: await certify(current.privateKey, id, 'web', deviceKey), deviceEnvelope: 'e' } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.identityTransition.deleteMany({ where: { userId: U } });
  await prisma.userDevice.deleteMany({ where: { userId: U } });
  await prisma.notification.deleteMany({ where: { userId: U } });
  await prisma.user.deleteMany({ where: { id: U } });
  await prisma.$disconnect();
});

describe('POST /rotate-identity', () => {
  test('transition signée par une autre clé que la clé actuelle : refusée, rien ne change', async () => {
    const intruder = await ecPair();
    const { payload } = await body({ signer: intruder.privateKey });
    expect((await send('POST', '/rotate-identity', payload)).status).toBe(403);
    // preuve valide (session + identité) mais transition signée par une autre clé : 400
    const forged = await body({ signer: intruder.privateKey });
    const reproved = await withProof(current.privateKey, U, 'rotate-identity', { ...forged.payload, proof: undefined });
    expect((await send('POST', '/rotate-identity', reproved)).status).toBe(400);
    expect(await prisma.identityTransition.count({ where: { userId: U } })).toBe(0);
  });

  test('certificat d\'appareil non signé par la nouvelle identité : refusé', async () => {
    const { payload } = await body({ certKey: current.privateKey });
    expect((await send('POST', '/rotate-identity', payload)).status).toBe(400);
  });

  test('couverture incomplète : 409 ; mauvais rang : 409', async () => {
    expect((await send('POST', '/rotate-identity', (await body({ devices: [devA] })).payload)).status).toBe(409);
    expect((await send('POST', '/rotate-identity', (await body({ seq: 5 })).payload)).status).toBe(409);
  });

  test('rotation valide : clés, certificats, archive et chaîne publique mis à jour ; un appareil retiré', async () => {
    const { next, payload } = await body({ devices: [devA], remove: [devB] });
    const res = await send('POST', '/rotate-identity', payload);
    expect(res.status).toBe(200);
    const user = await prisma.user.findUnique({ where: { id: U }, select: { publicKey: true, publicSignKey: true, identityArchive: true } });
    expect(user).toEqual({ publicKey: payload.transition.publicKey, publicSignKey: payload.transition.publicSignKey, identityArchive: env('archive') });
    expect(await prisma.userDevice.findUnique({ where: { id: devB } })).toBeNull();
    expect((await prisma.userDevice.findUnique({ where: { id: devA } }))?.certificate).toBe(payload.devices[0]!.certificate);

    const chain = await (await send('GET', `/users/${U}/transitions`)).json() as Array<{ seq: number; newPublicSignKey: string }>;
    expect(chain.map((t) => t.seq)).toEqual([0]);
    expect(chain[0]!.newPublicSignKey).toBe(payload.transition.publicSignKey);
    expect(await (await send('GET', '/identity/archive')).json()).toEqual({ identityArchive: env('archive') });

    // l'ancienne clé ne peut plus rien signer : ni preuve (403) ni transition
    expect((await send('POST', '/rotate-identity', (await body({ devices: [devA] })).payload)).status).toBe(403);
    current = next;
  });

  test('rotation d\'AK après une rotation d\'identité : la nouvelle archive est obligatoire', async () => {
    const without = await send('POST', '/rotate', await withProof(current.privateKey, U, 'rotate', { identity, envelopes: [{ deviceId: devA, envelope: env('r') }] }));
    expect(without.status).toBe(400);
    const ok = await send('POST', '/rotate', await withProof(current.privateKey, U, 'rotate', { identity, identityArchive: env('archive2'), envelopes: [{ deviceId: devA, envelope: env('r') }] }));
    expect(ok.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: U }, select: { identityArchive: true } }))?.identityArchive).toBe(env('archive2'));
  });

  test('deux rotations simultanées parties du même état : une seule passe, l\'état reste cohérent', async () => {
    const make = (tag: string) => withProof(current.privateKey, U, 'rotate', {
      identity: { ...identity, encryptedPrivateKey: tag.padEnd(40, '-') }, identityArchive: env(tag), envelopes: [{ deviceId: devA, envelope: env(tag) }],
    });
    for (let round = 0; round < 5; round++) {
      const tags = [`a${round}`, `b${round}`] as const;
      const bodies = await Promise.all(tags.map(make));
      const statuses = await Promise.all(bodies.map(async (b) => (await send('POST', '/rotate', b)).status));
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect([403, 409]).toContain(statuses.find((s) => s !== 200)!);
      const tag = statuses[0] === 200 ? tags[0] : tags[1];
      const user = await prisma.user.findUnique({ where: { id: U }, select: { encryptedPrivateKey: true, identityArchive: true } });
      expect(user).toEqual({ encryptedPrivateKey: tag.padEnd(40, '-'), identityArchive: env(tag) });
      expect((await prisma.userDevice.findUnique({ where: { id: devA } }))?.deviceEnvelope).toBe(env(tag));
    }
  });

  test('rotation de clé de compte et rotation d\'identité simultanées : une seule passe', async () => {
    const ak = await withProof(current.privateKey, U, 'rotate', { identity: { ...identity, encryptedPrivateKey: 'z'.repeat(40) }, identityArchive: env('z'), envelopes: [{ deviceId: devA, envelope: env('z') }] });
    const id = await body({ devices: [devA] });
    const [a, b] = await Promise.all([send('POST', '/rotate', ak), send('POST', '/rotate-identity', id.payload)]);
    expect([a.status, b.status].filter((s) => s === 200)).toHaveLength(1);
    if (b.status === 200) current = id.next;
  });
});

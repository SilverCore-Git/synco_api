import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';

/**
 * E2EE v5 (P1) : l'API sait vérifier une identité ML-KEM-1024 + ML-DSA-87 (D15, D29).
 * - création d'un compte v5 : refusée tant que E2EE_V5 n'est pas activé, puis acceptée ;
 * - certificat d'appareil ML-KEM signé en ML-DSA-87 ; une clé EC sous une identité v5 est refusée ;
 * - preuve V4A1 en ML-DSA-87 (domaine synco-e5-action-proof) ;
 * - transition d'identité v5 → v5, et refus d'une redescente v5 → v4.
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('@/lib/prisma.js');
const { actionProofMessage, identityTransitionMessage } = await import('@/services/e2eeV4Service.js');
const { IDENTITY_DOMAINS } = await import('@/utils/identitySig.js');

const RUN = `e5id-${Date.now()}`;
const U = `${RUN}-u`;
const enc = new TextEncoder();
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

let seed = 1;
const dsaPair = () => ml_dsa87.keygen(new Uint8Array(32).fill(seed++));
const kemPub = () => JSON.stringify({ alg: 'ML-KEM-1024', kty: 'AKP', pub: b64u(ml_kem1024.keygen(new Uint8Array(64).fill(seed++)).publicKey) });
const dsaPub = (p: { publicKey: Uint8Array }) => JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: b64u(p.publicKey) });
const dsaSign = (sk: Uint8Array, msg: Uint8Array, domain: string) => b64(ml_dsa87.sign(msg, sk, { context: enc.encode(domain) }));

const certify = (sk: Uint8Array, deviceId: string, publicKey: string) =>
  dsaSign(sk, enc.encode(`synco-e4-device-cert|${U}|${deviceId}|web|${publicKey}`), IDENTITY_DOMAINS.deviceCert);

const sealed = { encryptedPrivateKey: 'p'.repeat(40), keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) };
const envelope = (t: string) => `pq1:${t}-${'c'.repeat(40)}`;

async function withPqProof<T extends Record<string, unknown>>(sk: Uint8Array, action: Parameters<typeof actionProofMessage>[1], body: T, domain: string = IDENTITY_DOMAINS.actionProof) {
  const user = await prisma.user.findUnique({ where: { id: U }, select: { encryptedPrivateKey: true } });
  const message = enc.encode(await actionProofMessage(U, action, user?.encryptedPrivateKey ?? '', body));
  return { ...body, proof: dsaSign(sk, message, domain) };
}

let server: Server;
let baseUrl = '';
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}/api/e2ee/v4${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': U }, body: body === undefined ? undefined : JSON.stringify(body) });

let identity = dsaPair();
const deviceId = crypto.randomUUID();
const deviceKey = kemPub();
const firstIdentity = { ...sealed, publicKey: kemPub(), publicSignKey: dsaPub(identity) };
const initBody = () => ({
  device: { id: deviceId, name: 'PC', platform: 'web', publicKey: deviceKey, certificate: certify(identity.secretKey, deviceId, deviceKey), envelope: envelope('dev') },
  identity: firstIdentity,
});

beforeAll(async () => {
  const { default: router } = await import('@/routes/e2eeV4.js');
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/e2ee/v4', router);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  await prisma.user.create({ data: { id: U, email: `${U}@test.local`, name: U } });
});

afterEach(() => { delete process.env.E2EE_V5; });

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.identityTransition.deleteMany({ where: { userId: U } });
  await prisma.userDevice.deleteMany({ where: { userId: U } });
  await prisma.accountRecovery.deleteMany({ where: { userId: U } });
  await prisma.notification.deleteMany({ where: { userId: U } });
  await prisma.user.deleteMany({ where: { id: U } });
  await prisma.$disconnect();
});

describe('création d\'un compte v5', () => {
  test('E2EE_V5 désactivé : 409 v5_disabled, rien n\'est créé', async () => {
    const res = await send('POST', '/init', initBody());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe('v5_disabled');
    expect(await prisma.userDevice.count({ where: { userId: U } })).toBe(0);
  });

  test('identité mélangée (RSA + ML-DSA-87) : 400', async () => {
    process.env.E2EE_V5 = 'on';
    const body = initBody();
    const res = await send('POST', '/init', { ...body, identity: { ...body.identity, publicKey: '{"e":"AQAB","kty":"RSA","n":"abc"}' } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { reason: string }).reason).toBe('identity_mixed');
  });

  test('appareil EC sous une identité v5 : certificat refusé', async () => {
    process.env.E2EE_V5 = 'on';
    const body = initBody();
    const ec = '{"kty":"EC","crv":"P-256","x":"' + 'x'.repeat(43) + '","y":"' + 'y'.repeat(43) + '"}';
    const device = { ...body.device, publicKey: ec, certificate: dsaSign(identity.secretKey, enc.encode(`synco-e4-device-cert|${U}|${deviceId}|web|${ec}`), IDENTITY_DOMAINS.deviceCert) };
    expect((await send('POST', '/init', { ...body, device })).status).toBe(400);
  });

  test('certificat signé avec le domaine d\'une autre famille : refusé', async () => {
    process.env.E2EE_V5 = 'on';
    const body = initBody();
    const device = { ...body.device, certificate: dsaSign(identity.secretKey, enc.encode(`synco-e4-device-cert|${U}|${deviceId}|web|${deviceKey}`), IDENTITY_DOMAINS.actionProof) };
    expect((await send('POST', '/init', { ...body, device })).status).toBe(400);
  });

  test('E2EE_V5 activé : compte v5 créé avec son appareil ML-KEM', async () => {
    process.env.E2EE_V5 = 'on';
    expect((await send('POST', '/init', initBody())).status).toBe(201);
    const user = await prisma.user.findUnique({ where: { id: U }, select: { pinSalt: true, publicKey: true, publicSignKey: true } });
    expect(user).toEqual({ pinSalt: 'v4:', publicKey: firstIdentity.publicKey, publicSignKey: firstIdentity.publicSignKey });
  });
});

describe('preuve V4A1 en ML-DSA-87', () => {
  const rotateBody = () => ({ identity: sealed, envelopes: [{ deviceId, envelope: envelope('rot') }] });

  test('domaine d\'une autre famille, ou autre clé : 403', async () => {
    expect((await send('POST', '/rotate', await withPqProof(identity.secretKey, 'rotate', rotateBody(), IDENTITY_DOMAINS.deviceCert))).status).toBe(403);
    expect((await send('POST', '/rotate', await withPqProof(dsaPair().secretKey, 'rotate', rotateBody()))).status).toBe(403);
  });

  test('preuve valide : 200', async () => {
    expect((await send('POST', '/rotate', await withPqProof(identity.secretKey, 'rotate', rotateBody()))).status).toBe(200);
  });
});

describe('transition d\'identité', () => {
  const transitionBody = async (oldSk: Uint8Array, next: { publicKey: string; publicSignKey: string }, certKey: (msg: Uint8Array) => string) => {
    const seq = await prisma.identityTransition.count({ where: { userId: U } });
    const message = identityTransitionMessage(U, seq, await currentSignKey(), next.publicKey, next.publicSignKey);
    const raw = {
      transition: { seq, publicKey: next.publicKey, publicSignKey: next.publicSignKey, signature: dsaSign(oldSk, message, IDENTITY_DOMAINS.identityTransition) },
      identity: sealed,
      devices: [{ deviceId, envelope: envelope('rid'), certificate: certKey(enc.encode(`synco-e4-device-cert|${U}|${deviceId}|web|${deviceKey}`)) }],
      identityArchive: 'archive-' + 'a'.repeat(40),
    };
    return withPqProof(oldSk, 'rotate-identity', raw);
  };
  const currentSignKey = async () => (await prisma.user.findUnique({ where: { id: U }, select: { publicSignKey: true } }))!.publicSignKey!;

  test('v5 → v4 (RSA + ECDSA) : refusée', async () => {
    const ec = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const ecPub = await crypto.subtle.exportKey('jwk', ec.publicKey);
    const next = { publicKey: '{"e":"AQAB","kty":"RSA","n":"' + 'n'.repeat(40) + '"}', publicSignKey: JSON.stringify({ crv: 'P-256', kty: 'EC', x: ecPub.x, y: ecPub.y }) };
    const body = await transitionBody(identity.secretKey, next, () => 'A'.repeat(88));
    expect((await send('POST', '/rotate-identity', body)).status).toBe(400);
    expect(await prisma.identityTransition.count({ where: { userId: U } })).toBe(0);
  });

  test('v5 → v5 sans E2EE_V5 : 409', async () => {
    const nextPair = dsaPair();
    const next = { publicKey: kemPub(), publicSignKey: dsaPub(nextPair) };
    const body = await transitionBody(identity.secretKey, next, (m) => dsaSign(nextPair.secretKey, m, IDENTITY_DOMAINS.deviceCert));
    expect((await send('POST', '/rotate-identity', body)).status).toBe(409);
  });

  test('v5 → v5 : transition ML-DSA-87 acceptée, chaîne enregistrée', async () => {
    process.env.E2EE_V5 = 'on';
    const nextPair = dsaPair();
    const next = { publicKey: kemPub(), publicSignKey: dsaPub(nextPair) };
    const oldSign = await currentSignKey();
    const body = await transitionBody(identity.secretKey, next, (m) => dsaSign(nextPair.secretKey, m, IDENTITY_DOMAINS.deviceCert));
    expect((await send('POST', '/rotate-identity', body)).status).toBe(200);
    const chain = await prisma.identityTransition.findMany({ where: { userId: U }, select: { seq: true, oldPublicSignKey: true, newPublicSignKey: true } });
    expect(chain).toEqual([{ seq: 0, oldPublicSignKey: oldSign, newPublicSignKey: next.publicSignKey }]);
    identity = nextPair;
  });
});

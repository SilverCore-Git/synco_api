import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';

/**
 * E2EE v5 (P2) : ouverture des comptes v5 par l'interrupteur E2EE_V5 (D36), réinitialisation d'un
 * compte v3 vers une identité v5 (D6), liaison d'appareil ML-KEM (D34).
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {},
  notifyOrgBanned: () => {},
  notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('@/lib/prisma.js');
const { actionProofMessage } = await import('@/services/e2eeV4Service.js');
const { IDENTITY_DOMAINS } = await import('@/utils/identitySig.js');

const RUN = `e5acc-${Date.now()}`;
const NEW = `${RUN}-new`;   // compte neuf
const V3 = `${RUN}-v3`;     // compte v3 qui a oublié son PIN
const V5 = `${RUN}-v5`;     // compte v5 qui lie un appareil
const USERS = [NEW, V3, V5];
const enc = new TextEncoder();
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');

let seed = 1;
const dsaPair = () => ml_dsa87.keygen(new Uint8Array(32).fill(seed++));
const kemPub = () => JSON.stringify({ alg: 'ML-KEM-1024', kty: 'AKP', pub: b64u(ml_kem1024.keygen(new Uint8Array(64).fill(seed++)).publicKey) });
const dsaPub = (p: { publicKey: Uint8Array }) => JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: b64u(p.publicKey) });
const dsaSign = (sk: Uint8Array, msg: Uint8Array, domain: string) => b64(ml_dsa87.sign(msg, sk, { context: enc.encode(domain) }));
const RSA = '{"e":"AQAB","kty":"RSA","n":"' + 'n'.repeat(100) + '"}';
const EC = '{"crv":"P-256","kty":"EC","x":"' + 'x'.repeat(43) + '","y":"' + 'y'.repeat(43) + '"}';

const sealed = { encryptedPrivateKey: 'p'.repeat(40), keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) };
const envelope = (t: string) => `pq1:${t}-${'c'.repeat(40)}`;

function v5Body(userId: string, identity = dsaPair()) {
  const deviceId = crypto.randomUUID();
  const deviceKey = kemPub();
  const certificate = dsaSign(identity.secretKey, enc.encode(`synco-e4-device-cert|${userId}|${deviceId}|web|${deviceKey}`), IDENTITY_DOMAINS.deviceCert);
  return {
    identity,
    body: {
      device: { id: deviceId, name: 'PC', platform: 'web', publicKey: deviceKey, certificate, envelope: envelope('dev') },
      identity: { ...sealed, publicKey: kemPub(), publicSignKey: dsaPub(identity) },
    },
  };
}

let server: Server;
let baseUrl = '';
const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}/api${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
const reason = async (res: globalThis.Response) => ((await res.json()) as { reason?: string }).reason;

async function verifyEmail(userId: string) {
  await prisma.pinResetRequest.upsert({
    where: { userId },
    create: { userId, codeHash: 'h', expiresAt: new Date(Date.now() + 60_000), verifiedAt: new Date() },
    update: { verifiedAt: new Date() },
  });
}

beforeAll(async () => {
  const [{ default: v4 }, { default: v5 }, { default: users }] = await Promise.all([
    import('@/routes/e2eeV4.js'), import('@/routes/e2eeV5.js'), import('@/routes/users.js'),
  ]);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/e2ee/v4', v4);
  app.use('/api/e2ee/v5', v5);
  app.use('/api/users', users);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  await prisma.user.createMany({ data: USERS.map((id) => ({ id, email: `${id}@test.local`, name: id })) });
  // Compte v3 : identité RSA + ECDSA sous le PIN, vérificateur côté serveur.
  await prisma.user.update({ where: { id: V3 }, data: { pinSalt: 'v3:abc', publicKey: RSA, publicSignKey: EC, encryptedPrivateKey: 'old', keyIv: 'oldiv' } });
  await prisma.userPinSecret.create({ data: { userId: V3, verifier: 'v', wrapSecret: 'w' } });
});

afterEach(() => { delete process.env.E2EE_V5; });

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.deviceLinkRequest.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userDevice.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.messageKeyCertificate.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.accountRecovery.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.pinResetRequest.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userPinSecret.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.notification.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('GET /api/e2ee/v5/status', () => {
  test('suit l\'interrupteur E2EE_V5', async () => {
    expect(await (await send(NEW, 'GET', '/e2ee/v5/status')).json()).toEqual({ enabled: false });
    process.env.E2EE_V5 = 'on';
    expect(await (await send(NEW, 'GET', '/e2ee/v5/status')).json()).toEqual({ enabled: true });
  });
});

describe('plus d\'identité RSA neuve une fois la v5 ouverte (D36)', () => {
  test('/users/me/initE2EE et /resetE2EE : 409 v5_required', async () => {
    process.env.E2EE_V5 = 'on';
    const legacy = { iv: 'i'.repeat(16), pinSalt: 'v3:x', publicKey: RSA, encryptedPrivateKey: 'p'.repeat(40) };
    for (const path of ['/users/me/initE2EE', '/users/me/resetE2EE']) {
      const res = await send(NEW, 'POST', path, legacy);
      expect(res.status).toBe(409);
      expect(await reason(res)).toBe('v5_required');
    }
    expect((await prisma.user.findUnique({ where: { id: NEW }, select: { publicKey: true } }))?.publicKey).toBeNull();
  });

  test('init v4 d\'un compte neuf avec une paire RSA + ECDSA : 409 v5_required', async () => {
    process.env.E2EE_V5 = 'on';
    const { body } = v5Body(NEW);
    const res = await send(NEW, 'POST', '/e2ee/v4/init', { ...body, identity: { ...body.identity, publicKey: RSA, publicSignKey: EC } });
    expect(res.status).toBe(409);
    expect(await reason(res)).toBe('v5_required');
  });

  test('interrupteur coupé : la paire RSA + ECDSA n\'est pas refusée pour sa génération', async () => {
    const { body } = v5Body(NEW);
    // Certificat ML-DSA sous une identité EC : refusé pour le certificat (400), pas pour la génération.
    const res = await send(NEW, 'POST', '/e2ee/v4/init', { ...body, identity: { ...body.identity, publicKey: RSA, publicSignKey: EC } });
    expect(res.status).toBe(400);
  });

  test('compte neuf en v5 : créé', async () => {
    process.env.E2EE_V5 = 'on';
    expect((await send(NEW, 'POST', '/e2ee/v4/init', v5Body(NEW).body)).status).toBe(201);
  });
});

describe('réinitialisation du PIN d\'un compte v3 → identité v5 (D6)', () => {
  test('identité RSA : refusée (le compte n\'est pas v4)', async () => {
    process.env.E2EE_V5 = 'on';
    await verifyEmail(V3);
    const { body } = v5Body(V3);
    expect((await send(V3, 'POST', '/e2ee/v4/reset', { ...body, identity: { ...body.identity, publicKey: RSA, publicSignKey: EC } })).status).toBe(409);
  });

  test('v5 fermée : 409 v5_disabled', async () => {
    await verifyEmail(V3);
    const res = await send(V3, 'POST', '/e2ee/v4/reset', v5Body(V3).body);
    expect(res.status).toBe(409);
    expect(await reason(res)).toBe('v5_disabled');
  });

  test('sans validation par e-mail : 403', async () => {
    process.env.E2EE_V5 = 'on';
    await prisma.pinResetRequest.deleteMany({ where: { userId: V3 } });
    expect((await send(V3, 'POST', '/e2ee/v4/reset', v5Body(V3).body)).status).toBe(403);
  });

  test('identité v5 et e-mail validé : le compte passe en v4 (sel), identité v5, plus de vérificateur', async () => {
    process.env.E2EE_V5 = 'on';
    await verifyEmail(V3);
    const { body } = v5Body(V3);
    expect(await prisma.userPinSecret.count({ where: { userId: V3 } })).toBe(1);
    expect((await send(V3, 'POST', '/e2ee/v4/reset', body)).status).toBe(200);
    const user = await prisma.user.findUnique({ where: { id: V3 }, select: { pinSalt: true, publicKey: true, publicSignKey: true } });
    expect(user).toEqual({ pinSalt: 'v4:', publicKey: body.identity.publicKey, publicSignKey: body.identity.publicSignKey });
    expect(await prisma.userPinSecret.count({ where: { userId: V3 } })).toBe(0);
    expect(await prisma.userDevice.count({ where: { userId: V3 } })).toBe(1);
  });
});

describe('liaison d\'appareil ML-KEM (D34)', () => {
  let identity: ReturnType<typeof dsaPair>;
  const linkId = crypto.randomUUID();

  beforeAll(async () => {
    process.env.E2EE_V5 = 'on';
    const created = v5Body(V5);
    identity = created.identity;
    const res = await send(V5, 'POST', '/e2ee/v4/init', created.body);
    if (res.status !== 201) throw new Error(`init v5 : ${res.status}`);
    delete process.env.E2EE_V5;
  });

  const answer = async (body: Record<string, unknown>) => {
    const user = await prisma.user.findUnique({ where: { id: V5 }, select: { encryptedPrivateKey: true } });
    const message = enc.encode(await actionProofMessage(V5, 'link-answer', user?.encryptedPrivateKey ?? '', { ...body, requestId: linkId }));
    return send(V5, 'POST', `/e2ee/v4/link/${linkId}/answer`, { ...body, proof: dsaSign(identity.secretKey, message, IDENTITY_DOMAINS.actionProof) });
  };

  test('demande avec une clé ECDH sous une identité v5 : refusée', async () => {
    const res = await send(V5, 'POST', '/e2ee/v4/link', { id: crypto.randomUUID(), publicKey: EC, name: 'Tél', platform: 'android' });
    expect(res.status).toBe(400);
  });

  test('demande avec une clé ML-KEM : acceptée', async () => {
    const res = await send(V5, 'POST', '/e2ee/v4/link', { id: linkId, publicKey: kemPub(), name: 'Tél', platform: 'android' });
    expect(res.status).toBe(201);
  });

  test('réponse avec une clé ECDH éphémère, ou sans pq1 : 400', async () => {
    expect((await answer({ responderPublicKey: EC, envelope: envelope('x') })).status).toBe(400);
    expect((await answer({ envelope: 'A'.repeat(60) })).status).toBe(400);
  });

  test('réponse pq1 seule : enregistrée, servie sans clé de réponse', async () => {
    expect((await answer({ envelope: envelope('link') })).status).toBe(200);
    const state = await (await send(V5, 'GET', `/e2ee/v4/link/${linkId}`)).json() as Record<string, unknown>;
    expect(state).toMatchObject({ answered: true, responderPublicKey: null, envelope: envelope('link') });
  });
});

import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { p256_oprf } from '@noble/curves/nist.js';

/**
 * E2EE v4, P7 — récupération par PIN, côté synco_api (acteur OPRF n° 1). Le serveur ne voit jamais
 * le PIN ; chaque évaluation compte comme un essai ; une activation non validée ne touche pas la clé
 * active ; une rotation d'AK sans nouvelle enveloppe PIN désactive la récupération.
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
const { PIN_RECOVERY_MAX_ATTEMPTS } = await import('@/services/pinRecoveryService.js');
const { withProof } = await import('./v4Proof.testutil.js');
const signPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

const RUN = `e4pin-${Date.now()}`;
const V4 = `${RUN}-v4`;
const V3 = `${RUN}-v3`;
const USERS = [V4, V3];
const oprf = p256_oprf.oprf;
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));
const input = (pin: string) => new TextEncoder().encode(`synco-e4-pinrec|${V4}|${pin}`);
const sha = async (b: Uint8Array<ArrayBuffer>) => b64(new Uint8Array(await crypto.subtle.digest('SHA-256', b)));
const env = (tag: string) => `env-${tag}-${'c'.repeat(40)}`;

let server: Server;
let baseUrl = '';
const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}/api/e2ee/v4${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function evalPin(pin: string, path = '/pin-recovery/evaluate', user = V4) {
  const { blind, blinded } = oprf.blind(input(pin));
  const res = await send(user, 'POST', path, { blinded: b64(blinded) });
  const body = await res.json() as { evaluated?: string; setupId?: string; envelope?: string; attemptsLeft?: number };
  return { res, body, out: body.evaluated ? oprf.finalize(input(pin), blind, unb64(body.evaluated)) : null };
}

async function enable(pin: string, token = crypto.getRandomValues(new Uint8Array(32)), envelope = env('a')) {
  const { body, out } = await evalPin(pin, '/pin-recovery/begin');
  const commit = await send(V4, 'POST', '/pin-recovery/commit', await withProof(signPair.privateKey, V4, 'pin-commit', { setupId: body.setupId!, verifyHash: await sha(token), envelope }));
  expect(commit.status).toBe(200);
  return { out: out!, token };
}

beforeAll(async () => {
  const { default: router } = await import('@/routes/e2eeV4.js');
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const sub = req.header('x-test-user');
    if (sub) (req as any).user = { sub };
    next();
  });
  app.use('/api/e2ee/v4', router);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  for (const id of USERS) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id } });
  await prisma.user.update({ where: { id: V4 }, data: { pinSalt: 'v4:', publicSignKey: JSON.stringify(await crypto.subtle.exportKey('jwk', signPair.publicKey)), encryptedPrivateKey: 'priv-' + 'd'.repeat(40) } });
  await prisma.user.update({ where: { id: V3 }, data: { pinSalt: 'v3:salt' } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.pinRecovery.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userDevice.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.notification.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('récupération par PIN (acteur synco_api)', () => {
  test('compte non v4 refusé ; non activée : 404', async () => {
    expect((await send(V3, 'GET', '/pin-recovery')).status).toBe(409);
    expect((await evalPin('4821')).res.status).toBe(404);
  });

  test('activation puis évaluation : même sortie pour le bon PIN, enveloppe servie, rien du PIN stocké', async () => {
    const { out } = await enable('4821');
    const ok = await evalPin('4821');
    expect(ok.out).toEqual(out);
    expect(ok.body.envelope).toBe(env('a'));
    expect((await evalPin('0000')).out).not.toEqual(out);
    const row = await prisma.pinRecovery.findUnique({ where: { userId: V4 } });
    expect(JSON.stringify(row)).not.toContain('4821');
    expect(await (await send(V4, 'GET', '/pin-recovery')).json()).toEqual({ enabled: true, attemptsLeft: PIN_RECOVERY_MAX_ATTEMPTS - 2, locked: false, separateProof: false });
  });

  test('essais plafonnés (423) ; preuve de réussite fausse 422, juste : compteur à zéro', async () => {
    const { token } = await enable('4821');
    expect((await send(V4, 'POST', '/pin-recovery/verify', { token: b64(crypto.getRandomValues(new Uint8Array(32))) })).status).toBe(422);
    for (let i = 0; i < PIN_RECOVERY_MAX_ATTEMPTS; i++) expect((await evalPin('0000')).res.status).toBe(200);
    expect((await evalPin('4821')).res.status).toBe(423);
    expect((await send(V4, 'POST', '/pin-recovery/verify', { token: b64(token) })).status).toBe(200);
    expect((await evalPin('4821')).res.status).toBe(200);
  });

  test("changement d'empreinte : l'ancien jeton le permet une seule fois, puis ne vaut plus rien ; clé et enveloppe inchangées", async () => {
    const { out, token: old } = await enable('4821');
    const next = crypto.getRandomValues(new Uint8Array(32));
    const verify = (body: Record<string, string>) => send(V4, 'POST', '/pin-recovery/verify', body).then((r) => r.status);
    const state = async () => (await send(V4, 'GET', '/pin-recovery')).json();
    expect(await state()).toMatchObject({ separateProof: false });
    expect(await verify({ token: b64(next), nextVerifyHash: await sha(next) })).toBe(422);
    await evalPin('0000');
    expect(await verify({ token: b64(old), nextVerifyHash: await sha(next) })).toBe(200);
    expect(await state()).toMatchObject({ separateProof: true, attemptsLeft: PIN_RECOVERY_MAX_ATTEMPTS });
    expect(await verify({ token: b64(old) })).toBe(422);
    expect(await verify({ token: b64(next), nextVerifyHash: await sha(old) })).toBe(409);
    const again = await evalPin('4821');
    expect(again.out).toEqual(out);
    expect(again.body.envelope).toBe(env('a'));
    expect(await verify({ token: b64(next) })).toBe(200);
  });

  test("activation : une app à jour l'annonce (corps signé), une ancienne app repasse à l'ancien format", async () => {
    const { body } = await evalPin('4821', '/pin-recovery/begin');
    const commit = { setupId: body.setupId!, verifyHash: await sha(new Uint8Array(32)), envelope: env('v2'), verifyVersion: 2 };
    expect((await send(V4, 'POST', '/pin-recovery/commit', { ...(await withProof(signPair.privateKey, V4, 'pin-commit', commit)), verifyVersion: undefined })).status).toBe(403);
    expect((await send(V4, 'POST', '/pin-recovery/commit', await withProof(signPair.privateKey, V4, 'pin-commit', commit))).status).toBe(200);
    expect(await (await send(V4, 'GET', '/pin-recovery')).json()).toMatchObject({ separateProof: true });
    await enable('4821');
    expect(await (await send(V4, 'GET', '/pin-recovery')).json()).toMatchObject({ separateProof: false });
  });

  test('activation non validée : la clé active ne change pas ; validation expirée ou inconnue : 409', async () => {
    const { out } = await enable('4821');
    const probe = await evalPin('4821', '/pin-recovery/begin');
    expect(probe.out).not.toEqual(out);
    expect((await evalPin('4821')).out).toEqual(out);
    await prisma.pinRecovery.update({ where: { userId: V4 }, data: { pendingAt: new Date(Date.now() - 11 * 60_000) } });
    const late = await send(V4, 'POST', '/pin-recovery/commit', await withProof(signPair.privateKey, V4, 'pin-commit', { setupId: probe.body.setupId!, verifyHash: await sha(new Uint8Array(32)), envelope: env('x') }));
    expect(late.status).toBe(409);
    expect((await evalPin('4821')).out).toEqual(out);
  });

  test('rotation : nouvelle enveloppe PIN conservée ; sans elle, la récupération par PIN est désactivée', async () => {
    await enable('4821');
    const id = crypto.randomUUID();
    await prisma.userDevice.create({ data: { id, userId: V4, name: 'a', platform: 'web', devicePublicKey: '{}', certificate: 'c', deviceEnvelope: 'e' } });
    const identity = { encryptedPrivateKey: 'p'.repeat(40), keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) };
    const kept = await send(V4, 'POST', '/rotate', await withProof(signPair.privateKey, V4, 'rotate', { identity, envelopes: [{ deviceId: id, envelope: env('d1') }], pinRecoveryEnvelope: env('pin2') }));
    expect(await kept.json()).toEqual({ message: 'Clé de compte renouvelée', pinRecoveryDisabled: false });
    expect((await prisma.pinRecovery.findUnique({ where: { userId: V4 } }))?.envelope).toBe(env('pin2'));

    const dropped = await send(V4, 'POST', '/rotate', await withProof(signPair.privateKey, V4, 'rotate', { identity, envelopes: [{ deviceId: id, envelope: env('d2') }] }));
    expect(((await dropped.json()) as { pinRecoveryDisabled: boolean }).pinRecoveryDisabled).toBe(true);
    expect(await prisma.pinRecovery.findUnique({ where: { userId: V4 } })).toBeNull();
  });

  test('désactivation', async () => {
    await enable('4821');
    expect((await send(V4, 'DELETE', '/pin-recovery')).status).toBe(403); // sans preuve
    expect((await send(V4, 'DELETE', '/pin-recovery', await withProof(signPair.privateKey, V4, 'pin-delete', {}))).status).toBe(200);
    expect(await (await send(V4, 'GET', '/pin-recovery')).json()).toEqual({ enabled: false, attemptsLeft: 0, locked: false, separateProof: false });
  });
});

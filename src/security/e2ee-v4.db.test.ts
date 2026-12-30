import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';

/**
 * E2EE v4 (multi-appareil) — routes /api/e2ee/v4. Le serveur ne manipule que des clés publiques et
 * des enveloppes opaques : ces tests vérifient l'isolation entre comptes, la preuve du PIN à la
 * migration, la couverture exacte des appareils à la rotation et l'usage unique des liaisons.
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
const { withProof } = await import('./v4Proof.testutil.js');

const RUN = `e4-${Date.now()}`;
const ALICE = `${RUN}-alice`;
const BOB = `${RUN}-bob`;
const V3 = `${RUN}-v3`;
const V3B = `${RUN}-v3b`;
const LEGACY = `${RUN}-legacy`;
const NEW = `${RUN}-new`;
const V2 = `${RUN}-v2`;
const USERS = [ALICE, BOB, V3, V3B, LEGACY, NEW, V2];

let server: Server;
let baseUrl = '';

const uuid = () => crypto.randomUUID();

// Clé de signature d'identité du compte de test : les appareils doivent être certifiés par elle.
const signPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const SIGN_PUB = JSON.stringify(await crypto.subtle.exportKey('jwk', signPair.publicKey));
const jwk = (tag: string) => JSON.stringify({ kty: 'EC', crv: 'P-256', x: `x-${tag}-${'a'.repeat(30)}`, y: `y-${tag}-${'b'.repeat(30)}` });
const envelope = (tag: string) => `env-${tag}-${'c'.repeat(40)}`;
/** Même message signé que synco_app (e2eeV4.ts, signDeviceCertificate). */
const certify = async (userId: string, id: string, platform: string, publicKey: string) => {
  const d = JSON.parse(publicKey);
  const canonical = JSON.stringify({ kty: 'EC', crv: 'P-256', x: d.x, y: d.y });
  const msg = new TextEncoder().encode(`synco-e4-device-cert|${userId}|${id}|${platform}|${canonical}`);
  return Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signPair.privateKey, msg)).toString('base64');
};
const device = async (tag: string, userId: string, id = uuid()) => {
  const publicKey = jwk(tag);
  return { id, name: `Appareil ${tag}`, platform: 'web', publicKey, certificate: await certify(userId, id, 'web', publicKey), envelope: envelope(tag) };
};
const identity = (publicKey = '{"kty":"RSA","n":"abc"}', publicSignKey = SIGN_PUB) => ({
  publicKey, publicSignKey,
  encryptedPrivateKey: 'enc-priv-' + 'd'.repeat(40), keyIv: 'iv-' + 'e'.repeat(20),
  encryptedSignPrivateKey: 'enc-sign-' + 'f'.repeat(40), signKeyIv: 'iv-' + 'g'.repeat(20),
});
const rewrap = () => ({
  encryptedPrivateKey: 'new-priv-' + 'd'.repeat(40), keyIv: 'iv2-' + 'e'.repeat(20),
  encryptedSignPrivateKey: 'new-sign-' + 'f'.repeat(40), signKeyIv: 'iv2-' + 'g'.repeat(20),
});

/** La preuve d'une réponse de liaison couvre aussi l'identifiant de la demande. */
const answerProof = async (id: string, body: Record<string, unknown>) => {
  const { proof } = await withProof(signPair.privateKey, ALICE, 'link-answer', { ...body, requestId: id });
  return { ...body, proof };
};

const send = (user: string, method: string, path: string, body?: unknown) =>
  fetch(`${baseUrl}/api/e2ee/v4${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': user },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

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
  // Alice : compte déjà v4 avec un appareil et une récupération.
  await prisma.user.update({ where: { id: ALICE }, data: { pinSalt: 'v4:', publicKey: '{"kty":"RSA"}', publicSignKey: SIGN_PUB, encryptedPrivateKey: 'alice-priv-' + 'd'.repeat(40) } });
  // V3 : compte au PIN v3 avec vérificateur.
  await prisma.user.update({ where: { id: V3 }, data: { pinSalt: 'v3:salt', publicKey: '{"kty":"RSA","n":"abc"}', publicSignKey: SIGN_PUB } });
  await prisma.userPinSecret.create({ data: { userId: V3, verifier: 'v'.repeat(44), wrapSecret: 'w'.repeat(44) } });
  await prisma.user.update({ where: { id: V3B }, data: { pinSalt: 'v3:salt', publicKey: '{"kty":"RSA","n":"abc"}', publicSignKey: SIGN_PUB } });
  await prisma.userPinSecret.create({ data: { userId: V3B, verifier: 'v'.repeat(44), wrapSecret: 'w'.repeat(44) } });
  // Legacy : clé existante, PIN sans préfixe.
  await prisma.user.update({ where: { id: LEGACY }, data: { pinSalt: 'oldsalt', publicKey: '{"kty":"RSA","n":"abc"}' } });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.deviceLinkRequest.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.accountRecovery.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userDevice.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.notification.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.userPinSecret.deleteMany({ where: { userId: { in: USERS } } });
  await prisma.user.deleteMany({ where: { id: { in: USERS } } });
  await prisma.$disconnect();
});

describe('POST /init', () => {
  test('compte neuf : état v4 créé, un second appel est refusé', async () => {
    const d = await device('new', NEW);
    const res = await send(NEW, 'POST', '/init', { device: d, identity: identity(), recoveryEnvelope: envelope('rec') });
    expect(res.status).toBe(201);
    const user = await prisma.user.findUnique({ where: { id: NEW }, select: { pinSalt: true } });
    expect(user?.pinSalt).toBe('v4:');
    expect(await prisma.userDevice.count({ where: { userId: NEW } })).toBe(1);
    expect(await prisma.accountRecovery.count({ where: { userId: NEW } })).toBe(1);
    expect((await send(NEW, 'POST', '/init', { device: await device('x', NEW), identity: identity() })).status).toBe(409);
  });

  test('migration v3 : preuve du PIN obligatoire, mauvaise preuve refusée, clé publique immuable', async () => {
    const body = { device: await device('v3', V3), identity: identity() };
    expect((await send(V3, 'POST', '/init', body)).status).toBe(400);
    const wrong = await send(V3, 'POST', '/init', { ...body, verifier: 'x'.repeat(44) });
    expect(wrong.status).toBe(422);
    const swapped = await send(V3, 'POST', '/init', { ...body, identity: identity('{"kty":"RSA","n":"EVIL"}'), verifier: 'v'.repeat(44) });
    expect(swapped.status).toBe(409);
    expect(await prisma.userDevice.count({ where: { userId: V3 } })).toBe(0);

    const ok = await send(V3, 'POST', '/init', { ...body, verifier: 'v'.repeat(44) });
    expect(ok.status).toBe(201);
    const user = await prisma.user.findUnique({ where: { id: V3 }, select: { pinSalt: true } });
    expect(user?.pinSalt).toBe('v4:');
    // plus aucun vérificateur de PIN côté serveur
    expect(await prisma.userPinSecret.count({ where: { userId: V3 } })).toBe(0);
  });

  test('migration v2 (PIN long, sans vérificateur serveur) : preuve de possession de l\'identité exigée', async () => {
    await prisma.user.update({ where: { id: V2 }, data: { pinSalt: 'v2:salt', publicKey: '{"kty":"RSA","n":"abc"}', publicSignKey: SIGN_PUB, encryptedPrivateKey: 'v2-priv-' + 'd'.repeat(40) } });
    const body = { device: await device('v2', V2), identity: identity() };
    expect((await send(V2, 'POST', '/init', { ...body, verifier: 'v'.repeat(44) })).status).toBe(403);
    const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    expect((await send(V2, 'POST', '/init', await withProof(other.privateKey, V2, 'init', body))).status).toBe(403);
    const swapped = { ...body, identity: identity('{"kty":"RSA","n":"EVIL"}') };
    expect((await send(V2, 'POST', '/init', await withProof(signPair.privateKey, V2, 'init', swapped))).status).toBe(409);
    expect((await send(V2, 'POST', '/init', await withProof(signPair.privateKey, V2, 'init', body))).status).toBe(201);
    expect((await prisma.user.findUnique({ where: { id: V2 }, select: { pinSalt: true } }))?.pinSalt).toBe('v4:');
  });

  test('compte legacy (PIN sans préfixe) : refusé, migrer d\'abord vers v3', async () => {
    const res = await send(LEGACY, 'POST', '/init', { device: await device('l', LEGACY), identity: identity(), verifier: 'v'.repeat(44) });
    expect(res.status).toBe(409);
  });

  test('appareil non certifié par l\'identité (certificat falsifié ou clé substituée) : refusé', async () => {
    const good = await device('cert', V3B);
    const forged = { ...good, certificate: Buffer.alloc(64, 1).toString('base64') };
    const swapped = { ...good, publicKey: jwk('evil') }; // le certificat couvre une autre clé
    for (const d of [forged, swapped]) {
      const res = await send(V3B, 'POST', '/init', { device: d, identity: identity(), verifier: 'v'.repeat(44) });
      expect(res.status).toBe(400);
    }
    expect(await prisma.userDevice.count({ where: { userId: V3B } })).toBe(0);
    // le PIN v3 reste en place tant que la migration n'a pas abouti
    expect(await prisma.userPinSecret.count({ where: { userId: V3B } })).toBe(1);
  });

  test('payload hors schéma refusé', async () => {
    expect((await send(BOB, 'POST', '/init', { device: { ...(await device('b', BOB)), extra: 1 }, identity: identity() })).status).toBe(400);
  });
});

const aliceDevice = await device('alice-1', ALICE);

describe('appareils', () => {

  test('un compte non v4 ne peut pas ajouter d\'appareil', async () => {
    expect((await send(BOB, 'POST', '/devices', { device: await device('bob', BOB) })).status).toBe(409);
  });

  test('ajout, liste (sans enveloppe) et enveloppe réservée au propriétaire', async () => {
    await prisma.userDevice.create({ data: { id: aliceDevice.id, userId: ALICE, name: aliceDevice.name, platform: 'web', devicePublicKey: aliceDevice.publicKey, certificate: aliceDevice.certificate, deviceEnvelope: aliceDevice.envelope } });
    const second = await device('alice-2', ALICE);
    expect((await send(ALICE, 'POST', '/devices', { device: second })).status).toBe(201);
    expect((await send(ALICE, 'POST', '/devices', { device: second })).status).toBe(409);

    const list = await (await send(ALICE, 'GET', '/devices')).json() as any[];
    expect(list.map((d) => d.id).sort()).toEqual([aliceDevice.id, second.id].sort());
    expect(JSON.stringify(list)).not.toContain('env-');
    expect(list[0].publicKey).toContain('EC');

    const env = await send(ALICE, 'GET', `/devices/${aliceDevice.id}/envelope`);
    expect(env.status).toBe(200);
    expect((await env.json() as any).envelope).toBe(aliceDevice.envelope);
    // Bob ne voit ni ne lit rien d'Alice
    expect((await send(BOB, 'GET', `/devices/${aliceDevice.id}/envelope`)).status).toBe(404);
    expect(await (await send(BOB, 'GET', '/devices')).json()).toEqual([]);
    expect((await send(BOB, 'PATCH', `/devices/${aliceDevice.id}`, { name: 'pwned' })).status).toBe(404);
  });

  test('POST /devices : certificat invalide refusé (une session volée ne suffit pas)', async () => {
    const good = await device('stolen', ALICE);
    const noCert = await send(ALICE, 'POST', '/devices', { device: { ...good, certificate: Buffer.alloc(64, 7).toString('base64') } });
    expect(noCert.status).toBe(400);
    const otherUser = await send(ALICE, 'POST', '/devices', { device: await device('foreign', BOB) }); // certifié pour Bob
    expect(otherUser.status).toBe(400);
  });

  test('renommer', async () => {
    expect((await send(ALICE, 'PATCH', `/devices/${aliceDevice.id}`, { name: 'Téléphone' })).status).toBe(200);
    const stored = await prisma.userDevice.findUnique({ where: { id: aliceDevice.id }, select: { name: true } });
    expect(stored?.name).toBe('Téléphone');
  });
});

describe('liaison d\'un nouvel appareil', () => {
  test('demande → réponse unique → enregistrement, usage unique', async () => {
    const id = uuid();
    const created = await send(ALICE, 'POST', '/link', { id, publicKey: jwk('eph'), name: 'Nouveau PC', platform: 'desktop' });
    expect(created.status).toBe(201);

    // invisible pour un autre compte
    expect(await (await send(BOB, 'GET', '/link/pending')).json()).toEqual([]);
    expect((await send(BOB, 'GET', `/link/${id}`)).status).toBe(404);

    const pending = await (await send(ALICE, 'GET', '/link/pending')).json() as any[];
    expect(pending.map((p) => p.id)).toContain(id);
    expect(pending.find((p) => p.id === id).publicKey).toBe(jwk('eph'));

    // pas encore validée : l'enregistrement est refusé
    const newDevice = await device('pc', ALICE);
    expect((await send(ALICE, 'POST', '/devices', { device: newDevice, linkRequestId: id })).status).toBe(409);
    expect((await (await send(ALICE, 'GET', `/link/${id}`)).json() as any).answered).toBe(false);

    const answer = { responderPublicKey: jwk('resp'), envelope: envelope('link') };
    expect((await send(BOB, 'POST', `/link/${id}/answer`, answer)).status).toBe(403);
    expect((await send(ALICE, 'POST', `/link/${id}/answer`, answer)).status).toBe(403); // sans preuve
    expect((await send(ALICE, 'POST', `/link/${id}/answer`, await answerProof(id, answer))).status).toBe(200);
    // une seule réponse : un second dépôt n'écrase pas le premier
    expect((await send(ALICE, 'POST', `/link/${id}/answer`, await answerProof(id, { ...answer, envelope: envelope('other') }))).status).toBe(404);
    const got = await (await send(ALICE, 'GET', `/link/${id}`)).json() as any;
    expect(got).toMatchObject({ answered: true, envelope: envelope('link') });

    expect((await send(ALICE, 'POST', '/devices', { device: newDevice, linkRequestId: id })).status).toBe(201);
    expect((await send(ALICE, 'GET', `/link/${id}`)).status).toBe(404);
    expect((await send(ALICE, 'POST', '/devices', { device: await device('pc2', ALICE), linkRequestId: id })).status).toBe(409);
  });

  test('demande expirée refusée', async () => {
    const id = uuid();
    await prisma.deviceLinkRequest.create({ data: { id, userId: ALICE, devicePublicKey: jwk('old'), name: 'Vieux', platform: 'web', expiresAt: new Date(Date.now() - 1000) } });
    expect((await send(ALICE, 'GET', `/link/${id}`)).status).toBe(404);
    expect((await send(ALICE, 'POST', `/link/${id}/answer`, await answerProof(id, { responderPublicKey: jwk('r'), envelope: envelope('e') }))).status).toBe(404);
  });

  test('nombre de demandes ouvertes borné', async () => {
    await prisma.deviceLinkRequest.deleteMany({ where: { userId: ALICE } });
    let last = 201;
    for (let i = 0; i < 7; i++) last = (await send(ALICE, 'POST', '/link', { id: uuid(), publicKey: jwk(`e${i}`), name: `n${i}`, platform: 'web' })).status;
    expect(last).toBe(429);
    await prisma.deviceLinkRequest.deleteMany({ where: { userId: ALICE } });
  });
});

describe('POST /rotate', () => {
  test('les enveloppes doivent couvrir exactement les appareils restants', async () => {
    const active = await prisma.userDevice.findMany({ where: { userId: ALICE }, select: { id: true } });
    const ids = active.map((d) => d.id);
    const victim = ids[0]!;
    const rest = ids.slice(1);
    await prisma.accountRecovery.upsert({ where: { userId: ALICE }, create: { userId: ALICE, recoveryEnvelope: 'old-rec' }, update: { recoveryEnvelope: 'old-rec' } });

    // enveloppe manquante
    const missing = await send(ALICE, 'POST', '/rotate', await withProof(signPair.privateKey, ALICE, 'rotate', { removeDeviceId: victim, identity: rewrap(), recoveryEnvelope: envelope('r2'), envelopes: [{ deviceId: rest[0]!, envelope: envelope('x') }] }));
    expect(missing.status).toBe(rest.length === 1 ? 200 : 409);
    if (rest.length === 1) return;

    // appareil étranger glissé dans la liste
    const foreign = await send(ALICE, 'POST', '/rotate', await withProof(signPair.privateKey, ALICE, 'rotate', { removeDeviceId: victim, identity: rewrap(), recoveryEnvelope: envelope('r2'), envelopes: [...rest.map((deviceId) => ({ deviceId, envelope: envelope('x') })), { deviceId: uuid(), envelope: envelope('x') }] }));
    expect(foreign.status).toBe(409);
  });

  test('rotation complète : appareil retiré, enveloppes et identité remplacées, récupération exigée', async () => {
    const ids = (await prisma.userDevice.findMany({ where: { userId: ALICE }, select: { id: true } })).map((d) => d.id);
    const victim = ids[0]!;
    const rest = ids.slice(1);
    const envelopes = rest.map((deviceId) => ({ deviceId, envelope: envelope(`rot-${deviceId.slice(0, 4)}`) }));

    // la récupération existe : sa nouvelle enveloppe est obligatoire
    const noRec = await send(ALICE, 'POST', '/rotate', await withProof(signPair.privateKey, ALICE, 'rotate', { removeDeviceId: victim, identity: rewrap(), envelopes }));
    expect(noRec.status).toBe(400);
    // Bob ne peut pas retirer un appareil d'Alice
    expect((await send(BOB, 'POST', '/rotate', { removeDeviceId: victim, identity: rewrap(), envelopes })).status).toBe(403);

    // un appareil lié entre-temps invalide la demande (course) ; il faut recommencer avec la liste à jour
    const ok = await send(ALICE, 'POST', '/rotate', await withProof(signPair.privateKey, ALICE, 'rotate', { removeDeviceId: victim, identity: rewrap(), recoveryEnvelope: envelope('r3'), envelopes }));
    expect(ok.status).toBe(200);
    expect(await prisma.userDevice.findUnique({ where: { id: victim } })).toBeNull();
    for (const e of envelopes) {
      const stored = await prisma.userDevice.findUnique({ where: { id: e.deviceId }, select: { deviceEnvelope: true } });
      expect(stored?.deviceEnvelope).toBe(e.envelope);
    }
    const user = await prisma.user.findUnique({ where: { id: ALICE }, select: { encryptedPrivateKey: true } });
    expect(user?.encryptedPrivateKey).toStartWith('new-priv-');
    const rec = await prisma.accountRecovery.findUnique({ where: { userId: ALICE }, select: { recoveryEnvelope: true } });
    expect(rec?.recoveryEnvelope).toBe(envelope('r3'));
  });

  test('retirer un appareil inconnu → 404', async () => {
    const rest = (await prisma.userDevice.findMany({ where: { userId: ALICE }, select: { id: true } })).map((d) => ({ deviceId: d.id, envelope: envelope('x') }));
    const res = await send(ALICE, 'POST', '/rotate', await withProof(signPair.privateKey, ALICE, 'rotate', { removeDeviceId: uuid(), identity: rewrap(), recoveryEnvelope: envelope('r'), envelopes: rest }));
    expect(res.status).toBe(404);
  });
});

describe('clé de récupération', () => {
  test('lecture, remplacement, suppression ; isolée par compte', async () => {
    expect((await send(BOB, 'GET', '/recovery')).status).toBe(404);
    expect((await send(ALICE, 'PUT', '/recovery', { recoveryEnvelope: envelope('rec-new') })).status).toBe(403); // sans preuve
    expect((await send(ALICE, 'PUT', '/recovery', await withProof(signPair.privateKey, ALICE, 'recovery-put', { recoveryEnvelope: envelope('rec-new') }))).status).toBe(200);
    expect(await (await send(ALICE, 'GET', '/recovery')).json()).toEqual({ recoveryEnvelope: envelope('rec-new') });
    expect((await send(BOB, 'PUT', '/recovery', { recoveryEnvelope: envelope('b') })).status).toBe(409); // Bob n'est pas v4
    expect((await send(ALICE, 'DELETE', '/recovery')).status).toBe(403); // sans preuve
    expect((await send(ALICE, 'DELETE', '/recovery', await withProof(signPair.privateKey, ALICE, 'recovery-delete', {}))).status).toBe(200);
    expect((await send(ALICE, 'GET', '/recovery')).status).toBe(404);
  });
});

import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';

/**
 * E2EE v5 (P4) : migration d'un compte v4 (D45, D46) — clé d'appareil préparée, rotation d'identité v4 → v5,
 * v5 → v5 (D32), re-scellement des clés personnelles.
 */

mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
const emitted: Array<{ room: string; event: string; payload: unknown }> = [];
mock.module('@/websocket/ws.js', () => ({
  io: { to: (room: string) => ({ emit: (event: string, payload: unknown) => { emitted.push({ room, event, payload }); } }), emit: () => {} },
  disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));

const { prisma } = await import('@/lib/prisma.js');
const { actionProofMessage, identityTransitionMessage } = await import('@/services/e2eeV4Service.js');
const { IDENTITY_DOMAINS } = await import('@/utils/identitySig.js');

const RUN = `e5mig-${Date.now()}`;
const U = `${RUN}-u`, OTHER = `${RUN}-o`, ORG = `${RUN}-org`;
const enc = new TextEncoder();
const b64 = (b: Uint8Array | ArrayBuffer) => Buffer.from(b as Uint8Array).toString('base64');
let seed = 40;
const dsaPair = () => ml_dsa87.keygen(new Uint8Array(32).fill(seed++));
const kemPub = () => JSON.stringify({ alg: 'ML-KEM-1024', kty: 'AKP', pub: Buffer.from(ml_kem1024.keygen(new Uint8Array(64).fill(seed++)).publicKey).toString('base64url') });
const dsaPub = (p: { publicKey: Uint8Array }) => JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: Buffer.from(p.publicKey).toString('base64url') });
type Pair = ReturnType<typeof dsaPair>;
const pqSign = (p: Pair, text: string, domain: string) => b64(ml_dsa87.sign(enc.encode(text), p.secretKey, { context: enc.encode(domain) }));

const EC = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const ecPair = async () => {
  const k = await crypto.subtle.generateKey(EC, true, ['sign', 'verify']);
  const j = await crypto.subtle.exportKey('jwk', k.publicKey);
  return { key: k.privateKey, pub: JSON.stringify({ crv: 'P-256', kty: 'EC', x: j.x, y: j.y }) };
};
const ecSign = async (key: CryptoKey, text: string) => b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(text)));
const ecDevice = async () => {
  const j = await crypto.subtle.exportKey('jwk', (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])).publicKey);
  return JSON.stringify({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y });
};
const RSA = JSON.stringify({ e: 'AQAB', kty: 'RSA', n: 'n'.repeat(120) });
const sealedAs = (t: string) => ({ encryptedPrivateKey: `${t}-${'p'.repeat(40)}`, keyIv: 'i'.repeat(16), encryptedSignPrivateKey: 's'.repeat(40), signKeyIv: 'j'.repeat(16) });

const open = () => { process.env.E2EE_V5 = 'on'; process.env.E2EE_V5_MIGRATION_OPENS_AT = '2020-01-01T00:00:00Z'; };
const closed = () => { process.env.E2EE_V5 = 'on'; delete process.env.E2EE_V5_MIGRATION_OPENS_AT; };

let server: Server;
let baseUrl = '';
const send = (method: string, path: string, body?: unknown, user = U) =>
  fetch(`${baseUrl}/api/e2ee${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': user }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (r: globalThis.Response) => (await r.json()) as Record<string, any>;

const D1 = crypto.randomUUID(), D2 = crypto.randomUUID();
let ec: Awaited<ReturnType<typeof ecPair>>;
const prepared = new Map<string, string>();
const prepare = async (id: string, key = kemPub(), signer = ec.key, label = 'synco-e4-prepared-device-key') => {
  const r = await send('PUT', `/v5/devices/${id}/prepared-key`, { publicKey: key, certificate: await ecSign(signer, `${label}|${U}|${id}|${key}`) });
  if (r.ok) prepared.set(id, key);
  return r;
};

const anchor = async () => (await prisma.user.findUnique({ where: { id: U }, select: { encryptedPrivateKey: true } }))!.encryptedPrivateKey!;

/** Corps de rotation signé par `sign` (identité actuelle) vers `next`, certificats d'appareil par la nouvelle identité. */
async function rotationBody(o: { seq: number; oldSign: string; next: Pair; newPub: string; devices: Array<{ id: string; key: string; send?: boolean }>; remove?: string[]; sign: (t: string, domain: string) => string | Promise<string>; tag: string }) {
  const newSign = dsaPub(o.next);
  const body = {
    transition: {
      seq: o.seq, publicKey: o.newPub, publicSignKey: newSign,
      signature: await o.sign(new TextDecoder().decode(identityTransitionMessage(U, o.seq, o.oldSign, o.newPub, newSign)), IDENTITY_DOMAINS.identityTransition),
    },
    identity: sealedAs(o.tag),
    devices: o.devices.map((d) => ({
      deviceId: d.id, ...(d.send ? { publicKey: d.key } : {}), envelope: `pq1:${o.tag}-${'c'.repeat(40)}`,
      certificate: pqSign(o.next, `synco-e4-device-cert|${U}|${d.id}|web|${d.key}`, IDENTITY_DOMAINS.deviceCert),
    })),
    ...(o.remove ? { removeDeviceIds: o.remove } : {}),
    identityArchive: `arch-${o.tag}-${'a'.repeat(30)}`,
  };
  return { ...body, proof: await o.sign(await actionProofMessage(U, 'rotate-identity', await anchor(), body), IDENTITY_DOMAINS.actionProof) };
}

let v5a: Pair;

beforeAll(async () => {
  const [{ default: v4 }, { default: v5 }] = await Promise.all([import('@/routes/e2eeV4.js'), import('@/routes/e2eeV5.js')]);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/e2ee/v4', v4);
  app.use('/api/e2ee/v5', v5);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  ec = await ecPair();
  await prisma.user.create({ data: { id: U, email: `${U}@test.local`, name: U, pinSalt: 'v4:', publicKey: RSA, publicSignKey: ec.pub, ...sealedAs('v4') } });
  await prisma.user.create({ data: { id: OTHER, email: `${OTHER}@test.local`, name: OTHER } });
  for (const id of [D1, D2]) {
    const key = await ecDevice();
    await prisma.userDevice.create({ data: { id, userId: U, name: id, platform: 'web', devicePublicKey: key, certificate: 'x'.repeat(88), deviceEnvelope: 'old' } });
  }
  await prisma.organization.create({ data: { id: ORG, name: 'Org', ownerId: U } });
  await prisma.aiMemoryKey.create({ data: { userId: U, orgId: ORG, mkVersion: 1, encryptedKey: 'rsa-mk', commitment: 'old', signature: 'old' } });
  await prisma.whiteboardKey.create({ data: { userId: U, orgId: ORG, wkVersion: 1, encryptedKey: 'rsa-wk' } });
  await prisma.aiSessionKey.create({ data: { userId: U, orgId: ORG, encryptedKey: 'rsa-ai' } });
  await prisma.aiMemoryKey.create({ data: { userId: OTHER, orgId: ORG, mkVersion: 1, encryptedKey: 'rsa-autre', commitment: 'old', signature: 'old' } });
});

beforeEach(open);

afterAll(async () => {
  delete process.env.E2EE_V5; delete process.env.E2EE_V5_MIGRATION_OPENS_AT;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.aiMemoryKey.deleteMany({ where: { orgId: ORG } });
  await prisma.whiteboardKey.deleteMany({ where: { orgId: ORG } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.notification.deleteMany({ where: { userId: { in: [U, OTHER] } } });
  await prisma.user.deleteMany({ where: { id: { in: [U, OTHER] } } });
  await prisma.$disconnect();
});

describe('clé d\'appareil préparée (D45)', () => {
  test('mauvais signataire, mauvaise étiquette, clé EC, appareil d\'un autre : refusés', async () => {
    expect((await prepare(D1, kemPub(), (await ecPair()).key)).status).toBe(400);
    // Le certificat d'appareil ordinaire ne passe pas pour celui d'une clé préparée.
    expect((await prepare(D1, kemPub(), ec.key, 'synco-e4-device-cert')).status).toBe(400);
    expect((await prepare(D1, await ecDevice())).status).toBe(400);
    expect((await prepare(crypto.randomUUID())).status).toBe(404);
  });

  test('acceptée même migration fermée, puis servie avec la liste des appareils', async () => {
    closed();
    expect((await prepare(D1)).status).toBe(200);
    const list = (await (await send('GET', '/v4/devices')).json()) as Array<{ id: string; prepared: { publicKey: string } | null }>;
    expect(list.find((d) => d.id === D1)!.prepared!.publicKey).toBe(prepared.get(D1)!);
    expect(list.find((d) => d.id === D2)!.prepared).toBeNull();
  });
});

describe('migration v4 → v5', () => {
  const next = dsaPair();
  const newPub = kemPub();
  const body = (devices: Array<{ id: string; key: string; send?: boolean }>, remove?: string[]) =>
    rotationBody({ seq: 0, oldSign: ec.pub, next, newPub, devices, remove, sign: (t) => ecSign(ec.key, t), tag: 'v5a' });

  test('fermée : 409 migration_closed ; état annoncé à l\'app', async () => {
    closed();
    const r = await send('POST', '/v4/rotate-identity', await body([{ id: D1, key: prepared.get(D1)!, send: true }], [D2]));
    expect(r.status).toBe(409);
    expect((await json(r)).reason).toBe('migration_closed');
    expect(await json(await send('GET', '/v5/migration'))).toMatchObject({ open: false, deadline: null, version: 'v4', forced: false });
  });

  test('appareil gardé sans clé préparée, ou avec une autre clé : 409 device_not_prepared, rien ne change', async () => {
    const k2 = kemPub();
    const r = await send('POST', '/v4/rotate-identity', await body([{ id: D1, key: prepared.get(D1)!, send: true }, { id: D2, key: k2, send: true }]));
    expect(await json(r)).toMatchObject({ reason: 'device_not_prepared', deviceId: D2 });
    const r2 = await send('POST', '/v4/rotate-identity', await body([{ id: D1, key: k2, send: true }], [D2]));
    expect(await json(r2)).toMatchObject({ reason: 'device_not_prepared', deviceId: D1 });
    expect((await prisma.user.findUnique({ where: { id: U } }))!.publicKey).toBe(RSA);
  });

  test('forcée : annoncée à l\'app, puis levée par la migration', async () => {
    await prisma.user.update({ where: { id: U }, data: { e2eeMigrationForcedAt: new Date() } });
    expect(await json(await send('GET', '/v5/migration'))).toMatchObject({ open: true, version: 'v4', forced: true });
  });

  test('réussie : appareil passé en ML-KEM, non préparé retiré, date v5 posée, autres sessions prévenues', async () => {
    emitted.length = 0;
    const r = await send('POST', '/v4/rotate-identity', await body([{ id: D1, key: prepared.get(D1)!, send: true }], [D2]));
    expect(r.status).toBe(200);
    v5a = next;
    const u = (await prisma.user.findUnique({ where: { id: U }, include: { devices: true, identityTransitions: true } }))!;
    expect(u.publicKey).toBe(newPub);
    expect(u.e2eeV5At).not.toBeNull();
    expect(u.e2eeMigrationForcedAt).toBeNull();
    expect(u.devices).toHaveLength(1);
    expect(u.devices[0]).toMatchObject({ id: D1, devicePublicKey: prepared.get(D1)!, pqPublicKey: null, pqCertificate: null });
    expect(u.identityTransitions).toHaveLength(1);
    expect(emitted).toContainEqual({ room: `user:${U}`, event: 'e2ee-identity-changed', payload: { publicSignKey: dsaPub(next) } });
    expect(await json(await send('GET', '/v5/migration'))).toMatchObject({ version: 'v5', forced: false });
  });

  test('un compte v5 ne prépare plus de clé d\'appareil', async () => {
    expect((await json(await prepare(D1))).reason).toBe('not_v4');
  });
});

describe('re-scellement des clés personnelles', () => {
  const envelope = (p: Pair, ctx: string, version = 1, commitment = 'c'.repeat(44)) =>
    ({ commitment, signature: pqSign(p, `synco-key-envelope-v1|${ctx}|${version}|${commitment}`, IDENTITY_DOMAINS.keyEnvelope) });
  const post = async (items: unknown[], signer = v5a) => {
    const body = { items };
    return send('POST', '/v5/personal-keys/reseal', { ...body, proof: pqSign(signer, await actionProofMessage(U, 'keys-reseal', await anchor(), body), IDENTITY_DOMAINS.actionProof) });
  };
  const mk = (extra: object) => ({ kind: 'memory', ref: ORG, version: 1, encryptedKey: 'pq1:mk', ...extra });

  test('liste ses clés encore en RSA, jamais celles d\'un autre', async () => {
    const { keys, next } = await json(await send('GET', '/v5/personal-keys'));
    expect(keys.map((k: { kind: string; encryptedKey: string }) => [k.kind, k.encryptedKey])).toEqual([['memory', 'rsa-mk'], ['whiteboard', 'rsa-wk'], ['ai', 'rsa-ai']]);
    expect(next).toBeNull();
  });

  test('preuve d\'une autre identité, enveloppe absente ou fausse, scellé RSA : rien n\'est écrit', async () => {
    const good = mk(envelope(v5a, `aimem:${ORG}:${U}`));
    expect((await post([good], dsaPair())).status).toBe(403);
    expect((await json(await post([mk({})]))).error).toBe('envelope_required');
    const wb = { kind: 'whiteboard', ref: ORG, version: 1, encryptedKey: 'pq1:wk' };
    expect(await json(await post([wb, mk(envelope(v5a, `aimem:${ORG}:${OTHER}`))]))).toEqual({ error: 'invalid_envelope', item: 1 });
    expect((await post([{ ...wb, encryptedKey: 'rsa' }])).status).toBe(400);
    expect((await json(await send('GET', '/v5/personal-keys'))).keys).toHaveLength(3);
  });

  test('tout rescellé d\'un coup ; la copie de l\'autre membre est intacte', async () => {
    const r = await post([
      mk(envelope(v5a, `aimem:${ORG}:${U}`)),
      { kind: 'whiteboard', ref: ORG, version: 1, encryptedKey: 'pq1:wk' },
      { kind: 'ai', ref: ORG, version: 1, encryptedKey: 'pq1:ai', ...envelope(v5a, `ai:${ORG}`) },
      { kind: 'memory', ref: 'org-disparue', version: 1, encryptedKey: 'pq1:x', ...envelope(v5a, `aimem:org-disparue:${U}`) },
    ]);
    expect(await json(r)).toEqual({ resealed: 3 });
    expect((await json(await send('GET', '/v5/personal-keys'))).keys).toEqual([]);
    expect((await json(await send('GET', '/v5/personal-keys?all=1'))).keys).toHaveLength(3);
    expect((await prisma.aiMemoryKey.findFirst({ where: { orgId: ORG, userId: OTHER } }))!.encryptedKey).toBe('rsa-autre');
  });
});

describe('rotation v5 → v5 (D32)', () => {
  test('acceptée, clé d\'appareil inchangée, clés de messages révoquées ; changer la clé de l\'appareil est refusé', async () => {
    await prisma.messageKeyCertificate.create({ data: { id: `mk-${RUN}`, userId: U, deviceId: D1, publicKey: 'k', issuedAt: new Date(), certificate: 'c' } });
    const next = dsaPair();
    const o = { seq: 1, oldSign: dsaPub(v5a), next, newPub: kemPub(), sign: (t: string, d: string) => pqSign(v5a, t, d), tag: 'v5b' };
    const swapped = kemPub();
    expect((await send('POST', '/v4/rotate-identity', await rotationBody({ ...o, devices: [{ id: D1, key: swapped, send: true }] }))).status).toBe(400);
    expect((await send('POST', '/v4/rotate-identity', await rotationBody({ ...o, devices: [{ id: D1, key: prepared.get(D1)! }] }))).status).toBe(200);
    expect((await prisma.userDevice.findUnique({ where: { id: D1 } }))!.devicePublicKey).toBe(prepared.get(D1)!);
    expect((await prisma.messageKeyCertificate.findUnique({ where: { id: `mk-${RUN}` } }))!.revokedAt).not.toBeNull();
  });
});

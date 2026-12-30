import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

/**
 * Comptes v5 (identité ML-DSA-87) : anciennes clés reconnues par la clé actuelle, et enveloppe d'une clé de salon signée
 * après coup. Mêmes règles qu'en ECDSA, avec le domaine FIPS 204 de chaque famille.
 */
mock.module('@/services/emailService.js', () => ({ sendEmail: async () => true }));
mock.module('@/middleware/authMiddleware.js', () => ({ default: (_req: unknown, _res: unknown, next: () => void) => next() }));
mock.module('@/websocket/ws.js', () => ({
  io: { to: () => ({ emit: () => {} }), emit: () => {} },
  disconnectBannedUser: async () => {}, notifyOrgBanned: () => {}, notifyOrgUnbanned: () => {},
}));
const { prisma } = await import('@/lib/prisma.js');
const { identityPredecessorsMessage, signKeyFingerprint } = await import('@/services/e2eeV4Service.js');
const { IDENTITY_DOMAINS } = await import('@/utils/identitySig.js');

const RUN = `v5prov-${Date.now()}`;
const [U, V4] = [`${RUN}-u`, `${RUN}-v4`];
const ORG = `${RUN}-org`;
const CAT = `c${Date.now()}v5provpaddingpadding`.slice(0, 25);
const COMMIT = Buffer.alloc(32, 7).toString('base64');
const enc = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => Buffer.from(b as Uint8Array).toString('base64');

type Family = keyof typeof IDENTITY_DOMAINS;
interface Key { pub: string; sign: (m: Uint8Array, family: Family) => Promise<string> }
const dsa = (): Key => {
  const p = ml_dsa87.keygen(crypto.getRandomValues(new Uint8Array(32)));
  return {
    pub: JSON.stringify({ alg: 'ML-DSA-87', kty: 'AKP', pub: Buffer.from(p.publicKey).toString('base64url') }),
    sign: async (m, family) => b64(ml_dsa87.sign(m, p.secretKey, { context: enc.encode(IDENTITY_DOMAINS[family]) })),
  };
};
const ec = async (): Promise<Key> => {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const j = await crypto.subtle.exportKey('jwk', k.publicKey);
  return {
    pub: JSON.stringify({ crv: 'P-256', kty: 'EC', x: j.x, y: j.y }),
    sign: async (m) => b64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.privateKey, Uint8Array.from(m))),
  };
};
const list = async (by: Key, keys: string[], family: Family = 'identityPredecessors') => ({ keys, signature: await by.sign(Uint8Array.from(identityPredecessorsMessage(U, by.pub, keys)), family) });
const envelope = async (by: Key, ctx: string, family: Family = 'keyEnvelope') => ({ version: 1, commitment: COMMIT, signature: await by.sign(enc.encode(`synco-key-envelope-v1|${ctx}|1|${COMMIT}`), family) });

let server: Server;
let baseUrl = '';
let old: Key, middle: Key, current: Key, v4: Key;
const send = (method: string, path: string, body: unknown, as = U) =>
  fetch(`${baseUrl}${path}`, { method, headers: { 'content-type': 'application/json', 'x-test-user': as }, body: JSON.stringify(body) });

beforeAll(async () => {
  const [{ default: router }, { default: threads }] = await Promise.all([import('@/routes/e2eeV4.js'), import('@/routes/threads.js')]);
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req: Request, _res: Response, next: NextFunction) => { const sub = req.header('x-test-user'); if (sub) (req as any).user = { sub }; next(); });
  app.use('/api/e2ee/v4', router);
  app.use('/api/threads', threads);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  [old, middle, current, v4] = [await ec(), dsa(), dsa(), await ec()];
  for (const [id, key] of [[U, current], [V4, v4]] as const) await prisma.user.create({ data: { id, email: `${id}@test.local`, name: id, pinSalt: 'v4:', publicSignKey: key.pub } });
  const row = (seq: number, from: Key, to: Key) => ({ userId: U, seq, oldPublicSignKey: from.pub, newPublicKey: 'k', newPublicSignKey: to.pub, signature: 's' });
  await prisma.identityTransition.createMany({ data: [row(0, old, middle), row(1, middle, current)] });
  await prisma.organization.create({ data: { id: ORG, ownerId: U, name: 'Org' } as any });
  await prisma.orgMember.createMany({ data: [U, V4].map((userId) => ({ organizationId: ORG, userId, role: userId === U ? 'OWNER' : 'MEMBER' })) });
  await prisma.category.create({ data: { id: CAT, index: 0, name: 'Accueil', organizationId: ORG, ownerId: U, membersId: [] } as any });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await prisma.threadKey.deleteMany({ where: { thread: { organizationId: ORG } } });
  await prisma.thread.deleteMany({ where: { organizationId: ORG } });
  await prisma.category.deleteMany({ where: { id: CAT } });
  await prisma.orgMember.deleteMany({ where: { organizationId: ORG } });
  await prisma.organization.deleteMany({ where: { id: ORG } });
  await prisma.identityTransition.deleteMany({ where: { userId: U } });
  await prisma.user.deleteMany({ where: { id: { in: [U, V4] } } });
  await prisma.$disconnect();
});

describe('comptes v5', () => {
  test('clé ECDSA et clé ML-DSA-87 précédentes reconnues par la clé ML-DSA-87 actuelle', async () => {
    const keys = await Promise.all([old, middle].map((k) => signKeyFingerprint(k.pub)));
    expect((await send('PUT', '/api/e2ee/v4/identity/predecessors', await list(middle, keys))).status).toBe(400);
    expect((await send('PUT', '/api/e2ee/v4/identity/predecessors', await list(current, keys, 'identityTransition'))).status).toBe(400);
    const good = await list(current, keys);
    expect((await send('PUT', '/api/e2ee/v4/identity/predecessors', good)).status).toBe(200);
    const served = (await (await fetch(`${baseUrl}/api/e2ee/v4/users/${U}/transitions`, { headers: { 'x-test-user': U } })).json()) as unknown[];
    expect(served[1]).toMatchObject({ predecessors: keys, predecessorsSignature: good.signature });
  });

  test('enveloppe signée après coup : un compte v5 et un compte v4 complètent chacun les copies du salon', async () => {
    for (const [id, key, other] of [[U, current, V4], [V4, v4, U]] as const) {
      const t = await prisma.thread.create({ data: { name: 's', type: 'text', index: 0, categoryId: CAT, ownerId: U, membersId: [U, V4], organizationId: ORG } as any });
      await prisma.threadKey.createMany({ data: [id, other].map((userId) => ({ threadId: t.id, userId, encryptedKey: 'x', creatorId: U })) });
      const url = `/api/threads/${t.id}/key-envelope`;
      if (id === U) expect((await send('POST', url, await envelope(key, `thread:${t.id}`, 'actionProof'), id)).status).toBe(400);
      const res = await send('POST', url, await envelope(key, `thread:${t.id}`), id);
      expect(await res.json()).toEqual({ signed: 2 });
      expect((await prisma.threadKey.findMany({ where: { threadId: t.id } })).every((k) => k.creatorId === id && k.signature)).toBe(true);
    }
  });
});

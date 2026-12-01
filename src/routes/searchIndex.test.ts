import { beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import { createSearchIndexRouter, RESOURCE_KEY, purgeIndexSchema, type SearchIndexDeps } from './searchIndexRouter.js';

/**
 * Index de recherche chiffré, lot R7 : clé de ressource opaque (HMAC calculé par l'app), remplacement à la
 * réindexation et suppression avec la ressource. Sans base : prisma, droits et garde de rotation sont simulés.
 */

interface Row { id: string; threadId: string | null; workspaceId: string | null; resourceKey: string | null; resourceId: string }
let rows: Row[] = [];
let seq = 0;
const fakeDb = {
  encryptedSearchIndex: {
    create: async ({ data }: { data: Omit<Row, 'id'> }) => { const row = { id: `r${++seq}`, ...data }; rows.push(row); return row; },
    deleteMany: async ({ where }: { where: { threadId: string; resourceKey: string | { in: string[] } } }) => {
      const keys = typeof where.resourceKey === 'string' ? [where.resourceKey] : where.resourceKey.in;
      const before = rows.length;
      rows = rows.filter((r) => !(r.threadId === where.threadId && r.resourceKey !== null && keys.includes(r.resourceKey)));
      return { count: before - rows.length };
    },
  },
};
// Seul le salon « T1 » est accessible à l'utilisateur simulé.
const router = createSearchIndexRouter({
  db: fakeDb as unknown as SearchIndexDeps['db'],
  requireSpaceAccess: (async () => ({ ok: true })) as unknown as SearchIndexDeps['requireSpaceAccess'],
  requireThreadAccess: (async (_user: string, threadId: string) => threadId === 'T1' ? { ok: true } : { ok: false, status: 403, error: 'Forbidden' }) as unknown as SearchIndexDeps['requireThreadAccess'],
  inGuardedWrite: (async (_k: string, _r: string, _v: unknown, write: (tx: typeof fakeDb) => Promise<unknown>) => ({ ok: true, value: await write(fakeDb), version: 1 })) as unknown as SearchIndexDeps['inGuardedWrite'],
});

const KEY_A = 'A'.repeat(43);
const KEY_B = 'B'.repeat(43);

async function withServer<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { sub: 'u1' } as typeof req.user; next(); });
  app.use('/', router);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try {
    const addr = server.address();
    return await fn(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`);
  } finally { server.close(); }
}
const post = (base: string, path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const entry = (resourceKey?: string, resourceId = 'enc1') =>
  ({ workspaceId: 'S1', threadId: 'T1', type: 'MESSAGE', resourceId, encryptedBlob: 'b', iv: 'i', ...(resourceKey ? { resourceKey } : {}) });

beforeEach(() => { rows = []; seq = 0; });

describe('format de la clé de ressource', () => {
  test('43 caractères base64url exactement', () => {
    expect(RESOURCE_KEY.test(KEY_A)).toBe(true);
    expect(RESOURCE_KEY.test('A'.repeat(42))).toBe(false);
    expect(RESOURCE_KEY.test('A'.repeat(42) + '=')).toBe(false);
    expect(RESOURCE_KEY.test('A'.repeat(42) + '+')).toBe(false);
  });
  test('la purge exige 1 à 100 clés valides', () => {
    expect(purgeIndexSchema.safeParse({ resourceKeys: [] }).success).toBe(false);
    expect(purgeIndexSchema.safeParse({ resourceKeys: ['x'] }).success).toBe(false);
    expect(purgeIndexSchema.safeParse({ resourceKeys: Array(101).fill(KEY_A) }).success).toBe(false);
    expect(purgeIndexSchema.safeParse({ resourceKeys: [KEY_A] }).success).toBe(true);
  });
});

describe('POST /', () => {
  test('stocke la clé de ressource ; une ancienne entrée sans clé reste acceptée (null)', async () => {
    await withServer(async (base) => {
      expect((await post(base, '/', entry(KEY_A))).status).toBe(201);
      expect((await post(base, '/', entry())).status).toBe(201);
    });
    expect(rows.map((r) => r.resourceKey)).toEqual([KEY_A, null]);
  });
  test('refuse une clé mal formée', async () => {
    await withServer(async (base) => { expect((await post(base, '/', entry('pas-une-cle'))).status).toBe(400); });
    expect(rows).toHaveLength(0);
  });
  test('réindexer la même ressource remplace ses entrées au lieu de les empiler', async () => {
    await withServer(async (base) => {
      await post(base, '/', entry(KEY_A, 'e1'));
      await post(base, '/', entry(KEY_A, 'e2'));
      await post(base, '/', entry(KEY_B, 'e3'));
    });
    expect(rows.map((r) => r.resourceId)).toEqual(['e2', 'e3']);
  });
  test('sans clé, aucune entrée existante n\'est touchée', async () => {
    await withServer(async (base) => { await post(base, '/', entry()); await post(base, '/', entry()); });
    expect(rows).toHaveLength(2);
  });
});

describe('POST /thread/:threadId/purge', () => {
  test('supprime les entrées de la ressource, pas celles des autres ni les anciennes sans clé', async () => {
    await withServer(async (base) => {
      await post(base, '/', entry(KEY_A)); await post(base, '/', entry(KEY_B)); await post(base, '/', entry());
      const res = await post(base, '/thread/T1/purge', { resourceKeys: [KEY_A] });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ deleted: 1 });
    });
    expect(rows.map((r) => r.resourceKey)).toEqual([KEY_B, null]);
  });
  test('un salon inaccessible est refusé et rien n\'est supprimé', async () => {
    rows.push({ id: 'x', threadId: 'T2', workspaceId: 'S1', resourceKey: KEY_A, resourceId: 'e' });
    await withServer(async (base) => { expect((await post(base, '/thread/T2/purge', { resourceKeys: [KEY_A] })).status).toBe(403); });
    expect(rows).toHaveLength(1);
  });
  test('une clé identique dans un autre salon n\'est pas supprimée', async () => {
    rows.push({ id: 'x', threadId: 'T2', workspaceId: 'S1', resourceKey: KEY_A, resourceId: 'e' });
    await withServer(async (base) => { await post(base, '/thread/T1/purge', { resourceKeys: [KEY_A] }); });
    expect(rows).toHaveLength(1);
  });
  test('corps invalide : 400', async () => {
    await withServer(async (base) => { expect((await post(base, '/thread/T1/purge', { resourceKeys: ['x'] })).status).toBe(400); });
  });
});

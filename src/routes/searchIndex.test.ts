import { beforeEach, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import { createSearchIndexRouter, type SearchIndexDeps } from './searchIndexRouter.js';

/**
 * Index de recherche chiffré, lot R7 : refus d'indexer un message absent du salon, salon de l'espace annoncé,
 * keyVersion issue de la garde, réindexation sans doublon, lecture limitée aux salons accessibles. Sans base :
 * prisma, droits et garde de rotation sont des dépendances injectées (aucun mock.module global).
 */

interface Row { id: string; threadId: string | null; workspaceId: string | null; resourceId: string; keyVersion: number | null }
let rows: Row[] = [];
let seq = 0;
const messages = [{ id: 'M1', threadId: 'T1' }];
const threads = [{ id: 'T1', workspaceId: 'S1' }, { id: 'T2', workspaceId: 'S2' }];
let keyedThreads = ['T1'];
let lastWhere: unknown = null;

const fakeDb = {
  encryptedSearchIndex: {
    create: async ({ data }: { data: Omit<Row, 'id'> }) => { const row = { id: `r${++seq}`, ...data }; rows.push(row); return row; },
    deleteMany: async ({ where }: { where: { threadId: string; resourceId: string } }) => {
      const before = rows.length;
      rows = rows.filter((r) => !(r.threadId === where.threadId && r.resourceId === where.resourceId));
      return { count: before - rows.length };
    },
    findMany: async ({ where }: { where: { threadId?: { in: string[] } } }) => {
      lastWhere = where;
      return rows.filter((r) => !where.threadId || (r.threadId !== null && where.threadId.in.includes(r.threadId)));
    },
  },
  message: { findFirst: async ({ where }: { where: { id: string; threadId: string } }) => messages.find((m) => m.id === where.id && m.threadId === where.threadId) ?? null },
  thread: { findFirst: async ({ where }: { where: { id: string; workspaceId: string } }) => threads.find((t) => t.id === where.id && t.workspaceId === where.workspaceId) ?? null },
  threadKey: { findMany: async () => keyedThreads.map((threadId) => ({ threadId, encryptedKey: 'k' })) },
};

const router = createSearchIndexRouter({
  db: fakeDb as unknown as SearchIndexDeps['db'],
  requireSpaceAccess: (async () => ({ ok: true })) as unknown as SearchIndexDeps['requireSpaceAccess'],
  requireThreadAccess: (async () => ({ ok: true })) as unknown as SearchIndexDeps['requireThreadAccess'],
  inGuardedWrite: (async (_k: string, _r: string, _v: unknown, write: (tx: typeof fakeDb, version: number) => Promise<unknown>) => ({ ok: true, value: await write(fakeDb, 7), version: 7 })) as unknown as SearchIndexDeps['inGuardedWrite'],
});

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
const post = (base: string, body: unknown) =>
  fetch(base + '/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const entry = (over: Record<string, unknown> = {}) =>
  ({ workspaceId: 'S1', threadId: 'T1', type: 'MESSAGE', resourceId: 'M1', encryptedBlob: 'b', iv: 'i', ...over });

beforeEach(() => { rows = []; seq = 0; keyedThreads = ['T1']; lastWhere = null; });

describe('POST /', () => {
  test('enregistre la version de clé issue de la garde, pas celle du client', async () => {
    await withServer(async (base) => { expect((await post(base, entry({ keyVersion: 1 }))).status).toBe(201); });
    expect(rows.map((r) => r.keyVersion)).toEqual([7]);
  });
  test('refuse d\'indexer un message absent du salon (supprimé ou autre salon)', async () => {
    await withServer(async (base) => {
      expect((await post(base, entry({ resourceId: 'MORT' }))).status).toBe(404);
      expect((await post(base, entry({ resourceId: 'M1', threadId: 'T2', workspaceId: 'S2' }))).status).toBe(404);
    });
    expect(rows).toHaveLength(0);
  });
  test('un message sans salon est refusé', async () => {
    await withServer(async (base) => { expect((await post(base, entry({ threadId: null }))).status).toBe(400); });
    expect(rows).toHaveLength(0);
  });
  test('le salon doit appartenir à l\'espace annoncé', async () => {
    await withServer(async (base) => { expect((await post(base, entry({ workspaceId: 'S2' }))).status).toBe(404); });
    expect(rows).toHaveLength(0);
  });
  test('réindexer la même ressource remplace son entrée', async () => {
    await withServer(async (base) => { await post(base, entry()); await post(base, entry()); });
    expect(rows).toHaveLength(1);
  });
});

describe('GET /workspace/:id', () => {
  test('ne renvoie que les entrées des salons dont l\'utilisateur a la clé', async () => {
    rows = [
      { id: 'a', threadId: 'T1', workspaceId: 'S1', resourceId: 'x', keyVersion: 1 },
      { id: 'b', threadId: 'PRIVE', workspaceId: 'S1', resourceId: 'y', keyVersion: 1 },
      { id: 'c', threadId: null, workspaceId: 'S1', resourceId: 'z', keyVersion: 1 },
    ];
    await withServer(async (base) => {
      const body = await (await fetch(base + '/workspace/S1')).json() as { indexes: Row[] };
      expect(body.indexes.map((i) => i.id)).toEqual(['a']);
    });
    expect(lastWhere).toEqual({ workspaceId: 'S1', threadId: { in: ['T1'] } });
  });
  test('aucune clé de salon : aucune entrée', async () => {
    keyedThreads = [];
    rows = [{ id: 'b', threadId: 'T1', workspaceId: 'S1', resourceId: 'y', keyVersion: 1 }];
    await withServer(async (base) => {
      const body = await (await fetch(base + '/workspace/S1')).json() as { indexes: Row[] };
      expect(body.indexes).toEqual([]);
    });
  });
});

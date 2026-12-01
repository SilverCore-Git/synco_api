import { describe, expect, test } from 'bun:test';
import { backfillSearchIndex } from './searchIndexBackfill.js';

interface Row { id: string; threadId: string | null; type: string; resourceId: string; resourceIdHash: string | null }

function makeDb(seed: Row[], aliveMessages: string[]) {
    const state = { rows: seed };
    const db = {
        encryptedSearchIndex: {
            findMany: async ({ where, take, cursor }: { where: { resourceIdHash: null }; take: number; cursor?: { id: string } }) => {
                void where;
                const pending = state.rows.filter((r) => r.resourceIdHash === null && (!cursor || r.id > cursor.id)).sort((a, b) => a.id.localeCompare(b.id));
                return pending.slice(0, take);
            },
            update: async ({ where, data }: { where: { id: string }; data: { resourceId: string } }) => {
                const r = state.rows.find((x) => x.id === where.id)!;
                r.resourceId = data.resourceId; r.resourceIdHash = `h(${data.resourceId})`; // ce que fait l'extension
            },
            delete: async ({ where }: { where: { id: string } }) => { state.rows = state.rows.filter((r) => r.id !== where.id); },
        },
        message: { findMany: async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.filter((id) => aliveMessages.includes(id)).map((id) => ({ id })) },
    };
    return { db: db as never, state };
}
const seed = (): Row[] => [
    { id: 'a', threadId: 'T', type: 'MESSAGE', resourceId: 'M1', resourceIdHash: null },
    { id: 'b', threadId: 'T', type: 'MESSAGE', resourceId: 'MORT', resourceIdHash: null },
    { id: 'c', threadId: 'T', type: 'FILE', resourceId: 'F1', resourceIdHash: null },
    { id: 'd', threadId: 'T', type: 'MESSAGE', resourceId: 'M1', resourceIdHash: 'deja' },
];

describe('rattrapage de l\'index de recherche', () => {
    test('aperçu : compte sans rien écrire', async () => {
        const { db, state } = makeDb(seed(), ['M1']);
        const report = await backfillSearchIndex(db, { apply: false, batchSize: 2 });
        expect(report).toEqual({ scanned: 3, hashed: 2, orphansDeleted: 1, failed: 0 });
        expect(state.rows).toEqual(seed());
    });
    test('application : empreinte posée, entrée de message supprimé effacée, FILE conservé', async () => {
        const { db, state } = makeDb(seed(), ['M1']);
        await backfillSearchIndex(db, { apply: true, batchSize: 2 });
        expect(state.rows.map((r) => [r.id, r.resourceIdHash])).toEqual([['a', 'h(M1)'], ['c', 'h(F1)'], ['d', 'deja']]);
    });
    test('idempotent', async () => {
        const { db } = makeDb(seed(), ['M1']);
        await backfillSearchIndex(db, { apply: true });
        expect(await backfillSearchIndex(db, { apply: true })).toEqual({ scanned: 0, hashed: 0, orphansDeleted: 0, failed: 0 });
    });
});

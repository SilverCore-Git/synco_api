import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deleteIndexForMessage, deleteIndexForThread, deleteMessageAndIndex, deleteStaleIndexForThread } from './searchIndexCleanup.js';

/**
 * Effacement serveur de l'index (R7, PC130). Fausse base qui interprète les filtres ; le filtre réel sur
 * l'empreinte est couvert par searchIndexCleanup.db.test.ts (avec base). Les gardes de source assurent qu'aucun
 * chemin de suppression ne contourne le service.
 */

interface Row { id: string; threadId: string; resourceId: string; keyVersion: number | null }
interface Where { threadId: string; resourceId?: string; OR?: Array<{ keyVersion: { lt: number } | null }> }
function makeDb(seed: Row[]) {
    const state = { rows: seed, messages: ['M1', 'M2'], calls: [] as string[] };
    const matches = (r: Row, w: Where) =>
        r.threadId === w.threadId
        && (w.resourceId === undefined || r.resourceId === w.resourceId)
        && (!w.OR || w.OR.some((c) => (c.keyVersion === null ? r.keyVersion === null : r.keyVersion !== null && r.keyVersion < c.keyVersion.lt)));
    const db = {
        encryptedSearchIndex: {
            deleteMany: async ({ where }: { where: Where }) => {
                state.calls.push('index');
                const before = state.rows.length;
                state.rows = state.rows.filter((r) => !matches(r, where));
                return { count: before - state.rows.length };
            },
        },
        message: { delete: async ({ where }: { where: { id: string } }) => { state.calls.push('message'); state.messages = state.messages.filter((m) => m !== where.id); } },
        thread: { updateMany: async ({ where }: { where: { id: string } }) => { state.calls.push(`lock:${where.id}`); return { count: 1 }; } },
    };
    return { db: db as never, state };
}
const row = (id: string, resourceId: string, keyVersion: number | null, threadId = 'T1'): Row => ({ id, threadId, resourceId, keyVersion });

describe('effacement de l\'index', () => {
    test('message supprimé : ses entrées partent (tous les membres qui l\'ont indexé), pas celles des autres', async () => {
        const { db, state } = makeDb([row('a', 'M1', 2), row('b', 'M1', 2), row('c', 'M2', 2), row('d', 'M1', 2, 'T2')]);
        await deleteMessageAndIndex(db, 'T1', 'M1');
        // L20 SR4 : verrou de la ligne du salon (le même que l'écriture d'index) avant de supprimer quoi que ce soit.
        expect(state.calls).toEqual(['lock:T1', 'message', 'index']);
        expect(state.rows.map((r) => r.id)).toEqual(['c', 'd']);
    });
    test('deleteIndexForMessage seul ne touche que ce message', async () => {
        const { db, state } = makeDb([row('a', 'M1', 2), row('c', 'M2', 2)]);
        await deleteIndexForMessage(db, 'T1', 'M1');
        expect(state.rows.map((r) => r.id)).toEqual(['c']);
    });
    test('salon supprimé : tout son index part, pas celui des autres salons', async () => {
        const { db, state } = makeDb([row('a', 'M1', 2), row('b', 'M2', null), row('c', 'M1', 2, 'T2')]);
        await deleteIndexForThread(db, 'T1');
        expect(state.rows.map((r) => r.id)).toEqual(['c']);
    });
    test('rotation : les versions inférieures et les entrées sans version partent, la version courante reste', async () => {
        const { db, state } = makeDb([row('a', 'M1', 1), row('b', 'M2', null), row('c', 'M3', 2), row('d', 'M4', 3), row('e', 'M5', 1, 'T2')]);
        await deleteStaleIndexForThread(db, 'T1', 2);
        expect(state.rows.map((r) => r.id)).toEqual(['c', 'd', 'e']);
    });
});

const src = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('tous les chemins de suppression passent par le service', () => {
    test('aucune suppression directe de message (route modérateur, agent, socket)', () => {
        for (const file of ['./messagesService.ts', '../websocket/routes/thread.ts']) {
            const code = src(file);
            expect(code, file).not.toMatch(/prisma\.message\.delete\(/);
            expect(code, file).toContain('deleteMessageAndIndex');
        }
    });
    test('suppression de salon : l\'index part dans la même transaction', () => {
        const code = src('./threadsService.ts');
        expect(code).toContain('deleteIndexForThread(tx, threadId)');
        expect(code).not.toMatch(/prisma\.thread\.delete\(/);
    });
    test('commit d\'une rotation de salon : les entrées périmées partent', () => {
        expect(src('./keyRotation/keyRotationService.ts')).toContain('deleteStaleIndexForThread(tx, r.ref, next)');
    });
});

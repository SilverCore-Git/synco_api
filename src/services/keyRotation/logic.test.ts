import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CHAIN_PATTERN, commitPlan, currentAccess, writeVerdict } from './logic.js';

interface Vectors {
    writeCases: Array<{ name: string; current: number; pending: boolean; keyVersion: number | null; expect: string }>;
    commitCases: Array<{ name: string; members: string[]; withoutPublicKey: string[]; copies: string[]; expect: string; written?: string[] }>;
    chainCases: Array<{ chain: string }>;
}
const vectors = JSON.parse(readFileSync(fileURLToPath(new URL('../../../tests/vectors/ai-runtime/key-rotation.json', import.meta.url)), 'utf8')) as Vectors;

describe('rotation des clés : vecteurs figés (14 §10)', () => {
    for (const c of vectors.writeCases) {
        test(`writeCases : ${c.name}`, () => {
            expect(writeVerdict({ current: c.current, pending: c.pending, keyVersion: c.keyVersion })).toBe(c.expect as never);
        });
    }
    for (const c of vectors.commitCases) {
        test(`commitCases : ${c.name}`, () => {
            const r = commitPlan({ members: c.members, withoutPublicKey: c.withoutPublicKey, copies: c.copies });
            if (c.expect === 'ok') {
                expect(r).toEqual({ ok: true, written: c.written ?? [] });
            } else {
                expect(r).toEqual({ ok: false, error: c.expect as 'rotation_incomplete' });
            }
        });
    }
    test('versions non entières ou négatives : invalid_body', () => {
        for (const v of [0, -1, 1.5, '2', NaN, Infinity, 2 ** 60]) {
            expect(writeVerdict({ current: 1, pending: false, keyVersion: v })).toBe('invalid_body');
        }
    });
    test('un maillon des vecteurs a la forme attendue, un maillon tronqué non', () => {
        const ok = vectors.chainCases[0];
        expect(CHAIN_PATTERN.test(ok.chain)).toBe(true);
        expect(CHAIN_PATTERN.test(ok.chain.slice(0, -1))).toBe(false);
        expect(CHAIN_PATTERN.test(ok.chain.replace('skc1.', 'skc2.'))).toBe(false);
        expect(CHAIN_PATTERN.test(`${ok.chain}=`)).toBe(false);
    });
});

describe('accès actuel des destinataires (PC119)', () => {
    const base = { orgMembers: new Set(['owner', 'a', 'b', 'gone']), orgOwnerId: 'owner' };
    test('hors de l org : jamais, même détenteur d une copie', () => {
        expect(currentAccess('x', { ...base, kind: 'thread', isPrivate: false, threadMembers: ['x'], spaceMembers: null })).toBe(false);
    });
    test('salon privé : membre explicite seulement ; le propriétaire de l org passe', () => {
        const r = { ...base, kind: 'thread' as const, isPrivate: true, threadMembers: ['a'], spaceMembers: ['a', 'b'] };
        expect(currentAccess('a', r)).toBe(true);
        expect(currentAccess('b', r)).toBe(false);
        expect(currentAccess('owner', r)).toBe(true);
    });
    test('salon d espace : membre du salon ou de l espace ; salon de l accueil : tout membre de l org', () => {
        const r = { ...base, kind: 'thread' as const, isPrivate: false, threadMembers: ['a'], spaceMembers: ['b'] };
        expect(currentAccess('a', r)).toBe(true);
        expect(currentAccess('b', r)).toBe(true);
        expect(currentAccess('gone', r)).toBe(false);
        expect(currentAccess('gone', { ...r, spaceMembers: null })).toBe(true);
    });
    test('espace : membre de l espace seulement', () => {
        expect(currentAccess('a', { ...base, kind: 'space', spaceMembers: ['a'] })).toBe(true);
        expect(currentAccess('gone', { ...base, kind: 'space', spaceMembers: ['a'] })).toBe(false);
    });
});

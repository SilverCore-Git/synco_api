import { describe, expect, it } from 'bun:test';
import { createCoalescer, ownersFromCreateData, SESSIONS_CHANGED_EVENT, touchesListedFields } from './aiSessionEvents.js';

describe('touchesListedFields', () => {
    it('signale un changement de statut ou de titre', () => {
        expect(touchesListedFields('updateMany', { where: { id: 's' }, data: { status: 'awaiting_user' } })).toBe(true);
        expect(touchesListedFields('update', { where: { id: 's' }, data: { title: 'x' } })).toBe(true);
    });
    it("ignore une écriture de messages seule (flux d'une réponse)", () => {
        expect(touchesListedFields('update', { where: { id: 's' }, data: { messages: '[]', rev: { increment: 1 } } })).toBe(false);
        expect(touchesListedFields('updateMany', { where: { id: 's' }, data: { leaseExpiresAt: new Date() } })).toBe(false);
    });
    it('signale toujours une création ou une suppression', () => {
        expect(touchesListedFields('create', { data: {} })).toBe(true);
        expect(touchesListedFields('delete', { where: { id: 's' } })).toBe(true);
        expect(touchesListedFields('deleteMany', { where: { userId: 'u' } })).toBe(true);
    });
    it('ignore les lectures', () => {
        expect(touchesListedFields('findMany', { where: {} })).toBe(false);
        expect(touchesListedFields('findUnique', { where: { id: 's' } })).toBe(false);
    });
});

describe('ownersFromCreateData', () => {
    it('lit userId/orgId scalaires, une ligne ou plusieurs', () => {
        expect(ownersFromCreateData({ userId: 'u', orgId: 'o', title: 't' })).toEqual([{ userId: 'u', orgId: 'o' }]);
        expect(ownersFromCreateData([{ userId: 'u', orgId: 'o' }, { userId: 'v', orgId: 'o' }])).toHaveLength(2);
    });
    it('ignore une création par relation (connect)', () => {
        expect(ownersFromCreateData({ user: { connect: { id: 'u' } } })).toEqual([]);
    });
});

describe('createCoalescer', () => {
    it("regroupe une rafale en un seul signal par (utilisateur, org), sans contenu", () => {
        const emitted: [string, string, object][] = [];
        const timers: (() => void)[] = [];
        const signal = createCoalescer((r, e, p) => emitted.push([r, e, p]), 250, fn => timers.push(fn));
        signal([{ userId: 'u', orgId: 'o' }]);
        signal([{ userId: 'u', orgId: 'o' }, { userId: 'u', orgId: 'p' }]);
        expect(timers).toHaveLength(2);
        timers.forEach(t => t());
        expect(emitted).toEqual([
            ['user:u', SESSIONS_CHANGED_EVENT, { orgId: 'o' }],
            ['user:u', SESSIONS_CHANGED_EVENT, { orgId: 'p' }],
        ]);
        // Une fois émis, un nouveau changement repart.
        signal([{ userId: 'u', orgId: 'o' }]);
        expect(timers).toHaveLength(3);
    });
});

import { describe, test, expect } from 'bun:test';
import { creationEvents, updateEvents } from './taskEvents.js';

describe('creationEvents', () => {
    test('création puis une assignation par personne', () => {
        expect(creationEvents('TODO', ['a', 'b'])).toEqual([
            { type: 'CREATED', toStatus: 'TODO' },
            { type: 'ASSIGNED', targetUserId: 'a' },
            { type: 'ASSIGNED', targetUserId: 'b' },
        ]);
    });
});

describe('updateEvents', () => {
    const before = { status: 'TODO', archived: false, assigneeIds: ['a', 'b'] };

    test('rien ne change : aucun évènement', () => {
        expect(updateEvents(before, { status: 'TODO', archived: false })).toEqual([]);
        expect(updateEvents(before, { status: 'TODO', archived: false, assigneeIds: ['b', 'a'] })).toEqual([]);
    });

    test('statut, archivage et assignés', () => {
        expect(updateEvents(before, { status: 'DONE', archived: true, assigneeIds: ['b', 'c'] })).toEqual([
            { type: 'STATUS_CHANGED', fromStatus: 'TODO', toStatus: 'DONE' },
            { type: 'ARCHIVED' },
            { type: 'ASSIGNED', targetUserId: 'c' },
            { type: 'UNASSIGNED', targetUserId: 'a' },
        ]);
    });

    test('désarchivage', () => {
        expect(updateEvents({ ...before, archived: true }, { status: 'TODO', archived: false })).toEqual([{ type: 'UNARCHIVED' }]);
    });
});

import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { dropPlaceholderArgs, isPlaceholderString } from './toolArgs.js';

describe('arguments de remplissage des outils', () => {
    test('une chaîne sans lettre ni chiffre, ou « null » / « undefined », est du remplissage', () => {
        for (const v of ['', ' ', ',', ' , ', '-', '""', 'null', 'NULL', ' undefined ']) expect(isPlaceholderString(v)).toBe(true);
        for (const v of ['a', '0', 'Félix', '292d168c-b556-4dc1-aeda-a1b821fdcf4c', 'nullable']) expect(isPlaceholderString(v)).toBe(false);
    });

    const schema = z.object({
        title: z.string().min(1),
        spaceId: z.string().min(1).optional(),
        parentId: z.string().min(1).optional(),
        tagIds: z.array(z.string()).optional(),
        note: z.string().nullable().optional(),
    });

    test('export du 2026-12-22 : spaceId, listId et parentId à « » ou « , » sont retirés, le reste est gardé', () => {
        expect(dropPlaceholderArgs(schema, { title: 'faire a manger', spaceId: ' ', parentId: ',', tagIds: [' ', 't1'], note: null }))
            .toEqual({ title: 'faire a manger', tagIds: ['t1'], note: null });
    });

    test('un champ obligatoire n\'est jamais retiré : la validation le refuse comme avant', () => {
        expect(dropPlaceholderArgs(schema, { title: ' ' })).toEqual({ title: ' ' });
    });

    test('un champ inconnu ou des arguments qui ne sont pas un objet passent tels quels', () => {
        expect(dropPlaceholderArgs(schema, { title: 'x', other: ' ' })).toEqual({ title: 'x', other: ' ' });
        expect(dropPlaceholderArgs(schema, null)).toBeNull();
        expect(dropPlaceholderArgs(z.string(), ' ')).toBe(' ');
    });
});

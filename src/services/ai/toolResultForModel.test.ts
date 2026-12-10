import { describe, expect, test } from 'bun:test';
import { MAX_RESULT_CHARS, stripBinary, toolResultForModel } from './toolResultForModel.js';
import { messagesForModel } from './untrusted.js';
import type { StoredMessage } from './types.js';

const bigLogo = `data:image/png;base64,${'A'.repeat(300_000)}`;

describe('résultat d\'outil envoyé au modèle : le nécessaire seulement', () => {
    test('images et binaire remplacés, le reste intact', () => {
        expect(stripBinary({ a: bigLogo, b: 'bi-star', c: [{ d: 'B'.repeat(2000) }], n: 3 })).toEqual({
            a: '[image omise : image/png]', b: 'bi-star', c: [{ d: '[donnée binaire omise]' }], n: 3,
        });
        expect(stripBinary('Une phrase normale, même longue. '.repeat(100))).toBe('Une phrase normale, même longue. '.repeat(100));
    });

    test('list_spaces : identifiant, nom, icône Bootstrap seulement', () => {
        const full = [{ id: 's1', name: 'Aurora', logo: bigLogo }, { id: 's2', name: 'Oben', logo: 'bi-rocket' }, { id: 's3', name: 'Vide', logo: null }];
        expect(toolResultForModel('list_spaces', full)).toEqual([{ id: 's1', name: 'Aurora' }, { id: 's2', name: 'Oben', icon: 'bi-rocket' }, { id: 's3', name: 'Vide' }]);
    });

    test('un résultat démesuré est coupé avec une note', () => {
        const out = toolResultForModel('list_tasks', { text: 'mot '.repeat(60_000) }) as string;
        expect(typeof out).toBe('string');
        expect(out.length).toBeLessThan(MAX_RESULT_CHARS + 300);
        expect(out).toContain('résultat coupé');
    });

    test('la conversation garde le résultat complet ; seul l\'envoi au modèle est allégé', () => {
        const at = '2026-12-09T00:00:00.000Z';
        const history: StoredMessage[] = [
            { id: 'a', role: 'assistant', content: null, createdAt: at, toolCalls: [{ id: 'c1', name: 'list_spaces', arguments: {}, category: 'server', mutating: false, status: 'pending' }] },
            { id: 't', role: 'tool', content: null, createdAt: at, toolCallId: 'c1', toolResult: [{ id: 's1', name: 'Aurora', logo: bigLogo }] },
        ];
        const sent = JSON.stringify(messagesForModel(history));
        expect(sent).toContain('Aurora');
        expect(sent).not.toContain('AAAAAAAAAA');
        expect(sent.length).toBeLessThan(2_000);
        expect((history[1]!.toolResult as Array<{ logo: string }>)[0]!.logo).toBe(bigLogo);
    });
});

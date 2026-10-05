import { describe, expect, test } from 'bun:test';
import { ThinkTagSplitter } from './thinkTagSplitter.js';

describe('ThinkTagSplitter', () => {
    test('sépare un bloc <think> complet en un seul push', () => {
        const s = new ThinkTagSplitter();
        const r = s.push('avant <think>je réfléchis</think> après');
        expect(r.text).toBe('avant  après');
        expect(r.thinking).toBe('je réfléchis');
    });

    test('ne coupe pas une balise à cheval sur deux chunks', () => {
        const s = new ThinkTagSplitter();
        const r1 = s.push('Bonjour <thi');
        expect(r1.text).toBe('Bonjour ');
        expect(r1.thinking).toBe('');

        const r2 = s.push('nk>raisonnement ici</think> le reste');
        expect(r2.text).toBe(' le reste');
        expect(r2.thinking).toBe('raisonnement ici');
    });

    test('plusieurs blocs successifs dans le même flux', () => {
        const s = new ThinkTagSplitter();
        const r = s.push('A<think>1</think>B<think>2</think>C');
        expect(r.text).toBe('ABC');
        expect(r.thinking).toBe('12');
    });

    test("passthrough intégral quand aucune balise n'apparaît jamais", () => {
        const s = new ThinkTagSplitter();
        const r = s.push('Rien de spécial ici, juste du texte normal en français.');
        expect(r.text).toBe('Rien de spécial ici, juste du texte normal en français.');
        expect(r.thinking).toBe('');
    });

    test('bloc <think> jamais fermé : tout finit en thinking, rien ne se perd', () => {
        const s = new ThinkTagSplitter();
        const r1 = s.push('texte <think>raisonnement qui continue');
        expect(r1.text).toBe('texte ');
        expect(r1.thinking).toBe('raisonnement qui continue');

        const r2 = s.push(' encore un peu');
        expect(r2.text).toBe('');
        expect(r2.thinking).toBe(' encore un peu');
    });
});

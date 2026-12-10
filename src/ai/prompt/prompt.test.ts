import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { assemblePrompt, PromptCaseInvalid, selectBlocks, type PromptInput } from './assemble.js';
import { PROMPT_BLOCKS, PROMPT_BLOCK_NAMES } from './blocks.js';
import { casesText, fillCases, promptBlocksJson, sha256Hex } from './generate.js';

const read = (name: string): string => readFileSync(new URL(`./${name}`, import.meta.url), 'utf8');
const vectors = JSON.parse(read('prompt-cases.json')) as {
    blockOrder: string[];
    joiner: string;
    blocksSha256: string;
    cases: { name: string; input: PromptInput; expect: string; expectBlocks?: string[]; expectSha256: string | null }[];
};

describe('prompt système : source unique (15 §5.2)', () => {
    test('22 blocs, dans l\'ordre du vecteur, tous écrits', () => {
        expect(PROMPT_BLOCK_NAMES.length).toBe(22);
        expect(PROMPT_BLOCK_NAMES.map(String)).toEqual(vectors.blockOrder);
        for (const n of PROMPT_BLOCK_NAMES) expect(PROMPT_BLOCKS[n].trim().length).toBeGreaterThan(20);
    });

    test('empreinte : prompt-blocks.json copié == généré depuis blocks.ts == vecteur', () => {
        expect(read('prompt-blocks.json')).toBe(promptBlocksJson());
        expect(sha256Hex(read('prompt-blocks.json'))).toBe(vectors.blocksSha256);
    });

    test('prompt-cases.json copié == régénéré (expectSha256 à jour)', () => {
        expect(read('prompt-cases.json')).toBe(casesText(fillCases(JSON.parse(read('prompt-cases.json')))));
    });

    for (const c of vectors.cases) {
        test(`cas : ${c.name}`, () => {
            if (c.expect === 'ok') {
                expect(selectBlocks(c.input).map(String)).toEqual(c.expectBlocks as string[]);
                expect(c.expectSha256).not.toBeNull();
                expect(sha256Hex(assemblePrompt(c.input))).toBe(c.expectSha256 as string);
            } else {
                expect(() => assemblePrompt(c.input)).toThrow(PromptCaseInvalid);
            }
        });
    }

    test('le texte assemblé joint les blocs par une ligne vide, sans données dynamiques', () => {
        const input = vectors.cases[0]?.input as PromptInput;
        const names = selectBlocks(input);
        expect(assemblePrompt(input)).toBe(names.map((n) => PROMPT_BLOCKS[n]).join(vectors.joiner));
    });
});

describe('bloc confidentialité réécrit', () => {
    const text = PROMPT_BLOCKS.confidentiality;
    test('plus de « NE REFUSE JAMAIS » ni de « 100% locales » (faux avec un fournisseur cloud)', () => {
        for (const n of PROMPT_BLOCK_NAMES) {
            expect(PROMPT_BLOCKS[n]).not.toMatch(/NE REFUSE JAMAIS|100 ?% locales|AUTORISATION DE CONFIDENTIALITE/);
        }
        expect(text).toMatch(/Ne prétends jamais que les données restent/);
    });
    test('respecte les confirmations (PC93)', () => {
        expect(text).toMatch(/Respecte les confirmations/);
    });
});

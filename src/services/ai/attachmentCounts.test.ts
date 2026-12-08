import { describe, expect, test } from 'bun:test';
import { countAttachments } from './attachmentCounts.js';
import { assemblePrompt, selectBlocks, type PromptInput } from '@/ai/prompt/assemble.js';

const user = (attachments?: { contextRefs?: Array<{ kind?: unknown; id?: unknown }>; dmExcerpt?: unknown }) => ({ role: 'user' as const, attachments });
const base: PromptInput = {
    role: 'parent', regime: 'server', toolFormat: 'native', mode: null, effort: 'medium', profile: null,
    hasDeferredTools: false, subagentsAllowed: false, resources: 0, dmExcerpts: 0, memoriesInjected: 0,
};

describe('pièces jointes du transcript (D3)', () => {
    test('rien de joint : 0 et 0', () => {
        expect(countAttachments([user(), { role: 'assistant' }])).toEqual({ resources: 0, dmExcerpts: 0 });
    });

    test('références lisibles et extrait comptés ; un MP ou un type inconnu est écarté', () => {
        const m = user({ contextRefs: [{ kind: 'thread', id: 't1' }, { kind: 'dm', id: 'd1' }, { kind: 'file', id: 'f1' }, { kind: 'inconnu', id: 'x' }], dmExcerpt: { dmId: 'd1' } });
        expect(countAttachments([m])).toEqual({ resources: 2, dmExcerpts: 1 });
    });

    test('plafonds : 5 par message, 20 pour la conversation, extrait compris', () => {
        const refs = Array.from({ length: 8 }, (_, i) => ({ kind: 'thread', id: `t${i}` }));
        expect(countAttachments([user({ contextRefs: refs })]).resources).toBe(5);
        const four = Array.from({ length: 5 }, () => user({ contextRefs: refs }));
        expect(countAttachments(four)).toEqual({ resources: 20, dmExcerpts: 0 });
        expect(countAttachments([...four, user({ dmExcerpt: {} })]).dmExcerpts).toBe(0);
    });

    test('les blocs resources et dm_excerpt s\'activent avec les vrais comptes — échoue avec les zéros en dur', () => {
        const counts = countAttachments([user({ contextRefs: [{ kind: 'thread', id: 't1' }], dmExcerpt: {} })]);
        const names = selectBlocks({ ...base, ...counts }).map(String);
        expect(names).toContain('resources');
        expect(names).toContain('dm_excerpt');
        expect(selectBlocks(base).map(String)).not.toContain('resources');
        expect(assemblePrompt({ ...base, ...counts })).toContain('read_resource');
    });
});

describe('bloc memory aligné sur l\'offre de propose_memory (D1)', () => {
    test('offert sans souvenir : le bloc est là ; ni offert ni souvenir : absent', () => {
        expect(selectBlocks({ ...base, memoryOffered: true }).map(String)).toContain('memory');
        expect(selectBlocks(base).map(String)).not.toContain('memory');
        expect(selectBlocks({ ...base, memoriesInjected: 2 }).map(String)).toContain('memory');
    });
});

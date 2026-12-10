import { describe, expect, test } from 'bun:test';
import { MAX_OFFERED_TOOLS, loadedToolNames, toolsForTurn } from './aiTurnRunner.js';
import { toolRegistry } from './toolRegistry.js';
import { isRuntimeOnlyTool } from './toolManifest.js';
import { PROPOSE_MEMORY } from './tools/agent.js';
import type { StoredMessage } from './types.js';

const at = '2026-12-09T00:00:00.000Z';
const msg = (m: Partial<StoredMessage>): StoredMessage => ({ id: Math.random().toString(36), role: 'assistant', content: null, createdAt: at, ...m });

describe('régime server : outils offerts sous le plafond des fournisseurs', () => {
    test('jamais plus que le plafond (OpenAI refuse au-delà de 128)', () => {
        expect(MAX_OFFERED_TOOLS).toBeLessThanOrEqual(128);
        expect(toolsForTurn(true).length).toBeLessThanOrEqual(MAX_OFFERED_TOOLS);
        expect(toolsForTurn(false).length).toBeLessThanOrEqual(MAX_OFFERED_TOOLS);
    });

    test('catalogue trop grand : les outils core et find_tools d\'emblée, le reste à découvrir', () => {
        const names = toolsForTurn(false).map((t) => t.name);
        expect(names).toContain('find_tools');
        for (const t of toolRegistry.filter((x) => x.core && !isRuntimeOnlyTool(x) && x.name !== PROPOSE_MEMORY)) expect(names).toContain(t.name);
        expect(names).not.toContain('spawn_subagent');
        expect(names).not.toContain(PROPOSE_MEMORY);
        expect(toolsForTurn(true).map((t) => t.name)).toContain(PROPOSE_MEMORY);
        expect(toolsForTurn(false).length).toBeLessThan(toolsForTurn.catalogSize(false));
    });

    test('un outil découvert par find_tools, ou déjà appelé, est offert aux appels suivants', () => {
        const history = [
            msg({ toolCalls: [{ id: 'c1', name: 'find_tools', arguments: { query: 'supprimer tâche' }, category: 'server', mutating: false, status: 'pending' }] }),
            msg({ role: 'tool', toolCallId: 'c1', toolResult: { tools: [{ name: 'delete_task' }, { name: 'nope_inconnu' }] } }),
            msg({ toolCalls: [{ id: 'c2', name: 'list_email_reports', arguments: {}, category: 'server', mutating: false, status: 'pending' }] }),
        ];
        expect(loadedToolNames(history)).toEqual(['list_email_reports', 'nope_inconnu', 'delete_task', 'find_tools']);
        const names = toolsForTurn(false, history).map((t) => t.name);
        expect(names).toContain('delete_task');
        expect(names).toContain('list_email_reports');
        expect(names).not.toContain('nope_inconnu');
        expect(new Set(names).size).toBe(names.length);
    });
});

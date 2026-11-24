import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { getToolSpec } from './toolRegistry.js';
import { forbiddenAutoTools } from './toolPolicyGuard.js';
import type { ToolSpec } from './toolSpec.js';
import { applyAiConfigUpdate, AiConfigError } from './orgAiConfig.js';
import { effectiveToolPolicy } from '../aiRuntime/conversationTools.js';

const base = { description: 'd', parameters: z.object({}), category: 'server' as const, domain: 'tasks' as const, keywords: [], core: false, runtime: 'yes' as const };
const personal: ToolSpec = { ...base, name: 'mark_thread_read', risk: 'R2p', mutating: true, defaultPolicy: 'auto' };
const heavy: ToolSpec = { ...base, name: 'remove_member', domain: 'members', risk: 'R3', mutating: true, defaultPolicy: 'ask' };

describe('toolPolicy : refus de auto sur un outil sensible (PC86, PC89)', () => {
    test('refusé sur sensible, accepté sur un geste personnel, inconnu refusé', () => {
        const tools = [personal, heavy];
        expect(forbiddenAutoTools({ remove_member: 'auto' }, tools)).toEqual(['remove_member']);
        expect(forbiddenAutoTools({ mark_thread_read: 'auto' }, tools)).toEqual([]);
        expect(forbiddenAutoTools({ remove_member: 'ask', mark_thread_read: 'deny' }, tools)).toEqual([]);
        expect(forbiddenAutoTools({ nom_inconnu: 'auto' }, tools)).toEqual(['nom_inconnu']);
        expect(forbiddenAutoTools({ delete_task: 'auto', create_email_report: 'auto' }).sort()).toEqual(['create_email_report', 'delete_task']);
    });

    test('l’écriture de la config IA refuse auto sur un outil sensible et l’accepte sur un outil non sensible', () => {
        const mk = (toolPolicy: Record<string, string>) => applyAiConfigUpdate(
            { defaultProvider: 'local', providers: { local: { enabled: true } }, runtime: { enabled: true, toolPolicy } },
            { activeModulesAiConfig: undefined },
        );
        expect(() => mk({ delete_task: 'auto' })).toThrow(AiConfigError);
        expect(() => mk({ create_email_report: 'auto' })).toThrow(AiConfigError);
        expect(() => mk({ delete_task: 'ask', create_email_report: 'deny' })).not.toThrow();
        const ok = mk({ list_spaces: 'auto', create_task: 'auto' });
        expect((ok.storedConfig.runtime as { toolPolicy: Record<string, string> }).toolPolicy).toEqual({ list_spaces: 'auto', create_task: 'auto' });
    });

    test('politique effective : un auto déjà enregistré sur un sensible retombe sur ask ; R2p auto par défaut', () => {
        expect(effectiveToolPolicy({ remove_member: 'auto' }, 'remove_member', heavy)).toBe('ask');
        expect(effectiveToolPolicy({}, 'remove_member', heavy)).toBe('ask');
        expect(effectiveToolPolicy({}, 'mark_thread_read', personal)).toBe('auto');
        expect(effectiveToolPolicy({ mark_thread_read: 'ask' }, 'mark_thread_read', personal)).toBe('ask');
        expect(effectiveToolPolicy({}, 'create_task', getToolSpec('create_task'))).toBe('ask');
        expect(effectiveToolPolicy({}, 'list_spaces', getToolSpec('list_spaces'))).toBe('auto');
        expect(effectiveToolPolicy({}, 'inconnu', undefined)).toBe('ask');
    });
});

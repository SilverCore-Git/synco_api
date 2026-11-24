import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { getToolSpec } from './toolRegistry.js';
import { sanitizeToolPolicy } from './toolPolicyGuard.js';
import type { ToolSpec } from './toolSpec.js';
import { applyAiConfigUpdate, AiConfigError } from './orgAiConfig.js';
import { effectiveToolPolicy } from '../aiRuntime/conversationTools.js';

const base = { description: 'd', parameters: z.object({}), category: 'server' as const, domain: 'tasks' as const, keywords: [], core: false, runtime: 'yes' as const, thirdPartyText: false };
const personal: ToolSpec = { ...base, name: 'mark_thread_read', risk: 'R2p', mutating: true, defaultPolicy: 'auto' };
const heavy: ToolSpec = { ...base, name: 'remove_member', domain: 'members', risk: 'R3', mutating: true, defaultPolicy: 'ask' };

describe('toolPolicy : refus de auto sur un outil sensible (PC86, PC89)', () => {
    test('auto sur sensible signalé, accepté sur un geste personnel, inconnu retiré', () => {
        const tools = [personal, heavy];
        expect(sanitizeToolPolicy({ remove_member: 'auto' }, tools).sensitiveAuto).toEqual(['remove_member']);
        expect(sanitizeToolPolicy({ mark_thread_read: 'auto' }, tools).sensitiveAuto).toEqual([]);
        expect(sanitizeToolPolicy({ remove_member: 'ask', mark_thread_read: 'deny' }, tools).sensitiveAuto).toEqual([]);
        const unknown = sanitizeToolPolicy({ nom_inconnu: 'auto', nom_inconnu2: 'deny', mark_thread_read: 'auto' }, tools);
        expect(unknown.policy).toEqual({ nom_inconnu2: 'deny', mark_thread_read: 'auto' });
        expect(unknown.droppedUnknown).toEqual(['nom_inconnu']);
        expect(sanitizeToolPolicy({ delete_task: 'auto', create_email_report: 'auto' }).sensitiveAuto.sort()).toEqual(['create_email_report', 'delete_task']);
    });

    test('exception explicite : un outil sensible marqué sensitiveAutoAllowed peut rester auto', () => {
        const web: ToolSpec = { ...heavy, name: 'web_fetch', defaultPolicy: 'auto', sensitiveAutoAllowed: true };
        expect(sanitizeToolPolicy({ web_fetch: 'auto' }, [web]).sensitiveAuto).toEqual([]);
        expect(effectiveToolPolicy({}, 'web_fetch', web)).toBe('auto');
        expect(effectiveToolPolicy({ web_fetch: 'auto' }, 'web_fetch', web)).toBe('auto');
        expect(effectiveToolPolicy({}, 'x', { ...web, sensitiveAutoAllowed: false })).toBe('ask');
    });

    test('l’écriture de la config IA refuse auto sur un outil sensible et l’accepte sur un outil non sensible', () => {
        const mk = (toolPolicy: Record<string, string>) => applyAiConfigUpdate(
            { defaultProvider: 'local', providers: { local: { enabled: true } }, runtime: { enabled: true, toolPolicy } },
            { activeModulesAiConfig: undefined },
        );
        expect(() => mk({ delete_task: 'auto' })).toThrow(AiConfigError);
        try { mk({ delete_task: 'auto' }); } catch (e) { expect((e as AiConfigError).code).toBe('tool_policy_sensitive_auto'); }
        // Un nom inconnu en auto est retiré, la requête passe.
        const dropped = mk({ outil_retire: 'auto', list_spaces: 'auto' });
        expect((dropped.storedConfig.runtime as { toolPolicy: Record<string, string> }).toolPolicy).toEqual({ list_spaces: 'auto' });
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
        expect(effectiveToolPolicy({ inconnu: 'auto' }, 'inconnu', undefined)).toBe('ask');
        expect(effectiveToolPolicy({ inconnu: 'deny' }, 'inconnu', undefined)).toBe('deny');
        // Un sensible déclaré defaultPolicy auto par erreur reste `ask`.
        expect(effectiveToolPolicy({}, 'remove_member', { ...heavy, defaultPolicy: 'auto' })).toBe('ask');
    });
});

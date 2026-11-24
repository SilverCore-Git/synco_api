import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { registryProblems, toolRegistry, getToolSpec } from './toolRegistry.js';
import { buildToolManifest, buildVersionedManifest, manifestVersion } from './toolManifest.js';
import { findTools } from './toolSearch.js';
import { EXCLUDED_TOOL_NAMES, TOOL_DOMAINS, isSensitiveRisk, type ToolSpec } from './toolSpec.js';

const base = { description: 'd', parameters: z.object({}), category: 'server' as const, domain: 'tasks' as const, keywords: [], core: false, runtime: 'yes' as const };
const personal: ToolSpec = { ...base, name: 'mark_thread_read', risk: 'R2p', mutating: true, defaultPolicy: 'auto' };
const heavy: ToolSpec = { ...base, name: 'remove_member', domain: 'members', risk: 'R3', mutating: true, defaultPolicy: 'ask' };

describe('registre des outils', () => {
    test('noms uniques et aucun outil exclu', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        const dup = [...toolRegistry, toolRegistry[0]!];
        expect(registryProblems(dup).join()).toContain('en double');
        expect(registryProblems([{ ...toolRegistry[0]!, name: 'delete_account' }]).join()).toContain('exclu');
    });

    test('les 20 outils historiques et find_tools sont présents, comportement inchangé', () => {
        const names = toolRegistry.map((t) => t.name);
        for (const n of ['create_space', 'search_messages', 'create_task', 'create_thread', 'list_documentation', 'read_documentation',
            'search_documentation', 'read_tasks', 'get_task', 'list_spaces', 'list_threads', 'list_members', 'update_task', 'complete_task',
            'delete_task', 'update_space', 'create_file', 'create_folder', 'request_image_upload', 'list_email_reports',
            'create_email_report', 'ask_question', 'find_tools']) expect(names).toContain(n);
        expect(getToolSpec('create_task')?.category).toBe('server');
        expect(getToolSpec('delete_account')).toBeUndefined();
    });

    test('chaque outil déclare un domaine, un risque et une politique cohérents', () => {
        for (const t of toolRegistry) {
            expect(TOOL_DOMAINS).toContain(t.domain);
            if (t.interactive) { expect(t.defaultPolicy).toBe('interactive'); continue; }
            if (isSensitiveRisk(t.risk)) expect(t.defaultPolicy).toBe('ask');
            if (t.risk === 'R0') { expect(t.mutating).toBe(false); expect(t.defaultPolicy).toBe('auto'); }
            if (t.risk === 'R1' || t.risk === 'R2' || isSensitiveRisk(t.risk)) { expect(t.mutating).toBe(true); expect(t.defaultPolicy).toBe('ask'); }
            if (t.risk === 'R2p') { expect(t.mutating).toBe(true); expect(t.defaultPolicy).toBe('auto'); }
        }
    });

    test('sensibles existants : suppression de tâche et rapport e-mail', () => {
        expect(buildToolManifest(toolRegistry).filter((e) => e.sensitive).map((e) => e.name).sort()).toEqual(['create_email_report', 'delete_task']);
    });
});

describe('manifeste', () => {
    test('généré sans erreur (z.toJSONSchema), outils exclus retirés', () => {
        const entries = buildToolManifest([...toolRegistry, { ...heavy, name: 'delete_org' }]);
        expect(entries.length).toBe(toolRegistry.length);
        expect(entries.find((e) => e.name === 'delete_org')).toBeUndefined();
        expect(entries.every((e) => typeof e.parameters === 'object')).toBe(true);
    });

    test('version stable, indépendante de l’ordre, filtres domain et core', () => {
        const full = buildVersionedManifest(toolRegistry);
        expect(full.version).toMatch(/^[0-9a-f]{64}$/);
        expect(buildVersionedManifest([...toolRegistry].reverse()).version).toBe(full.version);
        const tasks = buildVersionedManifest(toolRegistry, { domain: 'tasks' });
        expect(tasks.version).toBe(full.version);
        expect(tasks.tools.length).toBeGreaterThan(0);
        expect(tasks.tools.every((e) => e.domain === 'tasks')).toBe(true);
        const core = buildVersionedManifest(toolRegistry, { core: true });
        expect(core.tools.length).toBeGreaterThan(0);
        expect(core.tools.every((e) => e.core)).toBe(true);
        expect(manifestVersion(buildToolManifest(toolRegistry.slice(1)))).not.toBe(full.version);
    });
});

describe('find_tools', () => {
    test('cherche par mots-clés et par domaine, avec schémas', () => {
        const r = findTools({ query: 'supprimer une tâche' });
        expect(r.tools[0]?.name).toBe('delete_task');
        expect(r.tools[0]?.parameters).toBeDefined();
        expect(r.tools[0]?.note).toContain('propose_actions');
        expect(findTools({ domain: 'reports' }).tools.map((t) => t.name).sort()).toEqual(['create_email_report', 'list_email_reports']);
        expect(findTools({ query: 'zzzzinconnu' }).tools).toEqual([]);
    });

    test('plafond de 20 résultats', () => {
        const many: ToolSpec[] = Array.from({ length: 40 }, (_, i) => ({ ...personal, name: `tool_${i}`, keywords: ['commun'] }));
        expect(findTools({ query: 'commun' }, many).tools.length).toBe(20);
        expect(findTools({ query: 'commun', limit: 5 }, many).tools.length).toBe(5);
    });

    test('un outil exclu n’est jamais rendu (PC87), ni dans le manifeste, ni dans find_tools', () => {
        expect(EXCLUDED_TOOL_NAMES.length).toBeGreaterThanOrEqual(18);
        const withExcluded: ToolSpec[] = [...toolRegistry, ...EXCLUDED_TOOL_NAMES.map((name) => ({ ...personal, name, keywords: ['secret'] }))];
        expect(findTools({ query: 'secret' }, withExcluded).tools).toEqual([]);
        expect(findTools({}, withExcluded).tools.some((t) => EXCLUDED_TOOL_NAMES.includes(t.name))).toBe(false);
    });

    test('find_tools est exécutable côté serveur', async () => {
        const spec = getToolSpec('find_tools')!;
        const res = await spec.execute!({ orgId: 'o', userId: 'u', args: { query: 'rapport' } });
        expect(res.ok).toBe(true);
    });
});

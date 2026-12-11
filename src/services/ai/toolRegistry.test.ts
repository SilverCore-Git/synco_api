import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { registryProblems, toolRegistry, getToolSpec } from './toolRegistry.js';
import { buildToolManifest, buildVersionedManifest, manifestVersion } from './toolManifest.js';
import { findTools } from './toolSearch.js';
import { EXCLUDED_TOOL_NAMES, TOOL_DOMAINS, isHiddenFromRuntime, isSensitiveRisk, shouldAutoExecute, type ToolSpec } from './toolSpec.js';

const base = { description: 'd', parameters: z.object({}), category: 'server' as const, domain: 'tasks' as const, keywords: [], core: false, runtime: 'yes' as const, thirdPartyText: false };
const personal: ToolSpec = { ...base, name: 'mark_thread_read', risk: 'R2p', mutating: true, defaultPolicy: 'auto' };

describe('registre des outils', () => {
    test('noms uniques et aucun outil exclu', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        const dup = [...toolRegistry, toolRegistry[0]!];
        expect(registryProblems(dup).join()).toContain('en double');
        expect(registryProblems([{ ...toolRegistry[0]!, name: 'delete_account' }], ['delete_account']).join()).toContain('exclu');
    });

    test('sensible en auto refusé au chargement, sauf exception explicite de la liste fermée (12 §4.1)', () => {
        const sensitiveAuto = { ...toolRegistry[0]!, name: 'remove_member', risk: 'R3' as const, mutating: true, defaultPolicy: 'auto' as const };
        expect(registryProblems([sensitiveAuto]).join()).toContain('sensible en auto');
        const web = { ...sensitiveAuto, name: 'web_fetch', risk: 'R4' as const, sensitiveAutoAllowed: true };
        expect(registryProblems([web])).toEqual([]);
        expect(registryProblems([{ ...web, name: 'autre_outil' }]).join()).toContain('liste fermée');
    });

    test('EX-13 : tout le domaine MP est device_only', () => {
        const dm = { ...toolRegistry[0]!, name: 'read_dm', runtime: 'yes' as const };
        expect(registryProblems([dm]).join()).toContain('EX-13');
        expect(registryProblems([{ ...dm, runtime: 'device_only' as const }])).toEqual([]);
        expect(registryProblems([{ ...dm, name: 'list_recent_dms' }]).join()).toContain('EX-13');
        expect(registryProblems([{ ...dm, name: 'read_thread_messages' }])).toEqual([]);
        expect(isHiddenFromRuntime({ runtime: 'device_only' })).toBe(true);
        expect(isHiddenFromRuntime({ runtime: 'device_only', interactive: true })).toBe(false);
    });

    test('un outil qui rend du texte de tiers sans untrusted fait échouer le chargement (I1)', () => {
        const t = { ...toolRegistry[0]!, thirdPartyText: true, untrusted: undefined };
        expect(registryProblems([t]).join()).toContain('untrusted');
        expect(registryProblems([{ ...t, untrusted: 'task' }])).toEqual([]);
        const byName = (n: string) => getToolSpec(n)?.untrusted;
        for (const n of ['search_messages', 'read_tasks', 'get_task', 'list_threads', 'list_spaces', 'list_members']) expect(byName(n)).toBeTruthy();
        for (const tool of toolRegistry) expect(tool.thirdPartyText && !tool.untrusted).toBe(false);
    });

    test('aucun outil exclu : le catalogue n’en nomme aucun (liste vide)', () => {
        expect(EXCLUDED_TOOL_NAMES).toEqual([]);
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
            // `mayMutate` (15 §2.2, `spawn_subagent` seul) : `auto` interne, non mutant au sens du plan, propre au runtime.
            if (t.mayMutate) {
                expect(t.name).toBe('spawn_subagent');
                expect(t.mutating).toBe(false);
                expect(t.defaultPolicy).toBe('auto');
                expect(t.regimes).toEqual(['runtime']);
                continue;
            }
            // Seule exception (12 §4.1, PC96) : web_search / web_fetch, sensibles mais auto, en liste fermée.
            if (isSensitiveRisk(t.risk) && !t.sensitiveAutoAllowed) expect(t.defaultPolicy).toBe('ask');
            if (t.sensitiveAutoAllowed) expect(['web_search', 'web_fetch']).toContain(t.name);
            if (t.risk === 'R0') { expect(t.mutating).toBe(false); expect(t.defaultPolicy).toBe('auto'); }
            if (t.risk === 'R1' || t.risk === 'R2' || (isSensitiveRisk(t.risk) && !t.sensitiveAutoAllowed)) { expect(t.mutating).toBe(true); expect(t.defaultPolicy).toBe('ask'); }
            if (t.risk === 'R2p') { expect(t.mutating).toBe(true); expect(t.defaultPolicy).toBe('auto'); }
        }
    });

    test('sensibles existants : suppression de tâche et rapport e-mail ; toute suppression non personnelle est sensible', () => {
        // Sous-ensemble et non liste exacte : chaque lot L15 ajoute ses propres outils sensibles.
        const entries = buildToolManifest(toolRegistry);
        const sensitive = entries.filter((e) => e.sensitive).map((e) => e.name);
        expect(sensitive).toEqual(expect.arrayContaining(['create_email_report', 'delete_task']));
        // Toute suppression est sensible, sauf un geste personnel (R2p, PC89 : ex. son propre rappel).
        for (const t of toolRegistry) if (t.name.startsWith('delete_') && t.risk !== 'R2p') expect(isSensitiveRisk(t.risk)).toBe(true);
    });
});

describe('manifeste', () => {
    test('généré sans erreur (z.toJSONSchema), outils exclus retirés', () => {
        const entries = buildToolManifest(toolRegistry);
        expect(entries.length).toBe(toolRegistry.length);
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
        const r = findTools({ query: 'supprimer une tâche' }, undefined, { runtime: true });
        expect(r.tools[0]?.name).toBe('delete_task');
        expect(r.tools[0]?.parameters).toBeDefined();
        expect(r.tools[0]?.note).toContain('propose_actions');
        // Hors runtime, pas de propose_actions : l'outil s'appelle, la confirmation suit.
        expect(findTools({ query: 'supprimer une tâche' }).tools[0]?.note).toBeUndefined();
        // Sous-ensemble : chaque lot L15 ajoute des outils à son domaine.
        const reports = findTools({ domain: 'reports' }).tools;
        expect(reports.map((t) => t.name)).toEqual(expect.arrayContaining(['create_email_report', 'list_email_reports']));
        expect(reports.every((t) => getToolSpec(t.name)?.domain === 'reports')).toBe(true);
        expect(findTools({ query: 'zzzzinconnu' }).tools).toEqual([]);
        // Mauvais domaine deviné par le modèle (webhooks rangés dans `reports`) : la recherche s'élargit et le dit.
        const guessed = findTools({ query: 'webhook', domain: 'support' });
        expect(guessed.tools.map((t) => t.name)).toContain('create_webhook');
        expect(guessed.note).toContain('support');
        // Domaine juste : pas d'élargissement ; sans mots-clés, le domaine reste un filtre strict.
        expect(findTools({ query: 'webhook', domain: 'reports' }).note).toBeUndefined();
        expect(findTools({ domain: 'support' }).tools.every((t) => getToolSpec(t.name)?.domain === 'support')).toBe(true);
    });

    test('plafond de 20 résultats', () => {
        const many: ToolSpec[] = Array.from({ length: 40 }, (_, i) => ({ ...personal, name: `tool_${i}`, keywords: ['commun'] }));
        expect(findTools({ query: 'commun' }, many).tools.length).toBe(20);
        expect(findTools({ query: 'commun', limit: 5 }, many).tools.length).toBe(5);
    });

    test('un outil exclu n’est jamais rendu (PC87), ni dans le manifeste, ni dans find_tools', () => {
        const excluded = ['delete_account', 'regenerate_webhook_secret'];
        const withExcluded: ToolSpec[] = [...toolRegistry, ...excluded.map((name) => ({ ...personal, name, keywords: ['secret'] }))];
        expect(registryProblems(withExcluded, excluded).length).toBe(2);
        expect(buildToolManifest(withExcluded, excluded).some((e) => excluded.includes(e.name))).toBe(false);
        // De vrais outils peuvent parler de « secret » (webhooks) : seuls les exclus doivent être absents.
        expect(findTools({ query: 'secret' }, withExcluded, { excluded }).tools.some((t) => excluded.includes(t.name))).toBe(false);
    });

    test('find_tools respecte deny de l’org et device_only du runtime (M5)', () => {
        const denied = new Set(['delete_task']);
        expect(findTools({ query: 'supprimer tâche' }, undefined, { denied }).tools.map((t) => t.name)).not.toContain('delete_task');
        expect(findTools({ query: 'dossier' }).tools.map((t) => t.name)).toContain('create_folder');
        expect(findTools({ query: 'dossier' }, undefined, { runtime: true }).tools.map((t) => t.name)).not.toContain('create_folder');
    });

    test('manifeste du runtime : sans device_only, interactifs gardés, versionné (M6)', () => {
        const rt = buildVersionedManifest(toolRegistry, { forRuntime: true });
        const names = rt.tools.map((t) => t.name);
        expect(names).not.toContain('create_file');
        expect(names).not.toContain('list_documentation');
        expect(names).toContain('request_image_upload');
        expect(names).toContain('create_task');
    });

    test('find_tools est exécutable côté serveur', async () => {
        const spec = getToolSpec('find_tools')!;
        const res = await spec.execute!({ orgId: 'o', userId: 'u', args: { query: 'rapport' } });
        expect(res.ok).toBe(true);
    });
});

describe('exécution directe ou confirmation (I4)', () => {
    test('un sensible mutant demande confirmation même avec defaultPolicy auto', () => {
        expect(shouldAutoExecute({ mutating: true, risk: 'R3', defaultPolicy: 'auto' })).toBe(false);
        expect(shouldAutoExecute({ mutating: true, risk: 'RP', defaultPolicy: 'auto' })).toBe(false);
        expect(shouldAutoExecute({ mutating: true, risk: 'R4', defaultPolicy: 'ask' })).toBe(false);
    });
    test('exception explicite, geste personnel et lecture s’exécutent directement', () => {
        expect(shouldAutoExecute({ mutating: true, risk: 'R4', defaultPolicy: 'auto', sensitiveAutoAllowed: true })).toBe(true);
        expect(shouldAutoExecute({ mutating: true, risk: 'R2p', defaultPolicy: 'auto' })).toBe(true);
        expect(shouldAutoExecute({ mutating: false, risk: 'R0', defaultPolicy: 'auto' })).toBe(true);
        expect(shouldAutoExecute({ mutating: true, risk: 'R1', defaultPolicy: 'ask' })).toBe(false);
    });
});

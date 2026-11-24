import { describe, expect, test } from 'bun:test';
import { tasksTools } from './tasks.js';
import { registryProblems, toolRegistry } from '../toolRegistry.js';
import { buildToolManifest } from '../toolManifest.js';
import { shouldAutoExecute } from '../toolSpec.js';

const byName = (n: string) => tasksTools.find(t => t.name === n)!;

describe('catalogue du domaine Tâches (L14 §3.3)', () => {
    const table: Array<[string, string, string]> = [
        ['create_task', 'R1', 'ask'], ['update_task', 'R2', 'ask'], ['complete_task', 'R2', 'ask'], ['delete_task', 'R3', 'ask'],
        ['read_tasks', 'R0', 'auto'], ['get_task', 'R0', 'auto'], ['list_task_lists', 'R0', 'auto'], ['list_archived_tasks', 'R0', 'auto'],
        ['reorder_my_tasks', 'R2p', 'auto'],
        ['create_task_list', 'R1', 'ask'], ['update_task_list', 'R2', 'ask'], ['delete_task_list', 'R3', 'ask'],
        ['list_task_tags', 'R0', 'auto'], ['create_task_tag', 'R1', 'ask'], ['update_task_tag', 'R2', 'ask'], ['delete_task_tag', 'R3', 'ask'],
        ['attach_file_to_task', 'R4', 'ask'], ['detach_file_from_task', 'R2', 'ask'],
    ];

    test('risque et politique de chaque outil', () => {
        expect(tasksTools.map(t => t.name).sort()).toEqual(table.map(r => r[0]).sort());
        for (const [name, risk, policy] of table) {
            expect([name, byName(name).risk, byName(name).defaultPolicy]).toEqual([name, risk, policy]);
            expect(byName(name).domain).toBe('tasks');
        }
    });

    test('suppressions : jamais exécutées sans plan ; geste personnel R2p exécuté directement', () => {
        for (const n of ['delete_task', 'delete_task_list', 'delete_task_tag', 'attach_file_to_task']) expect(shouldAutoExecute(byName(n))).toBe(false);
        expect(shouldAutoExecute(byName('reorder_my_tasks'))).toBe(true);
        expect(byName('reorder_my_tasks').mutating).toBe(true);
        for (const n of ['create_task', 'update_task', 'create_task_list', 'attach_file_to_task']) expect(shouldAutoExecute(byName(n))).toBe(false);
    });

    test('sensibles : suppressions et pièce jointe (fuite de métadonnées de fichier)', () => {
        const manifest = buildToolManifest(tasksTools);
        expect(manifest.filter(m => m.sensitive).map(m => m.name).sort()).toEqual(['attach_file_to_task', 'delete_task', 'delete_task_list', 'delete_task_tag']);
    });

    test('texte de tiers : tout résultat qui en contient est enveloppé', () => {
        for (const n of ['create_task', 'create_task_list', 'read_tasks', 'get_task', 'list_task_lists', 'list_archived_tasks', 'list_task_tags', 'update_task', 'update_task_list']) {
            expect(byName(n).thirdPartyText).toBe(true);
            expect(byName(n).untrusted).toBeTruthy();
        }
    });

    test('le registre complet est valide et le manifeste se génère (JSON Schema de chaque outil)', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        const manifest = buildToolManifest(tasksTools);
        expect(manifest.length).toBe(tasksTools.length);
        const del = manifest.find(m => m.name === 'delete_task_list');
        expect(del?.sensitive).toBe(true);
        expect(manifest.find(m => m.name === 'reorder_my_tasks')?.sensitive).toBe(false);
    });

    test('paramètres : bornes des identifiants et des listes', () => {
        expect(byName('create_task').parameters.safeParse({ title: 'a', tagIds: Array(21).fill('t') }).success).toBe(false);
        expect(byName('reorder_my_tasks').parameters.safeParse({ order: Array(501).fill('t') }).success).toBe(false);
        expect(byName('create_task_tag').parameters.safeParse({ name: 'a', color: 'rouge' }).success).toBe(false);
        expect(byName('delete_task').parameters.safeParse({ taskId: '' }).success).toBe(false);
    });
});

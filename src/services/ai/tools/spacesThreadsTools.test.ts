import { describe, expect, test } from 'bun:test';
import { registryProblems, toolRegistry, getToolSpec } from '../toolRegistry.js';
import { buildToolManifest } from '../toolManifest.js';
import { truncateStats } from './spaces.js';
import { isHiddenFromRuntime, isSensitiveRisk, requiresConfirmation } from '../toolSpec.js';

// Risque et politique des outils des domaines `spaces` et `threads` (catalogue L14 §3.5 et §3.6, lot L15c).
const EXPECTED: Record<string, [risk: string, policy: 'auto' | 'ask']> = {
    get_space: ['R0', 'auto'], remove_space_members: ['RP', 'ask'], leave_space: ['R3', 'ask'], delete_space: ['R3', 'ask'], get_stats: ['R0', 'auto'],
    list_categories: ['R0', 'auto'], update_category: ['R2', 'ask'], delete_category: ['R4', 'ask'],
    get_thread: ['R0', 'auto'], update_thread: ['R2', 'ask'], remove_thread_members: ['RP', 'ask'], delete_thread: ['R3', 'ask'],
    create_thread_invite: ['R4', 'ask'], list_thread_invites: ['R0', 'auto'], revoke_thread_invite: ['R3', 'ask'],
    get_item_access: ['R0', 'auto'], set_item_access: ['RP', 'ask'],
};

describe('get_stats : listes tronquées', () => {
    test('les membres au-delà de 20 sont coupés et signalés', () => {
        const out = truncateStats({ kpis: { total: 1 }, members: Array.from({ length: 30 }, (_, i) => i), flow: [1, 2] }) as Record<string, unknown>;
        expect((out.members as number[]).length).toBe(20);
        expect(out.membersTruncated).toBe(true);
        expect(out.flow).toEqual([1, 2]);
        expect(out.flowTruncated).toBeUndefined();
    });
});

describe('get_stats : toutes les pages de Paramètres › Statistiques', () => {
    const params = () => getToolSpec('get_stats')!.parameters;

    test('chaque page est un kind accepté, l\'ancien appel reste valide', () => {
        for (const kind of ['scopes', 'overview', 'tasks', 'files', 'messages', 'agenda', 'ai', 'whiteboards']) {
            expect(params().safeParse({ kind }).success, kind).toBe(true);
        }
        expect(params().safeParse({ scope: 'space', spaceId: 's1', kind: 'tasks', from: '2026-01-01T00:00:00Z' }).success).toBe(true);
        expect(params().safeParse({ kind: 'messages', memberIds: ['u1'], timezone: 'Europe/Paris' }).success).toBe(true);
        expect(params().safeParse({ kind: 'secrets' }).success).toBe(false);
        expect(params().safeParse({ kind: 'messages', memberIds: [] }).success).toBe(false);
    });

    test('refus sans accès à la base : espace sans identifiant, page propre à l\'organisation', async () => {
        const { getStats } = await import('../../statsService.js');
        const status = (r: Awaited<ReturnType<typeof getStats>>) => (r.ok ? 0 : r.status);
        expect(status(await getStats('u', 'o', { scope: 'space', kind: 'messages' }))).toBe(400);
        expect(status(await getStats('u', 'o', { spaceId: 's', kind: 'ai' }))).toBe(400);
        expect(status(await getStats('u', 'o', { scope: 'space', spaceId: 's', kind: 'whiteboards' }))).toBe(400);
    });
});

// `add_thread_members` (kind `thread.add_members`, 12 §4.2 ; catalogue L14 §3.6) : outil client, RP, `ask!`.
describe('add_thread_members', () => {
    const spec = () => getToolSpec('add_thread_members')!;

    test('déclaré : client, RP, ask, sensible, exécutable par le worker', () => {
        expect(spec()).toBeDefined();
        expect(spec().category).toBe('client');
        expect(spec().risk).toBe('RP');
        expect(spec().defaultPolicy).toBe('ask');
        expect(spec().mutating).toBe(true);
        expect(spec().domain).toBe('threads');
        expect(spec().runtime).toBe('yes');
        expect(isSensitiveRisk(spec().risk)).toBe(true);
        // PC86 : jamais `auto`, aucune exception explicite.
        expect(requiresConfirmation(spec())).toBe(true);
        expect(isHiddenFromRuntime(spec())).toBe(false);
        expect(registryProblems(toolRegistry)).toEqual([]);
    });

    test('proposé au modèle par le manifeste', () => {
        const entry = buildToolManifest(toolRegistry).find((t) => t.name === 'add_thread_members');
        expect(entry).toBeDefined();
        expect(entry!.category).toBe('client');
    });

    test('paramètres : 1 à 100 identifiants, rien d\'autre exigé', () => {
        const p = spec().parameters;
        expect(p.safeParse({ threadId: 't1', userIds: ['u1'] }).success).toBe(true);
        expect(p.safeParse({ threadId: 't1', userIds: Array.from({ length: 100 }, (_, i) => `u${i}`) }).success).toBe(true);
        expect(p.safeParse({ threadId: 't1', userIds: [] }).success).toBe(false);
        expect(p.safeParse({ threadId: 't1', userIds: Array.from({ length: 101 }, (_, i) => `u${i}`) }).success).toBe(false);
        expect(p.safeParse({ userIds: ['u1'] }).success).toBe(false);
    });

    test('paramètres : un identifiant en double est refusé', () => {
        const p = spec().parameters;
        expect(p.safeParse({ threadId: 't1', userIds: ['u1', 'u2'] }).success).toBe(true);
        expect(p.safeParse({ threadId: 't1', userIds: ['u1', 'u2', 'u1'] }).success).toBe(false);
    });
});

describe('outils espaces et salons : métadonnées', () => {
    test('risque, politique et sensibilité conformes au catalogue', () => {
        for (const [name, [risk, policy]] of Object.entries(EXPECTED)) {
            const spec = getToolSpec(name);
            expect(spec, name).toBeDefined();
            expect(spec!.risk as string, name).toBe(risk);
            expect(spec!.defaultPolicy, name).toBe(policy);
            expect(spec!.mutating, name).toBe(risk !== 'R0');
            expect(spec!.category as string, name).toBe('server');
            // PC86 : un geste lourd est permis mais sensible, donc jamais auto.
            if (isSensitiveRisk(spec!.risk)) expect(spec!.defaultPolicy, name).toBe('ask');
        }
    });

    test('le registre et le manifeste se chargent sans erreur, les lectures de texte de tiers sont enveloppées', () => {
        expect(registryProblems(toolRegistry)).toEqual([]);
        const manifest = buildToolManifest(toolRegistry);
        for (const name of Object.keys(EXPECTED)) expect(manifest.some((t) => t.name === name), name).toBe(true);
        for (const name of ['get_space', 'update_space', 'get_thread', 'update_thread', 'remove_thread_members', 'list_categories', 'get_stats']) expect(getToolSpec(name)!.untrusted, name).toBeTruthy();
    });

    test('aucun outil exclu (rejoindre par code EX-12, clés EX-1) n\'est exposé', () => {
        for (const name of ['join_thread_invite', 'get_thread_invite', 'bootstrap_thread_e2ee', 'get_thread_access']) expect(getToolSpec(name)).toBeUndefined();
    });
});

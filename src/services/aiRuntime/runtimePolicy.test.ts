import { describe, expect, test } from 'bun:test';
import {
    DEFAULT_ORG_RUNTIME_LIMITS,
    DISABLED_ORG_RUNTIME_POLICY,
    isRuntimeAllowedForUser,
    normalizeStoredRuntimePolicy,
    readOrgRuntimePolicy,
} from './runtimePolicy.js';

describe('politique runtime de l\'org (07 §6, 09)', () => {
    test('absente, nulle ou config v1 → désactivée', () => {
        expect(readOrgRuntimePolicy(undefined)).toEqual(DISABLED_ORG_RUNTIME_POLICY);
        expect(readOrgRuntimePolicy({ provider: 'openai', modelId: 'gpt-4o' })).toEqual(DISABLED_ORG_RUNTIME_POLICY);
        expect(readOrgRuntimePolicy({ providers: {}, runtime: null })).toEqual(DISABLED_ORG_RUNTIME_POLICY);
    });

    test('exemple de 07 §6', () => {
        const p = readOrgRuntimePolicy({ runtime: {
            enabled: true, members: 'all', memberIds: [], maxDelegationDays: 7,
            toolPolicy: { create_task: 'ask', delete_task: 'deny' },
            limits: { maxStepsPerTurn: 25, maxTokensPerConversation: 2000000 },
        } });
        expect(p).toEqual({ enabled: true, allowedMembers: 'all', maxDelegationDays: 7, toolPolicy: { create_task: 'ask', delete_task: 'deny' }, limits: DEFAULT_ORG_RUNTIME_LIMITS });
    });

    test('champs absents → défauts de 09 ; enabled exige true', () => {
        expect(readOrgRuntimePolicy({ runtime: {} })).toEqual({ ...DISABLED_ORG_RUNTIME_POLICY, enabled: false });
        expect(readOrgRuntimePolicy({ runtime: { enabled: 'true' } }).enabled).toBe(false);
    });

    test('maxDelegationDays borné à [1 h, 30 j] (D4)', () => {
        expect(readOrgRuntimePolicy({ runtime: { maxDelegationDays: 0 } }).maxDelegationDays).toBe(1 / 24);
        expect(readOrgRuntimePolicy({ runtime: { maxDelegationDays: 90 } }).maxDelegationDays).toBe(30);
        expect(readOrgRuntimePolicy({ runtime: { maxDelegationDays: 0.5 } }).maxDelegationDays).toBe(0.5);
        expect(readOrgRuntimePolicy({ runtime: { maxDelegationDays: 'x' } }).maxDelegationDays).toBe(7);
    });

    test('plafonds : abaissables, jamais relevés (D6)', () => {
        const l = readOrgRuntimePolicy({ runtime: { limits: { maxStepsPerTurn: 10, maxTokensPerTurn: 9_999_999, maxTurnDurationSecs: 0, maxOutputTokensPerCall: 1.5 } } }).limits;
        expect(l.maxStepsPerTurn).toBe(10);
        expect(l.maxTokensPerTurn).toBe(DEFAULT_ORG_RUNTIME_LIMITS.maxTokensPerTurn);
        expect(l.maxTurnDurationSecs).toBe(DEFAULT_ORG_RUNTIME_LIMITS.maxTurnDurationSecs);
        expect(l.maxOutputTokensPerCall).toBe(DEFAULT_ORG_RUNTIME_LIMITS.maxOutputTokensPerCall);
    });

    test('maxSubagentsPerTurn (0 admis) et maxStrongTokensPerTurn servis ; absents : défauts 8 et 100 000 (15 §2.5, §6.8)', () => {
        expect(readOrgRuntimePolicy({ runtime: { limits: {} } }).limits).toMatchObject({ maxSubagentsPerTurn: 8, maxStrongTokensPerTurn: 100_000 });
        expect(readOrgRuntimePolicy({ runtime: { limits: { maxSubagentsPerTurn: 0, maxStrongTokensPerTurn: 20_000 } } }).limits).toMatchObject({ maxSubagentsPerTurn: 0, maxStrongTokensPerTurn: 20_000 });
        // Jamais relevés au-delà du défaut ; une valeur invalide retombe sur le défaut.
        expect(readOrgRuntimePolicy({ runtime: { limits: { maxSubagentsPerTurn: 50, maxStrongTokensPerTurn: 9_999_999 } } }).limits).toMatchObject({ maxSubagentsPerTurn: 8, maxStrongTokensPerTurn: 100_000 });
        expect(readOrgRuntimePolicy({ runtime: { limits: { maxSubagentsPerTurn: -1, maxStrongTokensPerTurn: 0 } } }).limits).toMatchObject({ maxSubagentsPerTurn: 8, maxStrongTokensPerTurn: 100_000 });
    });

    test('liste de membres : dédoublonnée, identifiants invalides retirés', () => {
        const p = readOrgRuntimePolicy({ runtime: { enabled: true, members: 'list', memberIds: ['u1', 'u1', 'a|b', 42, 'u2'] } });
        expect(p.allowedMembers).toEqual(['u1', 'u2']);
        expect(isRuntimeAllowedForUser(p, 'u1')).toBe(true);
        expect(isRuntimeAllowedForUser(p, 'u3')).toBe(false);
    });

    test('valeur de members inconnue → liste (jamais réélargie à tous)', () => {
        expect(readOrgRuntimePolicy({ runtime: { enabled: true, members: 'everyone' } }).allowedMembers).toEqual([]);
        expect(readOrgRuntimePolicy({ runtime: { enabled: true, memberIds: ['u1'] } }).allowedMembers).toEqual(['u1']);
        // Relecture M8 : members absent, memberIds corrompu → liste vide, jamais « tous ».
        for (const memberIds of [['a|b'], 'u1', { u1: true }, [42], null]) {
            expect({ memberIds, allowed: readOrgRuntimePolicy({ runtime: { enabled: true, memberIds } }).allowedMembers }).toEqual({ memberIds, allowed: [] });
        }
        expect(readOrgRuntimePolicy({ runtime: { enabled: true, memberIds: [] } }).allowedMembers).toBe('all');
        expect(readOrgRuntimePolicy({ runtime: { enabled: true } }).allowedMembers).toBe('all');
    });

    test('toolPolicy filtré', () => {
        expect(readOrgRuntimePolicy({ runtime: { toolPolicy: { ok_tool: 'auto', 'Bad-Name': 'ask', x: 'maybe' } } }).toolPolicy).toEqual({ ok_tool: 'auto' });
    });

    test('désactivée → personne n\'est autorisé', () => {
        expect(isRuntimeAllowedForUser(DISABLED_ORG_RUNTIME_POLICY, 'u1')).toBe(false);
    });

    test('forme stockée normalisée : members "all" vide memberIds', () => {
        expect(normalizeStoredRuntimePolicy({ enabled: true, members: 'all', memberIds: ['u1'] })?.memberIds).toEqual([]);
        expect(normalizeStoredRuntimePolicy('x')).toBeUndefined();
    });
});

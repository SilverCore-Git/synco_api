import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld, sre1 } from './conversationFixtures.js';
import type { ConversationDeps } from './conversationDeps.js';
import { readOrgRuntimePolicy } from './runtimePolicy.js';
import { onOrgAiStateChanged, onUserBanned } from './runtimePolicyEnforcement.js';
import { runAiRuntimeMaintenance } from './runtimeMaintenance.js';

// L03b, relecture M2 de L03 : l'état IA de l'org (bannissement, module IA, mode runtime, membres
// autorisés) révoque les délégations qu'il ne permet plus — sans base, avec la VRAIE lecture de la
// politique (runtimePolicy.ts, L02).

let fake: FakeDb;
let deps: ConversationDeps;
let recorded: Recorded;
const DAY = 86_400_000;

function delegate(id: string, userId: string, orgId: string, runtimeId: string): void {
    fake.seed('aiRuntimeDelegation', {
        id, userId, orgId, runtimeId, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
        wrap: `srd1.${id}.x`, mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${userId}:${runtimeId}`,
    });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: id, kind: 'thread', ref: W.T1, version: 1, ciphertext: sre1(id), writtenBy: 'client' });
}

const org = (id: string) => fake.rows('organization').find((o) => o.id === id)!;
const modules = (id: string) => org(id).activeModules as Record<string, unknown>;
const runtimePolicy = (runtime: Record<string, unknown>) => ({ ai: true, aiConfig: { runtime } });
const deleg = (id: string) => fake.rows('aiRuntimeDelegation').find((d) => d.id === id)!;
const statusOf = (...ids: string[]) => ids.map((id) => [id, deleg(id).status, deleg(id).revokedReason ?? null]);

beforeEach(() => {
    fake = new FakeDb();
    seedWorld(fake);
    const t = makeTestDeps(fake);
    // Politique réellement lue depuis activeModules.aiConfig (et non la politique fixe des tests de L03).
    deps = { ...t.deps, readPolicy: async (aiConfig) => readOrgRuntimePolicy(aiConfig) };
    recorded = t.recorded;
    org(W.O1).activeModules = runtimePolicy({ enabled: true, members: 'all' });
    org(W.O2).activeModules = runtimePolicy({ enabled: true, members: 'all' });
    delegate('d-a', W.A, W.O1, W.R1);
    delegate('d-b', W.B, W.O1, W.R1);
    delegate('d-a2', W.A, W.O2, W.R2);
    fake.seed('aiChatSession', { id: 's-b', userId: W.B, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', leaseEpoch: 4 });
    fake.seed('aiSessionAuthorization', {
        id: 'auth-b', sessionId: 's-b', activeSessionId: 's-b', userId: W.B, orgId: W.O1, runtimeId: W.R1, delegationId: 'd-b',
        expiresAt: new Date(fake.now().getTime() + DAY),
    });
});

describe('M2 : révocation à l’enregistrement de la configuration IA', () => {
    test('rien ne change tant que l’état le permet (idempotent)', async () => {
        await onOrgAiStateChanged(W.O1, deps);
        await onOrgAiStateChanged(W.O1, deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'active', null], ['d-b', 'active', null], ['d-a2', 'active', null]]);
        expect(recorded.notifications).toHaveLength(0);
    });

    test("membre retiré d'allowedMembers : SA délégation révoquée, conversation en local, runtime notifié ; les autres intactes", async () => {
        org(W.O1).activeModules = runtimePolicy({ enabled: true, members: 'list', memberIds: [W.A] });
        await onOrgAiStateChanged(W.O1, deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'active', null], ['d-b', 'revoked', 'member_not_allowed'], ['d-a2', 'active', null]]);
        expect(fake.rows('aiRuntimeDelegationEntry').some((e) => e.delegationId === 'd-b')).toBe(false);
        expect(fake.rows('aiSessionAuthorization')[0]).toMatchObject({ activeSessionId: null, revokedReason: 'delegation_revoked' });
        expect(fake.rows('aiChatSession').find((s) => s.id === 's-b')).toMatchObject({ regime: 'client', status: 'idle', leaseEpoch: 5 });
        expect(recorded.notifications.map((n) => n.event)).toEqual([
            { type: 'conversation.revoked', sessionId: 's-b', reason: 'delegation_revoked' },
            { type: 'delegation.revoked', userId: W.B, delegationId: 'd-b', reason: 'member_not_allowed' },
            { type: 'user.revoked', userId: W.B, until: Math.ceil(fake.now().getTime() / 1000) },
        ]);
    });

    test('liste vide (members: list) : toutes les délégations de l’org révoquées', async () => {
        org(W.O1).activeModules = runtimePolicy({ enabled: true, members: 'list', memberIds: [] });
        await onOrgAiStateChanged(W.O1, deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'revoked', 'member_not_allowed'], ['d-b', 'revoked', 'member_not_allowed'], ['d-a2', 'active', null]]);
    });

    test('mode runtime désactivé (enabled: false, ou sous-clé runtime absente) → runtime_disabled, cette org seulement', async () => {
        org(W.O1).activeModules = runtimePolicy({ enabled: false });
        await onOrgAiStateChanged(W.O1, deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'revoked', 'runtime_disabled'], ['d-b', 'revoked', 'runtime_disabled'], ['d-a2', 'active', null]]);
        org(W.O2).activeModules = { ai: true, aiConfig: { provider: 'openai' } };
        await onOrgAiStateChanged(W.O2, deps);
        expect(deleg('d-a2')).toMatchObject({ status: 'revoked', revokedReason: 'runtime_disabled' });
    });

    test('module IA coupé (activeModules.ai à faux, ou ai retiré des features) → ai_disabled', async () => {
        modules(W.O1).ai = false;
        await onOrgAiStateChanged(W.O1, deps);
        expect(statusOf('d-a', 'd-b')).toEqual([['d-a', 'revoked', 'ai_disabled'], ['d-b', 'revoked', 'ai_disabled']]);
        org(W.O2).features = ['todo'];
        await onOrgAiStateChanged(W.O2, deps);
        expect(deleg('d-a2')).toMatchObject({ status: 'revoked', revokedReason: 'ai_disabled' });
    });
});

describe('M2 : bannissement de l’org', () => {
    test('org bannie → toutes ses délégations révoquées (org_banned), l’autre org intacte', async () => {
        org(W.O1).bannedAt = fake.now();
        await onOrgAiStateChanged(W.O1, deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'revoked', 'org_banned'], ['d-b', 'revoked', 'org_banned'], ['d-a2', 'active', null]]);
        expect(fake.rows('aiChatSession').find((s) => s.id === 's-b')!.regime).toBe('client');
        // Levée du bannissement : rien n'est restauré (les membres redéposent une délégation).
        org(W.O1).bannedAt = null;
        await onOrgAiStateChanged(W.O1, deps);
        expect(deleg('d-a').status).toBe('revoked');
    });
});

describe('M2 : filet de la maintenance (écriture hors des routes, autre instance)', () => {
    test('la passe périodique applique la même règle à toutes les orgs', async () => {
        org(W.O1).activeModules = runtimePolicy({ enabled: true, members: 'list', memberIds: [W.B] });
        org(W.O2).bannedAt = fake.now();
        await runAiRuntimeMaintenance(deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'revoked', 'member_not_allowed'], ['d-b', 'active', null], ['d-a2', 'revoked', 'org_banned']]);
    });

    test('une erreur sur une org ne bloque ni l’appelant ni les autres orgs', async () => {
        const failing: ConversationDeps = { ...deps, readPolicy: async () => { throw new Error('boom'); } };
        await onOrgAiStateChanged(W.O1, failing);
        expect(deleg('d-a').status).toBe('active');
        org(W.O2).bannedAt = fake.now();
        await runAiRuntimeMaintenance(failing);
        expect(deleg('d-a2')).toMatchObject({ status: 'revoked', revokedReason: 'org_banned' });
    });
});

describe('Q17 = C : bannissement d’un UTILISATEUR de la plateforme (L03c)', () => {
    const user = (id: string) => fake.rows('user').find((u) => u.id === id)!;

    test('toutes ses délégations, dans toutes ses orgs, révoquées (user_banned) ; les autres intactes', async () => {
        user(W.B).bannedAt = fake.now();
        await onUserBanned(W.B, deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'active', null], ['d-b', 'revoked', 'user_banned'], ['d-a2', 'active', null]]);
        expect(fake.rows('aiRuntimeDelegationEntry').some((e) => e.delegationId === 'd-b')).toBe(false);
        expect(fake.rows('aiChatSession').find((s) => s.id === 's-b')).toMatchObject({ regime: 'client', status: 'idle' });
        expect(recorded.notifications.map((n) => n.event)).toContainEqual({ type: 'delegation.revoked', userId: W.B, delegationId: 'd-b', reason: 'user_banned' });
        user(W.A).bannedAt = fake.now();
        await onUserBanned(W.A, deps);
        expect(statusOf('d-a', 'd-a2')).toEqual([['d-a', 'revoked', 'user_banned'], ['d-a2', 'revoked', 'user_banned']]);
    });

    test('appel sans bannissement en base (levée entre-temps, appel erroné) : rien n’est révoqué', async () => {
        await onUserBanned(W.B, deps);
        expect(deleg('d-b').status).toBe('active');
    });

    test('filet de la maintenance : utilisateur banni hors de la route (script, autre instance)', async () => {
        user(W.A).bannedAt = fake.now();
        await runAiRuntimeMaintenance(deps);
        expect(statusOf('d-a', 'd-b', 'd-a2')).toEqual([['d-a', 'revoked', 'user_banned'], ['d-b', 'active', null], ['d-a2', 'revoked', 'user_banned']]);
    });

    test('une erreur de la passe immédiate ne remonte jamais à la route de bannissement', async () => {
        const failing: ConversationDeps = { ...deps, db: async () => { throw new Error('boom'); } };
        user(W.A).bannedAt = fake.now();
        await onUserBanned(W.A, failing);
        expect(deleg('d-a').status).toBe('active');
    });
});

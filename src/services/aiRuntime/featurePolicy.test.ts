import { beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from './conversationTestkit.js';
import { makeTestDeps, type Recorded } from './conversationTestApp.js';
import { W, seedWorld } from './conversationFixtures.js';
import { makeCtx, type ServiceCtx } from './conversationResult.js';
import type { ConversationDeps } from './conversationDeps.js';
import { isFeatureAllowed, isRuntimeModeAllowed } from './featurePolicy.js';
import { AUTONOMY_WARNING_VERSION } from './featurePolicyContract.js';
import { addMembers, listMembers, myFeatures, optIn, optOut, removeMembers, setMode } from './featurePolicyService.js';
import { enforceOrgRuntimePolicy, sweepOrphanAuthorizations, sweepPolicyViolations, depositDelegation, type DelegationDeposit } from './delegationService.js';
import { FEATURE_POLICY_EVENT_RETENTION_MS, failTimedOutWaits, purgeOldFeaturePolicyEvents } from './runtimeMaintenance.js';
import { depositBody } from './conversationFixtures.js';
import { readOrgRuntimePolicy } from './runtimePolicy.js';
import { checkSessionAuthorization } from './runtimeAuth.js';

// Politiques d'org des fonctionnalités IA (12 §11, L03h), sur la base en mémoire (les tables n'existent pas encore en base).

let fake: FakeDb;
let deps: ConversationDeps;
let recorded: Recorded;
let ctx: ServiceCtx;
const DAY = 86_400_000;
const U = { C: 'user-c2', D: 'user-d', E: 'user-e' } as const;

const org = (id: string) => fake.rows('organization').find((o) => o.id === id)!;
const aiConfig = (runtime: Record<string, unknown>) => ({ ai: true, aiConfig: { runtime } });

async function boot() {
    const t = makeTestDeps(fake, { realFeaturePolicy: true });
    deps = t.deps;
    recorded = t.recorded;
    ctx = await makeCtx(deps);
}

/** Délégation active de `user` vers R1 dans O1 ; `auto` = mandat v2 `auto`. */
function delegate(id: string, userId: string, mode: 'auto' | 'plan' = 'auto', orgId: string = W.O1, runtimeId: string = W.R1) {
    fake.seed('aiRuntimeDelegation', {
        id, runtimeId, orgId, userId, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + 7 * DAY),
        wrap: 'w', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${userId}:${runtimeId}`,
        mandateVersion: mode === 'auto' ? 2 : 1, mode,
    });
    fake.seed('aiRuntimeDelegationEntry', { delegationId: id, kind: 'thread', ref: W.T1, version: 1, ciphertext: 'c', writtenBy: 'client' });
}

function conversation(id: string, userId: string, delegationId: string, status: string, orgId: string = W.O1) {
    fake.seed('aiChatSession', { id, userId, orgId, regime: 'runtime', runtimeId: W.R1, status, statusChangedAt: fake.now() });
    fake.seed('aiSessionAuthorization', {
        id: `auth-${id}`, sessionId: id, activeSessionId: id, userId, orgId, runtimeId: W.R1, delegationId,
        expiresAt: new Date(fake.now().getTime() + DAY),
    });
}

const deposit = (id: string, extra: Record<string, unknown> = {}) => ({ ...depositBody(fake, id, []), ...extra }) as DelegationDeposit;
const optInRow = (userId: string, version = AUTONOMY_WARNING_VERSION, orgId: string = W.O1) =>
    fake.seed('aiFeatureOptIn', { orgId, userId, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: version });
const policyRow = (feature: string, mode: string, orgId: string = W.O1) => fake.seed('aiFeaturePolicy', { orgId, feature, mode, updatedBy: W.A });
const listed = (feature: string, ...userIds: string[]) => userIds.forEach((userId) => fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature, userId }));
const statusOf = (id: string) => fake.rows('aiRuntimeDelegation').find((d) => d.id === id);
const session = (id: string) => fake.rows('aiChatSession').find((s) => s.id === id)!;

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    for (const id of Object.values(U)) {
        fake.seed('user', { id, name: `Nom ${id}`, pseudo: null });
        fake.seed('orgMember', { organizationId: W.O1, userId: id, role: 'MEMBER' });
    }
    await boot();
});

describe('isFeatureAllowed : défauts et lignes (12 §11.1, §11.2)', () => {
    test('autonomous_mode sans ligne : none pour tous, propriétaire compris (PC39)', async () => {
        for (const u of [W.A, W.B]) expect(await isFeatureAllowed(fake.asDb(), W.O1, u, 'autonomous_mode')).toEqual({ allowed: false, enabled: false });
    });

    test('tool_auto_accept sans ligne : all ; fonctionnalités réservées : jamais', async () => {
        expect(await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'tool_auto_accept')).toEqual({ allowed: true, enabled: true });
        for (const f of ['runtime_transcription', 'rich_push'] as const) {
            policyRow(f, 'all');
            expect(await isFeatureAllowed(fake.asDb(), W.O1, W.B, f)).toEqual({ allowed: false, enabled: false });
        }
    });

    test('autonomous_mode : all / list / none ; activé = opt-in à la version courante', async () => {
        policyRow('autonomous_mode', 'list');
        listed('autonomous_mode', W.B);
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'autonomous_mode')).allowed).toBe(true);
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'autonomous_mode')).allowed).toBe(false);
        // l'appartenance à la liste d'une AUTRE org ne vaut rien
        fake.seed('aiFeaturePolicyMember', { orgId: W.O2, feature: 'autonomous_mode', userId: W.A });
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'autonomous_mode')).allowed).toBe(false);

        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'autonomous_mode')).enabled).toBe(false);
        optInRow(W.B, AUTONOMY_WARNING_VERSION);
        expect(await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'autonomous_mode')).toEqual({ allowed: true, enabled: true });
        fake.rows('aiFeatureOptIn')[0].warningVersion = 0; // avertissement plus ancien que le courant
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'autonomous_mode')).enabled).toBe(false);

        fake.rows('aiFeaturePolicy')[0].mode = 'all';
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'autonomous_mode')).allowed).toBe(true);
        fake.rows('aiFeaturePolicy')[0].mode = 'mode-inconnu';
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'autonomous_mode')).allowed).toBe(false);
    });

    test('runtime_mode : repli sur aiConfig.runtime tant qu aucune ligne n existe (12 §11.5)', async () => {
        const allowed = async (u: string) => (await isFeatureAllowed(fake.asDb(), W.O1, u, 'runtime_mode')).allowed;
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        expect([await allowed(W.A), await allowed(W.B)]).toEqual([true, true]);
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'list', memberIds: [W.B] });
        expect([await allowed(W.A), await allowed(W.B)]).toEqual([false, true]);
        org(W.O1).activeModules = aiConfig({ enabled: false, members: 'all' });
        expect(await allowed(W.A)).toBe(false);
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'liste-illisible' }); // illisible : liste vide
        expect(await allowed(W.A)).toBe(false);
        org(W.O1).activeModules = {};
        expect(await allowed(W.A)).toBe(false);
    });

    test('runtime_mode : la ligne fait foi, aiConfig.members ne compte plus', async () => {
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'list', memberIds: [W.B] });
        policyRow('runtime_mode', 'list');
        listed('runtime_mode', W.A);
        const policy = readOrgRuntimePolicy(org(W.O1).activeModules && (org(W.O1).activeModules as { aiConfig: unknown }).aiConfig);
        expect(await isRuntimeModeAllowed(fake.asDb(), W.O1, W.A, policy)).toBe(true);
        expect(await isRuntimeModeAllowed(fake.asDb(), W.O1, W.B, policy)).toBe(false);
        // le mode runtime coupé dans aiConfig reste un refus, ligne ou pas
        org(W.O1).activeModules = aiConfig({ enabled: false, members: 'all' });
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'runtime_mode')).allowed).toBe(false);
    });

    test('runtime_mode activé = délégation active et non expirée', async () => {
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'runtime_mode', fake.now())).enabled).toBe(false);
        delegate('d-b', W.B, 'plan');
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'runtime_mode', fake.now())).enabled).toBe(true);
        fake.advance(8 * DAY);
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'runtime_mode', fake.now())).enabled).toBe(false);
    });

    test('call_transcription (L19a) : ouverte par défaut, administrateurs compris ; fermée ou restreinte par la ligne (none, list) ; « activé » suit « autorisé »', async () => {
        for (const u of [W.A, W.B]) expect(await isFeatureAllowed(fake.asDb(), W.O1, u, 'call_transcription')).toEqual({ allowed: true, enabled: true });
        policyRow('call_transcription', 'list');
        listed('call_transcription', W.B);
        expect(await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'call_transcription')).toEqual({ allowed: true, enabled: true });
        expect(await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'call_transcription')).toEqual({ allowed: false, enabled: false });
        fake.rows('aiFeaturePolicy')[0]!.mode = 'none';
        for (const u of [W.A, W.B]) expect((await isFeatureAllowed(fake.asDb(), W.O1, u, 'call_transcription')).allowed).toBe(false);
        // une autre org garde le défaut ouvert
        expect((await isFeatureAllowed(fake.asDb(), W.O2, W.A, 'call_transcription')).allowed).toBe(true);
    });

    test('myFeatures : une entrée par fonctionnalité active, warningVersion pour les fonctionnalités à opt-in seulement', async () => {
        const r = await myFeatures(ctx, W.O1, W.B);
        expect(r.map((f) => f.feature)).toEqual(['autonomous_mode', 'runtime_mode', 'tool_auto_accept', 'web_access', 'subagents', 'agent_memory', 'personal_ai_providers', 'call_transcription', 'voice_note_transcription', 'cloud_transcription']);
        expect(r.find((f) => f.feature === 'web_access')).toEqual({ feature: 'web_access', allowed: false, enabled: false, warningVersion: 1, provider: null, via: 'runtime' });
        expect(r.find((f) => f.feature === 'autonomous_mode')).toMatchObject({ allowed: false, enabled: false, warningVersion: AUTONOMY_WARNING_VERSION });
        expect(r.find((f) => f.feature === 'tool_auto_accept')?.warningVersion).toBeNull();
    });
});

describe('retrait du mode autonome (12 §11.4, PC40, PC45)', () => {
    /** B et D autonomes avec conversations ; E en mode plan ; A autonome dans O2 ; une conversation inactive de B. */
    function world() {
        policyRow('autonomous_mode', 'all');
        for (const u of [W.B, U.D]) optInRow(u);
        optInRow(W.A, AUTONOMY_WARNING_VERSION, W.O2);
        delegate('d-b', W.B);
        delegate('d-d', U.D);
        delegate('d-e', U.E, 'plan');
        delegate('d-a2', W.A, 'auto', W.O2, W.R2);
        conversation('s-b', W.B, 'd-b', 'running');
        conversation('s-b2', W.B, 'd-b', 'queued');
        conversation('s-b3', W.B, 'd-b', 'awaiting_confirmation');
        conversation('s-e', U.E, 'd-e', 'running');
        fake.seed('aiChatSession', { id: 's-d', userId: U.D, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', statusChangedAt: fake.now() });
        fake.seed('aiSessionAuthorization', {
            id: 'auth-s-d', sessionId: 's-d', activeSessionId: 's-d', userId: U.D, orgId: W.O1, runtimeId: W.R1, delegationId: 'd-d', expiresAt: new Date(fake.now().getTime() + DAY),
        });
    }

    test('passage à none : opt-in supprimés, délégations auto révoquées, conversations en pause, runtime et personnes notifiés, journal', async () => {
        world();
        fake.advance(1000);
        const r = await setMode(ctx, W.O1, 'autonomous_mode', 'none', W.A);
        expect(r).toEqual({ ok: true, value: { feature: 'autonomous_mode', mode: 'none', revoked: 2 } });

        expect(fake.rows('aiFeatureOptIn').map((o) => [o.orgId, o.userId])).toEqual([[W.O2, W.A]]); // seule l'autre org garde le sien
        expect(statusOf('d-b')).toMatchObject({ status: 'revoked', revokedReason: 'autonomy_withdrawn', activeKey: null });
        expect(statusOf('d-d')).toMatchObject({ status: 'revoked', revokedReason: 'autonomy_withdrawn' });
        expect(statusOf('d-e')).toMatchObject({ status: 'active' }); // mode plan : intacte
        expect(statusOf('d-a2')).toMatchObject({ status: 'active' }); // autre org : intacte
        expect(fake.rows('aiRuntimeDelegationEntry').map((e) => e.delegationId).sort()).toEqual(['d-a2', 'd-e']);

        // conversations queued / running : en pause ; les autres états inchangés ; autorisations conservées
        for (const id of ['s-b', 's-b2', 's-d']) expect(session(id)).toMatchObject({ regime: 'runtime', status: 'awaiting_key', awaitingKey: `delegation:${W.R1}` });
        expect(session('s-b3').status).toBe('awaiting_confirmation');
        expect(session('s-e').status).toBe('running');
        expect(fake.rows('aiSessionAuthorization').filter((a) => a.revokedAt === null && a.activeSessionId).length).toBe(5);
        expect(fake.rows('aiChatSessionEvent').filter((e) => e.code === 'autonomy_withdrawn')).toHaveLength(3);

        expect(recorded.notifications.map((n) => n.event).filter((e) => e.type === 'delegation.revoked')).toEqual(expect.arrayContaining([
            { type: 'delegation.revoked', userId: W.B, delegationId: 'd-b', reason: 'autonomy_withdrawn' },
            { type: 'delegation.revoked', userId: U.D, delegationId: 'd-d', reason: 'autonomy_withdrawn' },
        ]));
        expect(recorded.notifications.some((n) => n.event.type === 'user.revoked')).toBe(false);
        expect(recorded.pushes.map((p) => [p.userId, p.type, p.data]).sort()).toEqual([
            [W.B, 'AI_AUTONOMY_WITHDRAWN', { orgId: W.O1 }], [U.D, 'AI_AUTONOMY_WITHDRAWN', { orgId: W.O1 }],
        ]);
        const events = fake.rows('aiFeaturePolicyEvent');
        expect(events.filter((e) => e.type === 'mode_changed')).toMatchObject([{ fromMode: 'all', toMode: 'none', actorId: W.A, orgId: W.O1 }]);
        expect(events.filter((e) => e.type === 'revoked').map((e) => e.userId).sort()).toEqual([W.B, U.D].sort());
    });

    test('le retrait est atomique : un échec au milieu ne laisse ni opt-in supprimé, ni délégation auto révoquée, ni mode changé', async () => {
        world();
        const before = JSON.stringify([...['aiFeatureOptIn', 'aiRuntimeDelegation', 'aiRuntimeDelegationEntry', 'aiChatSession', 'aiFeaturePolicy', 'aiFeaturePolicyEvent', 'aiChatSessionEvent'].map((m) => fake.rows(m))]);
        // L'écriture du journal des conversations tombe APRÈS la révocation, la pause et la suppression des opt-in.
        fake.delegate('aiChatSessionEvent').createMany = async () => { throw new Error('panne'); };
        await expect(setMode(ctx, W.O1, 'autonomous_mode', 'none', W.A)).rejects.toThrow('panne');
        const after = JSON.stringify([...['aiFeatureOptIn', 'aiRuntimeDelegation', 'aiRuntimeDelegationEntry', 'aiChatSession', 'aiFeaturePolicy', 'aiFeaturePolicyEvent', 'aiChatSessionEvent'].map((m) => fake.rows(m))]);
        expect(after).toBe(before);
        expect(statusOf('d-b')).toMatchObject({ status: 'active', mode: 'auto' });
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(3);
        // et rien n'est parti vers le runtime ni vers les personnes
        expect(recorded.notifications).toEqual([]);
        expect(recorded.pushes).toEqual([]);
    });

    test('all → list (liste vide) retire tout le monde ; none → list ne touche à rien ; list → all non plus', async () => {
        world();
        expect((await setMode(ctx, W.O1, 'autonomous_mode', 'list', W.A))).toMatchObject({ ok: true, value: { revoked: 2 } });
        expect(fake.rows('aiFeatureOptIn').filter((o) => o.orgId === W.O1)).toHaveLength(0);
        // none → list : aucune personne autorisée avant, rien à retirer
        policyRow('runtime_mode', 'none');
        expect((await setMode(ctx, W.O1, 'autonomous_mode', 'none', W.A))).toMatchObject({ ok: true, value: { revoked: 0 } });
        expect((await setMode(ctx, W.O1, 'autonomous_mode', 'list', W.A))).toMatchObject({ ok: true, value: { revoked: 0 } });
        expect((await setMode(ctx, W.O1, 'autonomous_mode', 'all', W.A))).toMatchObject({ ok: true, value: { revoked: 0 } });
    });

    test('un mode inchangé est idempotent : aucun retrait, aucun évènement', async () => {
        world();
        expect((await setMode(ctx, W.O1, 'autonomous_mode', 'all', W.A))).toMatchObject({ ok: true, value: { revoked: 0 } });
        expect(fake.rows('aiFeaturePolicyEvent')).toHaveLength(0);
        expect(statusOf('d-b')).toMatchObject({ status: 'active' });
    });

    test('retrait de membres de la liste : seulement les personnes retirées', async () => {
        world();
        fake.rows('aiFeaturePolicy')[0].mode = 'list';
        listed('autonomous_mode', W.B, U.D);
        const r = await removeMembers(ctx, W.O1, 'autonomous_mode', [W.B, W.B, U.E], W.A);
        expect(r).toEqual({ ok: true, value: { removed: 1, revoked: 1 } });
        expect(statusOf('d-b')).toMatchObject({ status: 'revoked', revokedReason: 'autonomy_withdrawn' });
        expect(statusOf('d-d')).toMatchObject({ status: 'active' });
        expect(fake.rows('aiFeatureOptIn').map((o) => o.userId).sort()).toEqual([W.A, U.D].sort());
        expect(recorded.pushes.map((p) => p.userId)).toEqual([W.B]);
        expect(fake.rows('aiFeaturePolicyMember').map((m) => m.userId)).toEqual([U.D]);
        // idempotent
        expect(await removeMembers(ctx, W.O1, 'autonomous_mode', [W.B], W.A)).toEqual({ ok: true, value: { removed: 0, revoked: 0 } });
    });

    test('DELETE de l opt-in : délégations auto révoquées, conversations en pause, pas de notification, évènement opt_out', async () => {
        world();
        const r = await optOut(ctx, W.O1, W.B, 'autonomous_mode');
        expect(r).toEqual({ ok: true, value: { feature: 'autonomous_mode', enabled: false, revoked: ['d-b'] } });
        expect(fake.rows('aiFeatureOptIn').map((o) => o.userId).sort()).toEqual([W.A, U.D].sort());
        expect(session('s-b').status).toBe('awaiting_key');
        expect(session('s-d').status).toBe('running'); // un autre utilisateur n'est pas touché
        expect(recorded.pushes).toEqual([]);
        expect(recorded.notifications.map((n) => n.event.type)).toEqual(['delegation.revoked']);
        expect(fake.rows('aiFeaturePolicyEvent').map((e) => e.type).sort()).toEqual(['opt_out', 'revoked']);
        // second appel : rien, idempotent
        expect(await optOut(ctx, W.O1, W.B, 'autonomous_mode')).toEqual({ ok: true, value: { feature: 'autonomous_mode', enabled: false, revoked: [] } });
        expect(await optOut(ctx, W.O1, W.B, 'runtime_mode')).toEqual({ ok: false, code: 'not_found' });
    });
});

describe('conversations en pause : exemption du balayage, reprise au dépôt (PC45)', () => {
    async function paused() {
        policyRow('autonomous_mode', 'all');
        optInRow(W.B);
        delegate('d-b', W.B);
        conversation('s-b', W.B, 'd-b', 'running');
        conversation('s-b3', W.B, 'd-b', 'awaiting_confirmation');
        await setMode(ctx, W.O1, 'autonomous_mode', 'none', W.A);
    }

    test('sweepOrphanAuthorizations garde l autorisation des conversations en pause ET de celles dans un autre état (12 §11.4)', async () => {
        await paused();
        await sweepOrphanAuthorizations(ctx);
        expect(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-s-b')).toMatchObject({ activeSessionId: 's-b', revokedAt: null });
        expect(session('s-b')).toMatchObject({ regime: 'runtime', status: 'awaiting_key' });
        // s-b3 (awaiting_confirmation) : « autres états inchangés », autorisation et régime gardés
        expect(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-s-b3')).toMatchObject({ activeSessionId: 's-b3', revokedAt: null });
        expect(session('s-b3')).toMatchObject({ regime: 'runtime', status: 'awaiting_confirmation' });
    });

    test('une conversation encore queued / running d une délégation retirée perd son autorisation (jamais mise en pause)', async () => {
        await paused();
        conversation('s-late', W.B, 'd-b', 'running');
        await sweepOrphanAuthorizations(ctx);
        expect(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-s-late')).toMatchObject({ activeSessionId: null });
        expect(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-s-b3')).toMatchObject({ activeSessionId: 's-b3' });
    });

    test('au-delà de keyTimeoutSecs : failed key_timeout, puis l autorisation n est plus exemptée', async () => {
        await paused();
        fake.advance(8 * DAY);
        await failTimedOutWaits(await makeCtx(deps));
        expect(session('s-b')).toMatchObject({ status: 'failed', lastErrorCode: 'key_timeout' });
        await sweepOrphanAuthorizations(await makeCtx(deps));
        expect(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-s-b')).toMatchObject({ activeSessionId: null });
    });

    test('au dépôt suivant (mode plan) : les autorisations suivent la nouvelle délégation, conversations queued, runtime réveillé', async () => {
        await paused();
        // le dépôt de l'app : mode plan, sans entrée
        fake.advance(1000);
        const body = deposit('d-new');
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        const r = await depositDelegation(await makeCtx(deps), W.B, W.O1, body);
        expect(r.ok).toBe(true);
        expect(fake.rows('aiSessionAuthorization').find((a) => a.id === 'auth-s-b')?.delegationId).toBe('d-new');
        expect(session('s-b')).toMatchObject({ status: 'queued', awaitingKey: null });
        expect(recorded.notifications.map((n) => n.event)).toContainEqual({ type: 'conversation.wake', sessionId: 's-b', authId: 'auth-s-b', reason: 'keys' });
    });

    test('le dépôt d une délégation auto est refusé tant que la politique ne l autorise pas (point de branchement remplacé)', async () => {
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        const auto = deposit('d-auto', { mandateVersion: 2, mode: 'auto', ownerRsaSpkiHex: 'ab'.repeat(32) });
        // Aucune ligne : none par défaut
        expect(await depositDelegation(ctx, W.B, W.O1, auto)).toEqual({ ok: false, code: 'feature_not_allowed' });
        policyRow('autonomous_mode', 'all');
        // Autorisé mais pas activé (opt-in)
        expect(await depositDelegation(ctx, W.B, W.O1, auto)).toEqual({ ok: false, code: 'feature_not_allowed' });
        optInRow(W.B);
        expect((await depositDelegation(ctx, W.B, W.O1, auto)).ok).toBe(true);
    });
});

describe('dépôt auto : relecture dans la transaction, filet de maintenance (12 §11.4)', () => {
    const autoBody = () => deposit('d-auto', { mandateVersion: 2, mode: 'auto', ownerRsaSpkiHex: 'ab'.repeat(32) });

    test('un retrait validé entre le contrôle et la transaction du dépôt : refus, aucune délégation auto créée', async () => {
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        policyRow('autonomous_mode', 'all');
        optInRow(W.B);
        // Le contrôle hors transaction passe ; juste avant la transaction, l'opt-in est retiré par une écriture concurrente.
        fake.beforeTransaction = (db) => db.setTable('aiFeatureOptIn', []);
        expect(await depositDelegation(ctx, W.B, W.O1, autoBody())).toEqual({ ok: false, code: 'feature_not_allowed' });
        expect(fake.rows('aiRuntimeDelegation')).toHaveLength(0);
    });

    test('sweepPolicyViolations révoque la délégation auto dont l autonomie n est plus permise (autonomy_withdrawn), pas les autres', async () => {
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        policyRow('autonomous_mode', 'all');
        optInRow(W.B); // permise
        delegate('d-b', W.B);
        delegate('d-d', U.D); // pas d'opt-in : plus permise
        delegate('d-e', U.E, 'plan'); // mode plan : hors sujet
        conversation('s-d', U.D, 'd-d', 'running');
        expect(await sweepPolicyViolations(await makeCtx(deps))).toBe(1);
        expect(statusOf('d-d')).toMatchObject({ status: 'revoked', revokedReason: 'autonomy_withdrawn' });
        expect(statusOf('d-b')).toMatchObject({ status: 'active' });
        expect(statusOf('d-e')).toMatchObject({ status: 'active' });
        expect(session('s-d')).toMatchObject({ status: 'awaiting_key', awaitingKey: `delegation:${W.R1}` });
        expect(recorded.notifications.map((n) => n.event)).toContainEqual({ type: 'delegation.revoked', userId: U.D, delegationId: 'd-d', reason: 'autonomy_withdrawn' });
    });
});

describe('opt-in (12 §11.3)', () => {
    test('exige l autorisation, l appartenance à l org et la version courante', async () => {
        expect(await optIn(ctx, W.O1, W.B, 'autonomous_mode', AUTONOMY_WARNING_VERSION)).toEqual({ ok: false, code: 'feature_not_allowed' });
        policyRow('autonomous_mode', 'list');
        expect(await optIn(ctx, W.O1, W.B, 'autonomous_mode', AUTONOMY_WARNING_VERSION)).toEqual({ ok: false, code: 'feature_not_allowed' });
        listed('autonomous_mode', W.B);
        expect(await optIn(ctx, W.O1, W.B, 'autonomous_mode', AUTONOMY_WARNING_VERSION + 1)).toEqual({ ok: false, code: 'invalid_body' });
        expect(await optIn(ctx, W.O1, W.B, 'autonomous_mode', AUTONOMY_WARNING_VERSION)).toEqual({ ok: true, value: { feature: 'autonomous_mode', enabled: true } });
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(1);
        // idempotent : pas de doublon, un seul évènement
        await optIn(ctx, W.O1, W.B, 'autonomous_mode', AUTONOMY_WARNING_VERSION);
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(1);
        expect(fake.rows('aiFeaturePolicyEvent').filter((e) => e.type === 'opt_in')).toHaveLength(1);
        // un non-membre de l'org ne s'active pas (C n'est pas dans O1)
        policyRow('autonomous_mode', 'all', W.O2);
        expect(await optIn(ctx, W.O1, W.C, 'autonomous_mode', AUTONOMY_WARNING_VERSION)).toMatchObject({ ok: false });
        expect(fake.rows('aiFeatureOptIn').some((o) => o.userId === W.C)).toBe(false);
    });

    test('fonctionnalité sans opt-in en v1 : not_found', async () => {
        expect(await optIn(ctx, W.O1, W.B, 'runtime_mode', 1)).toEqual({ ok: false, code: 'not_found' });
        expect(await optIn(ctx, W.O1, W.B, 'tool_auto_accept', 1)).toEqual({ ok: false, code: 'not_found' });
    });
});

describe('liste de membres', () => {
    test('un membre d une autre org ne peut pas être ajouté ; rien n est écrit', async () => {
        policyRow('autonomous_mode', 'list');
        // C n'est membre que de O2 ; B l'est de O1
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B, W.C], W.A)).toEqual({ ok: false, code: 'invalid_body' });
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0);
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', ['inconnu'], W.A)).toEqual({ ok: false, code: 'invalid_body' });
    });

    test('ajout idempotent ; mode autre que list refusé ; plafond de 1 000 (PC30)', async () => {
        policyRow('autonomous_mode', 'all');
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B], W.A)).toEqual({ ok: false, code: 'policy_not_list' });
        fake.rows('aiFeaturePolicy')[0].mode = 'list';
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B, W.B], W.A)).toEqual({ ok: true, value: { added: 1 } });
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B], W.A)).toEqual({ ok: true, value: { added: 0 } });
        expect(fake.rows('aiFeaturePolicyEvent').filter((e) => e.type === 'member_added')).toHaveLength(1);
        // l'administrateur peut s'ajouter lui-même, il figure au journal comme les autres
        await addMembers(ctx, W.O1, 'autonomous_mode', [W.A], W.A);
        expect(fake.rows('aiFeaturePolicyEvent').filter((e) => e.type === 'member_added' && e.userId === W.A)).toHaveLength(1);
        // plafond : 998 de plus → 1 000 ; un de plus → refus et rien d'écrit
        for (let i = 0; i < 998; i++) {
            fake.seed('orgMember', { organizationId: W.O1, userId: `m${i}`, role: 'MEMBER' });
            fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature: 'autonomous_mode', userId: `m${i}` });
        }
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(1000);
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [U.D], W.A)).toEqual({ ok: false, code: 'invalid_body' });
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(1000);
    });

    test('pagination par identifiant (au plus 100) et recherche q sur les noms', async () => {
        policyRow('autonomous_mode', 'list');
        for (let i = 0; i < 130; i++) fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature: 'autonomous_mode', userId: `x${String(i).padStart(3, '0')}` });
        const p1 = await listMembers(ctx, W.O1, 'autonomous_mode', { limit: 500 });
        expect(p1.members).toHaveLength(100);
        expect(p1.next).toBe('x099');
        const p2 = await listMembers(ctx, W.O1, 'autonomous_mode', { limit: 100, after: p1.next! });
        expect(p2.members).toHaveLength(30);
        expect(p2.next).toBeNull();
        // recherche par nom (colonnes chiffrées : filtre en mémoire sur la liste bornée)
        fake.seed('user', { id: 'x007', name: 'Zoé Martin', pseudo: null });
        fake.seed('user', { id: 'x008', name: 'Autre', pseudo: 'zozo' });
        const q = await listMembers(ctx, W.O1, 'autonomous_mode', { limit: 50, q: 'zo' });
        expect(q.members.map((m) => m.userId)).toEqual(['x007', 'x008']);
    });

    test('enabled : opt-in pour l autonome, délégation pour le runtime', async () => {
        policyRow('autonomous_mode', 'list');
        listed('autonomous_mode', W.B, U.D);
        optInRow(W.B);
        const r = await listMembers(ctx, W.O1, 'autonomous_mode', { limit: 10 });
        expect(r.members.map((m) => [m.userId, m.enabled])).toEqual([[W.B, true], [U.D, false]]);
    });
});

describe('runtime_mode : reprise de aiConfig.runtime.members (12 §11.5)', () => {
    beforeEach(() => {
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'list', memberIds: [W.B, U.D] });
    });

    test('lecture : la liste vient d aiConfig tant qu aucune ligne n existe', async () => {
        const r = await listMembers(ctx, W.O1, 'runtime_mode', { limit: 10 });
        expect(r.members.map((m) => m.userId)).toEqual([W.B, U.D].sort());
        expect(fake.rows('aiFeaturePolicy')).toHaveLength(0);
    });

    test('la première écriture crée la ligne ET ses membres, puis la ligne fait foi', async () => {
        expect(await addMembers(ctx, W.O1, 'runtime_mode', [U.E], W.A)).toEqual({ ok: true, value: { added: 1 } });
        expect(fake.rows('aiFeaturePolicy')).toMatchObject([{ orgId: W.O1, feature: 'runtime_mode', mode: 'list', updatedBy: W.A }]);
        expect(fake.rows('aiFeaturePolicyMember').map((m) => m.userId).sort()).toEqual([W.B, U.D, U.E].sort());
        // aiConfig modifié ensuite : sans effet
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'all' });
        expect((await isFeatureAllowed(fake.asDb(), W.O1, W.A, 'runtime_mode')).allowed).toBe(false);
        expect((await isFeatureAllowed(fake.asDb(), W.O1, U.E, 'runtime_mode')).allowed).toBe(true);
    });

    test('retrait d un membre : révocation existante member_not_allowed (inchangée), pas autonomy_withdrawn', async () => {
        delegate('d-b', W.B, 'plan');
        delegate('d-d', U.D, 'plan');
        const r = await removeMembers(ctx, W.O1, 'runtime_mode', [W.B], W.A);
        expect(r).toEqual({ ok: true, value: { removed: 1, revoked: 1 } });
        expect(statusOf('d-b')).toMatchObject({ status: 'revoked', revokedReason: 'member_not_allowed' });
        expect(statusOf('d-d')).toMatchObject({ status: 'active' });
    });

    test('passage à none : tous les délégants révoqués (member_not_allowed) ; sweepPolicyViolations rejoue la règle', async () => {
        delegate('d-b', W.B, 'plan');
        delegate('d-a', W.A, 'plan');
        expect(await setMode(ctx, W.O1, 'runtime_mode', 'none', W.A)).toEqual({ ok: true, value: { feature: 'runtime_mode', mode: 'none', revoked: 2 } });
        expect(statusOf('d-a')).toMatchObject({ revokedReason: 'member_not_allowed' });
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0); // liste vidée en quittant `list`
        fake.rows('aiFeaturePolicy')[0].mode = 'all';
        delegate('d-a2', W.A, 'plan');
        expect((await enforceOrgRuntimePolicy(ctx, W.O1)).revoked).toEqual([]);
    });

    test('dépôt de délégation : un membre hors de la ligne de politique est refusé (delegation_not_allowed)', async () => {
        policyRow('runtime_mode', 'list');
        listed('runtime_mode', W.A);
        expect(await depositDelegation(ctx, W.B, W.O1, deposit('d-x'))).toEqual({ ok: false, code: 'delegation_not_allowed' });
        expect((await depositDelegation(ctx, W.A, W.O1, deposit('d-y'))).ok).toBe(true);
    });

    test('second verrou : isRuntimeModeAllowed injectable ; sans lui, lecture d aiConfig seule', async () => {
        const store = {
            findAuthorization: async () => ({ id: 'a', userId: W.B, orgId: W.O1, sessionId: 's', runtimeId: W.R1, delegationId: 'd', expiresAt: new Date(fake.now().getTime() + DAY), revokedAt: null }),
            findDelegation: async () => ({ id: 'd', userId: W.B, orgId: W.O1, runtimeId: W.R1, status: 'active', expiresAt: new Date(fake.now().getTime() + DAY), mandateVersion: 1, mode: 'plan' }),
            getPermission: async () => ({}),
            findOrgAiState: async () => ({ aiEnabled: true, banned: false, aiConfig: (org(W.O1).activeModules as { aiConfig: unknown }).aiConfig }),
            isUserBanned: async () => false,
            findSession: async () => ({ id: 's', userId: W.B, orgId: W.O1, regime: 'runtime', runtimeId: W.R1 }),
        };
        const now = () => Math.floor(fake.now().getTime() / 1000);
        const check = (isRuntimeModeAllowed?: (o: string, u: string, c: unknown) => Promise<boolean>) =>
            checkSessionAuthorization({ store: store as never, now, isRuntimeModeAllowed }, { runtimeId: W.R1, orgId: W.O1 }, 'a', undefined);
        expect((await check()).ok).toBe(true); // B est dans aiConfig.memberIds
        expect(await check(async () => false)).toEqual({ ok: false, code: 'auth_invalid' });
        expect((await check(async (o, u) => o === W.O1 && u === W.B)).ok).toBe(true);
    });
});

describe('journal : purge à un an, bornée (PC48)', () => {
    test('supprime ce qui a plus d un an, par lots d au plus 1 000 lignes par passe', async () => {
        const old = new Date(fake.now().getTime() - FEATURE_POLICY_EVENT_RETENTION_MS - DAY);
        for (let i = 0; i < 5; i++) fake.seed('aiFeaturePolicyEvent', { orgId: W.O1, feature: 'autonomous_mode', type: 'mode_changed', actorId: W.A, createdAt: old });
        fake.seed('aiFeaturePolicyEvent', { orgId: W.O1, feature: 'autonomous_mode', type: 'mode_changed', actorId: W.A, createdAt: new Date(fake.now().getTime() - DAY) });
        expect(await purgeOldFeaturePolicyEvents(ctx, { batchSize: 3 })).toBe(3);
        expect(fake.rows('aiFeaturePolicyEvent')).toHaveLength(3);
        expect(await purgeOldFeaturePolicyEvents(ctx, { batchSize: 3 })).toBe(2);
        expect(await purgeOldFeaturePolicyEvents(ctx, { batchSize: 3 })).toBe(0);
        expect(fake.rows('aiFeaturePolicyEvent')).toHaveLength(1); // le récent reste
    });
});

describe('retrait à l échelle de l org : requêtes sur le filtre, pas sur des identifiants lus (revue L03h)', () => {
    test('opt-in et délégations de l org supprimés/révoqués par filtres { orgId, feature } ; aucun in non borné ; décompte conservé', async () => {
        policyRow('autonomous_mode', 'all');
        const many = Array.from({ length: 250 }, (_, i) => `bulk${i}`);
        for (const id of many) {
            fake.seed('user', { id, name: id, pseudo: null });
            fake.seed('orgMember', { organizationId: W.O1, userId: id, role: 'MEMBER' });
            optInRow(id);
            delegate(`d-${id}`, id);
        }
        const seen: number[] = [];
        const inLengths = (where: unknown): void => {
            const walk = (v: unknown): void => {
                if (Array.isArray(v)) v.forEach(walk);
                else if (v && typeof v === 'object') {
                    for (const [k, x] of Object.entries(v)) {
                        if (k === 'in' && Array.isArray(x)) seen.push(x.length);
                        walk(x);
                    }
                }
            };
            walk(where);
        };
        for (const model of ['aiFeatureOptIn', 'aiRuntimeDelegation', 'aiRuntimeDelegationEntry', 'aiSessionAuthorization', 'aiChatSession'] as const) {
            const d = fake.delegate(model) as unknown as Record<string, (a: { where?: unknown }) => unknown>;
            for (const op of ['deleteMany', 'updateMany', 'findMany']) {
                const orig = d[op].bind(d);
                d[op] = (a) => { inLengths(a.where); return orig(a); };
            }
        }
        const r = await setMode(ctx, W.O1, 'autonomous_mode', 'none', W.A);
        expect(r).toEqual({ ok: true, value: { feature: 'autonomous_mode', mode: 'none', revoked: 250 } });
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(0);
        expect(fake.rows('aiRuntimeDelegation').every((d) => d.status === 'revoked' && d.revokedReason === 'autonomy_withdrawn')).toBe(true);
        expect(fake.rows('aiRuntimeDelegationEntry')).toHaveLength(0);
        expect(Math.max(0, ...seen)).toBeLessThanOrEqual(100);
        expect(fake.rows('aiFeaturePolicyEvent').filter((e) => e.type === 'revoked')).toHaveLength(250);
    });
});

describe('addMembers : contrôles dans la transaction, repli config borné (revue L03h)', () => {
    test('un membre expulsé entre le contrôle et la transaction n est pas ajouté ; rien n est écrit', async () => {
        policyRow('autonomous_mode', 'list');
        fake.beforeTransaction = (db) => db.setTable('orgMember', db.table('orgMember').filter((m) => m.userId !== W.B));
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B, U.D], W.A)).toEqual({ ok: false, code: 'invalid_body' });
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0);
        expect(fake.rows('aiFeaturePolicyEvent')).toHaveLength(0);
    });

    test('plafond vérifié avant l écriture, dans la transaction : 999 + 2 refusé sans rien écrire, 999 + 1 accepté', async () => {
        policyRow('autonomous_mode', 'list');
        for (let i = 0; i < 999; i++) fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature: 'autonomous_mode', userId: `m${i}` });
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B, U.D], W.A)).toEqual({ ok: false, code: 'invalid_body' });
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(999);
        expect(fake.rows('aiFeaturePolicyEvent')).toHaveLength(0);
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [W.B], W.A)).toEqual({ ok: true, value: { added: 1 } });
        expect(await addMembers(ctx, W.O1, 'autonomous_mode', [U.D], W.A)).toEqual({ ok: false, code: 'invalid_body' });
    });

    test('repli aiConfig.runtime : isFeatureAllowed, isRuntimeModeAllowed et la liste lue bornent à 1 000 de la même façon', async () => {
        const ids = Array.from({ length: 1005 }, (_, i) => `cfg${i}`);
        org(W.O1).activeModules = aiConfig({ enabled: true, members: 'list', memberIds: ids });
        const policy = await readOrgRuntimePolicy({ runtime: { enabled: true, members: 'list', memberIds: ids } });
        for (const [id, expected] of [['cfg999', true], ['cfg1002', false]] as const) {
            expect(await isRuntimeModeAllowed(fake.asDb(), W.O1, id, policy)).toBe(expected);
            expect((await isFeatureAllowed(fake.asDb(), W.O1, id, 'runtime_mode', fake.now())).allowed).toBe(expected);
        }
        expect((await listMembers(ctx, W.O1, 'runtime_mode', { limit: 100 })).members.length).toBe(100);
    });
});

describe('opt-in : version comparée en égalité (revue L03h)', () => {
    test('un opt-in à une version différente (même supérieure) ne vaut pas activé, ni dans isFeatureAllowed ni dans les décomptes', async () => {
        policyRow('autonomous_mode', 'all');
        optInRow(W.B, AUTONOMY_WARNING_VERSION + 1);
        optInRow(U.D);
        expect(await isFeatureAllowed(fake.asDb(), W.O1, W.B, 'autonomous_mode')).toEqual({ allowed: true, enabled: false });
        expect(await isFeatureAllowed(fake.asDb(), W.O1, U.D, 'autonomous_mode')).toEqual({ allowed: true, enabled: true });
        const summary = (await import('./featurePolicyService.js')).listPolicies;
        expect((await summary(ctx, W.O1)).find((p) => p.feature === 'autonomous_mode')?.enabledCount).toBe(1);
    });
});

describe('journal : mode_changed porte le nombre de membres retirés en quittant list (revue L03h)', () => {
    test('list → none avec 3 membres : removedCount = 3, lu aussi par listEvents ; all → none : null', async () => {
        policyRow('tool_auto_accept', 'list');
        listed('tool_auto_accept', W.B, U.D, U.E);
        await setMode(ctx, W.O1, 'tool_auto_accept', 'none', W.A);
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0);
        expect(fake.rows('aiFeaturePolicyEvent').filter((e) => e.type === 'mode_changed')).toMatchObject([{ fromMode: 'list', toMode: 'none', removedCount: 3 }]);
        const { listEvents } = await import('./featurePolicyService.js');
        const r = await listEvents(ctx, W.O1, 'tool_auto_accept', { limit: 10 });
        expect(r.ok && r.value.events[0].removedCount).toBe(3);
        policyRow('runtime_mode', 'all');
        await setMode(ctx, W.O1, 'runtime_mode', 'none', W.A);
        expect(fake.rows('aiFeaturePolicyEvent').find((e) => e.feature === 'runtime_mode' && e.type === 'mode_changed')?.removedCount).toBeNull();
    });
});

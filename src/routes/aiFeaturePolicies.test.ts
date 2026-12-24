import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type Recorded, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { AUTONOMY_WARNING_VERSION, WEB_ACCESS_WARNING_VERSION } from '@/services/aiRuntime/featurePolicyContract.js';
import { createAiFeaturePoliciesRouter } from './aiFeaturePolicies.js';

// Routes de 12 §12.3 : chaque route, chaque refus, filtres d'org, droits. Sans base (FakeDb).

let fake: FakeDb;
let server: TestServer;
let recorded: Recorded;
const DAY = 86_400_000;
const D = 'user-d';
const base = (org: string = W.O1) => `/api/orgs/${org}/ai/feature-policies`;
const as = (user: string) => ({ 'x-test-user': user });
const url = (path: string, org: string = W.O1) => `${server.url}${base(org)}${path}`;

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    for (const u of fake.rows('user')) u.name = `Nom ${u.id}`;
    fake.seed('user', { id: D, name: 'Dora', pseudo: null });
    fake.seed('orgMember', { organizationId: W.O1, userId: D, role: 'MEMBER' });
    const t = makeTestDeps(fake, { realFeaturePolicy: true });
    recorded = t.recorded;
    server = await startUserApp([['/api/orgs/:orgId/ai/feature-policies', createAiFeaturePoliciesRouter(t.deps)]]);
});
afterEach(async () => {
    await server?.close();
});

const policyRow = (feature: string, mode: string, orgId: string = W.O1) => fake.seed('aiFeaturePolicy', { orgId, feature, mode, updatedBy: W.A });
const listed = (feature: string, ...userIds: string[]) => userIds.forEach((userId) => fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature, userId }));

describe('droits : administrateur (propriétaire ou ORG_AI) pour toutes les routes d\'org', () => {
    const adminRoutes: Array<[string, string, unknown?]> = [
        ['GET', '', undefined], ['PUT', '/autonomous_mode', { mode: 'all' }], ['GET', '/autonomous_mode/members', undefined],
        ['POST', '/autonomous_mode/members', { userIds: [W.B] }], ['POST', '/autonomous_mode/members/remove', { userIds: [W.B] }],
        ['GET', '/autonomous_mode/events', undefined],
    ];

    test.each(adminRoutes)('%s %s : un membre ordinaire reçoit 403, rien n\'est écrit', async (method, path, body) => {
        const r = await call(url(path), method, as(W.B), body);
        expect(r).toEqual({ status: 403, body: { error: 'forbidden' } });
        expect(fake.rows('aiFeaturePolicy')).toHaveLength(0);
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0);
    });

    test.each(adminRoutes)('%s %s : un non-membre de l\'org reçoit 403', async (method, path, body) => {
        expect((await call(url(path), method, as(W.C), body)).status).toBe(403);
    });

    test('un administrateur d\'une org n\'a aucun droit sur une autre (A est simple membre de O2)', async () => {
        const r = await call(url('/autonomous_mode', W.O2), 'PUT', as(W.A), { mode: 'all' });
        expect(r.status).toBe(403);
        expect(fake.rows('aiFeaturePolicy')).toHaveLength(0);
    });

    test('les routes /me sont ouvertes à tout membre, refusées à un non-membre', async () => {
        expect((await call(url('/me'), 'GET', as(W.B))).status).toBe(200);
        expect((await call(url('/me'), 'GET', as(W.C))).status).toBe(403);
        expect((await call(url('/me/autonomous_mode/opt-in'), 'DELETE', as(W.C))).status).toBe(403);
        expect((await call(url('/me/autonomous_mode/opt-in'), 'PUT', as(W.C), { warningVersion: 1 })).status).toBe(403);
    });
});

describe('GET /feature-policies', () => {
    test('fonctionnalités actives avec leurs défauts (autonome : none ; outils : all ; runtime : aiConfig)', async () => {
        const r = await call(url(''), 'GET', as(W.A));
        expect(r.status).toBe(200);
        const policies = (r.body as { policies: Array<Record<string, unknown>> }).policies;
        expect(policies.map((p) => [p.feature, p.mode, p.memberCount, p.enabledCount, p.updatedAt, p.updatedBy])).toEqual([
            ['autonomous_mode', 'none', 0, 0, null, null],
            ['runtime_mode', 'all', 3, 0, null, null], // aiConfig {} : « tous » (members absent), sans ligne
            ['tool_auto_accept', 'all', 3, 3, null, null],
            ['web_access', 'none', 0, 0, null, null], // L00i, PC92 : fermé par défaut
            ['subagents', 'none', 0, 0, null, null], // L17 (PC146) : fermées par défaut
            ['agent_memory', 'none', 0, 0, null, null],
            ['personal_ai_providers', 'none', 0, 0, null, null],
            ['call_transcription', 'all', 3, 3, null, null], // L19a : ouverte par défaut
            ['voice_note_transcription', 'all', 3, 3, null, null], // messages vocaux : ouverte par défaut
            ['cloud_transcription', 'none', 0, 0, null, null], // l'audio part chez un fournisseur cloud : fermée par défaut
        ]);
    });

    test('compte les personnes activées avant d\'enregistrer un retrait (enabledCount)', async () => {
        policyRow('autonomous_mode', 'list');
        listed('autonomous_mode', W.B, D);
        for (const u of [W.B, D]) fake.seed('aiFeatureOptIn', { orgId: W.O1, userId: u, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: AUTONOMY_WARNING_VERSION });
        fake.seed('aiFeatureOptIn', { orgId: W.O2, userId: W.A, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: AUTONOMY_WARNING_VERSION });
        const r = await call(url(''), 'GET', as(W.A));
        const auto = (r.body as { policies: Array<Record<string, unknown>> }).policies[0];
        expect(auto).toMatchObject({ feature: 'autonomous_mode', mode: 'list', memberCount: 2, enabledCount: 2, updatedBy: W.A });
    });
});

describe('PUT /feature-policies/:feature', () => {
    test('change le mode, journalise, renvoie le nombre de délégations révoquées', async () => {
        const r = await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'all' });
        expect(r).toEqual({ status: 200, body: { feature: 'autonomous_mode', mode: 'all', revoked: 0 } });
        expect(fake.rows('aiFeaturePolicy')).toMatchObject([{ orgId: W.O1, feature: 'autonomous_mode', mode: 'all', updatedBy: W.A }]);
        expect(fake.rows('aiFeaturePolicyEvent')).toMatchObject([{ type: 'mode_changed', fromMode: 'none', toMode: 'all', actorId: W.A }]);
        // idempotent
        expect((await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'all' })).status).toBe(200);
        expect(fake.rows('aiFeaturePolicyEvent')).toHaveLength(1);
    });

    test('retrait : 200 { revoked: n }, délégation auto révoquée dans la même requête', async () => {
        policyRow('autonomous_mode', 'all');
        fake.seed('aiRuntimeDelegation', {
            id: 'd-b', runtimeId: W.R1, orgId: W.O1, userId: W.B, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
            wrap: 'w', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${W.B}:${W.R1}`, mandateVersion: 2, mode: 'auto',
        });
        fake.seed('aiFeatureOptIn', { orgId: W.O1, userId: W.B, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });
        const r = await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'none' });
        expect(r).toEqual({ status: 200, body: { feature: 'autonomous_mode', mode: 'none', revoked: 1 } });
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ status: 'revoked', revokedReason: 'autonomy_withdrawn' });
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(0);
    });

    describe('PUT { mode: list, userIds } : mode et membres en une transaction (§11.4)', () => {
        const autoDelegation = (id: string, userId: string) => fake.seed('aiRuntimeDelegation', {
            id, runtimeId: W.R1, orgId: W.O1, userId, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
            wrap: 'w', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${userId}:${W.R1}`, mandateVersion: 2, mode: 'auto',
        });
        const optIn = (userId: string) => fake.seed('aiFeatureOptIn', { orgId: W.O1, userId, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });

        test('all → list : la liste est posée, seules les personnes HORS liste perdent l\'autonomie', async () => {
            policyRow('autonomous_mode', 'all');
            autoDelegation('d-b', W.B); optIn(W.B);
            autoDelegation('d-d', D); optIn(D);
            const r = await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'list', userIds: [W.B] });
            expect(r).toEqual({ status: 200, body: { feature: 'autonomous_mode', mode: 'list', revoked: 1, added: 1 } });
            expect(fake.rows('aiFeaturePolicyMember').map((m) => m.userId)).toEqual([W.B]);
            expect(fake.rows('aiRuntimeDelegation').find((d) => d.id === 'd-b')).toMatchObject({ status: 'active' });
            expect(fake.rows('aiRuntimeDelegation').find((d) => d.id === 'd-d')).toMatchObject({ status: 'revoked' });
            expect(fake.rows('aiFeatureOptIn').map((o) => o.userId)).toEqual([W.B]);
        });

        test('non-membre de l\'org : 400 et rien n\'est écrit (ni mode, ni membres, ni retrait)', async () => {
            policyRow('autonomous_mode', 'all');
            autoDelegation('d-d', D);
            const r = await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'list', userIds: [W.B, W.C] });
            expect(r).toEqual({ status: 400, body: { error: 'invalid_body' } });
            expect(fake.rows('aiFeaturePolicy')[0]).toMatchObject({ mode: 'all' });
            expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0);
            expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ status: 'active' });
        });

        test('400 : userIds vide, plus de 100, avec un autre mode', async () => {
            for (const body of [{ mode: 'list', userIds: [] }, { mode: 'list', userIds: Array.from({ length: 101 }, (_, i) => `u${i}`) }, { mode: 'all', userIds: [W.B] }]) {
                expect((await call(url('/autonomous_mode'), 'PUT', as(W.A), body)).status).toBe(400);
            }
        });

        test('none → list : liste posée sans retrait ; déjà en liste : ajout sans aucun retrait', async () => {
            let r = await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'list', userIds: [W.B] });
            expect(r.body).toMatchObject({ mode: 'list', revoked: 0, added: 1 });
            r = await call(url('/autonomous_mode'), 'PUT', as(W.A), { mode: 'list', userIds: [D] });
            expect(r.body).toMatchObject({ added: 1 });
            expect(fake.rows('aiFeaturePolicyMember').map((m) => m.userId).sort()).toEqual([W.B, D].sort());
        });
    });

    test('400 invalid_body : mode inconnu, absent, champ en trop, corps absent', async () => {
        for (const body of [{ mode: 'everyone' }, {}, { mode: 'all', extra: 1 }, { mode: 3 }, undefined]) {
            expect(await call(url('/autonomous_mode'), 'PUT', as(W.A), body)).toEqual({ status: 400, body: { error: 'invalid_body' } });
        }
        expect(fake.rows('aiFeaturePolicy')).toHaveLength(0);
    });

    test('404 : fonctionnalité hors liste ; 409 feature_reserved : fonctionnalité réservée, rien d\'écrit (PC42)', async () => {
        expect(await call(url('/inconnue'), 'PUT', as(W.A), { mode: 'all' })).toEqual({ status: 404, body: { error: 'not_found' } });
        expect(await call(url('/me'), 'PUT', as(W.A), { mode: 'all' })).toEqual({ status: 404, body: { error: 'not_found' } });
        for (const f of ['runtime_transcription', 'rich_push']) {
            expect(await call(url(`/${f}`), 'PUT', as(W.A), { mode: 'all' })).toEqual({ status: 409, body: { error: 'feature_reserved' } });
        }
        expect(fake.rows('aiFeaturePolicy')).toHaveLength(0);
    });
});

describe('membres', () => {
    test('POST : ajoute des membres de l\'org (200 { added }), idempotent, journalisé', async () => {
        policyRow('autonomous_mode', 'list');
        expect(await call(url('/autonomous_mode/members'), 'POST', as(W.A), { userIds: [W.B, D] })).toEqual({ status: 200, body: { added: 2 } });
        expect(await call(url('/autonomous_mode/members'), 'POST', as(W.A), { userIds: [W.B] })).toEqual({ status: 200, body: { added: 0 } });
        expect(fake.rows('aiFeaturePolicyMember').map((m) => m.userId).sort()).toEqual([W.B, D].sort());
        expect(fake.rows('aiFeaturePolicyEvent').map((e) => e.type)).toEqual(['member_added', 'member_added']);
    });

    test('POST 400 : non-membre de l\'org (membre d\'une autre org, inconnu), liste vide, plus de 100, forme', async () => {
        policyRow('autonomous_mode', 'list');
        const bad: unknown[] = [
            { userIds: [W.B, W.C] }, // C est membre de O2 seulement
            { userIds: ['inconnu'] },
            { userIds: [] },
            { userIds: Array.from({ length: 101 }, (_, i) => `u${i}`) },
            { userIds: [1] },
            { userIds: [W.B], extra: true },
            {},
        ];
        for (const body of bad) expect(await call(url('/autonomous_mode/members'), 'POST', as(W.A), body)).toEqual({ status: 400, body: { error: 'invalid_body' } });
        expect(fake.rows('aiFeaturePolicyMember')).toHaveLength(0);
    });

    test('POST : exactement 100 identifiants acceptés', async () => {
        policyRow('autonomous_mode', 'list');
        const ids = Array.from({ length: 100 }, (_, i) => `m${i}`);
        for (const id of ids) fake.seed('orgMember', { organizationId: W.O1, userId: id, role: 'MEMBER' });
        expect(await call(url('/autonomous_mode/members'), 'POST', as(W.A), { userIds: ids })).toEqual({ status: 200, body: { added: 100 } });
    });

    test('POST 409 policy_not_list : la liste n\'existe qu\'en mode list', async () => {
        policyRow('autonomous_mode', 'all');
        expect(await call(url('/autonomous_mode/members'), 'POST', as(W.A), { userIds: [W.B] })).toEqual({ status: 409, body: { error: 'policy_not_list' } });
    });

    test('POST /remove : retire, idempotent, revoked = délégations auto retirées', async () => {
        policyRow('autonomous_mode', 'list');
        listed('autonomous_mode', W.B, D);
        const r = await call(url('/autonomous_mode/members/remove'), 'POST', as(W.A), { userIds: [W.B, W.B, 'inconnu'] });
        expect(r).toEqual({ status: 200, body: { removed: 1, revoked: 0 } });
        expect(await call(url('/autonomous_mode/members/remove'), 'POST', as(W.A), { userIds: [W.B] })).toEqual({ status: 200, body: { removed: 0, revoked: 0 } });
        expect(fake.rows('aiFeaturePolicyMember').map((m) => m.userId)).toEqual([D]);
        expect((await call(url('/autonomous_mode/members/remove'), 'POST', as(W.A), { userIds: [] })).status).toBe(400);
    });

    test('un retrait ne touche pas les membres de la même fonctionnalité dans une autre org', async () => {
        policyRow('autonomous_mode', 'list');
        listed('autonomous_mode', W.B);
        policyRow('autonomous_mode', 'list', W.O2);
        fake.seed('aiFeaturePolicyMember', { orgId: W.O2, feature: 'autonomous_mode', userId: W.B });
        await call(url('/autonomous_mode/members/remove'), 'POST', as(W.A), { userIds: [W.B] });
        expect(fake.rows('aiFeaturePolicyMember')).toMatchObject([{ orgId: W.O2, userId: W.B }]);
    });

    test('GET : pages triées, limit 1..100, after, q ; 400 sur un paramètre invalide', async () => {
        policyRow('autonomous_mode', 'list');
        listed('autonomous_mode', W.B, D, 'zz');
        fake.seed('user', { id: 'zz', name: 'Zélie', pseudo: null });
        const p1 = await call(url('/autonomous_mode/members?limit=2'), 'GET', as(W.A));
        expect(p1.status).toBe(200);
        expect((p1.body as { members: Array<{ userId: string }>; next: string }).members.map((m) => m.userId)).toEqual([D, W.B].sort());
        const next = (p1.body as { next: string }).next;
        expect(next).toBe([D, W.B].sort()[1]);
        const p2 = await call(url(`/autonomous_mode/members?limit=2&after=${next}`), 'GET', as(W.A));
        expect(p2.body).toMatchObject({ members: [{ userId: 'zz', enabled: false }], next: null });
        const q = await call(url('/autonomous_mode/members?q=zél'), 'GET', as(W.A));
        expect((q.body as { members: unknown[] }).members).toHaveLength(1);
        for (const bad of ['limit=0', 'limit=101', 'limit=abc', 'q=a&q=b', `q=${'x'.repeat(101)}`]) {
            expect((await call(url(`/autonomous_mode/members?${bad}`), 'GET', as(W.A))).status).toBe(400);
        }
    });

    test('GET : jamais plus de 100 membres par réponse, même avec 1 000 membres', async () => {
        policyRow('autonomous_mode', 'list');
        for (let i = 0; i < 1000; i++) fake.seed('aiFeaturePolicyMember', { orgId: W.O1, feature: 'autonomous_mode', userId: `m${String(i).padStart(4, '0')}` });
        const r = await call(url('/autonomous_mode/members?limit=100'), 'GET', as(W.A));
        expect((r.body as { members: unknown[] }).members).toHaveLength(100);
        expect((r.body as { next: string }).next).toBe('m0099');
    });

    test('404 : fonctionnalité inconnue ou réservée (aucun écran, aucune liste)', async () => {
        for (const f of ['inconnue', 'rich_push']) {
            expect((await call(url(`/${f}/members`), 'GET', as(W.A))).status).toBe(404);
            expect((await call(url(`/${f}/members`), 'POST', as(W.A), { userIds: [W.B] })).status).toBe(404);
            expect((await call(url(`/${f}/members/remove`), 'POST', as(W.A), { userIds: [W.B] })).status).toBe(404);
            expect((await call(url(`/${f}/events`), 'GET', as(W.A))).status).toBe(404);
        }
    });
});

describe('journal', () => {
    test('du plus récent au plus ancien, par pages, filtré sur l\'org et la fonctionnalité', async () => {
        for (let i = 0; i < 5; i++) {
            fake.seed('aiFeaturePolicyEvent', { id: `e${i}`, orgId: W.O1, feature: 'autonomous_mode', type: 'member_added', actorId: W.A, userId: W.B });
            fake.advance(1000);
        }
        fake.seed('aiFeaturePolicyEvent', { id: 'autre-org', orgId: W.O2, feature: 'autonomous_mode', type: 'mode_changed', actorId: W.C });
        fake.seed('aiFeaturePolicyEvent', { id: 'autre-feat', orgId: W.O1, feature: 'runtime_mode', type: 'mode_changed', actorId: W.A });
        const p1 = await call(url('/autonomous_mode/events?limit=2'), 'GET', as(W.A));
        expect((p1.body as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(['e4', 'e3']);
        expect((p1.body as { next: string }).next).toBe('e3');
        const p2 = await call(url('/autonomous_mode/events?limit=2&before=e3'), 'GET', as(W.A));
        expect((p2.body as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(['e2', 'e1']);
        const p3 = await call(url('/autonomous_mode/events?limit=2&before=e1'), 'GET', as(W.A));
        expect(p3.body).toMatchObject({ events: [{ id: 'e0' }], next: null });
        // un curseur d'une autre org n'existe pas ici
        expect((await call(url('/autonomous_mode/events?before=autre-org'), 'GET', as(W.A))).status).toBe(400);
        expect((await call(url('/autonomous_mode/events?limit=101'), 'GET', as(W.A))).status).toBe(400);
    });
});

describe('/me et opt-in', () => {
    test('GET /me : allowed, enabled, warningVersion par fonctionnalité active', async () => {
        const r = await call(url('/me'), 'GET', as(W.B));
        expect(r.status).toBe(200);
        expect((r.body as { features: unknown[] }).features).toEqual([
            { feature: 'autonomous_mode', allowed: false, enabled: false, warningVersion: AUTONOMY_WARNING_VERSION },
            { feature: 'runtime_mode', allowed: false, enabled: false, warningVersion: null },
            { feature: 'tool_auto_accept', allowed: true, enabled: true, warningVersion: null },
            { feature: 'web_access', allowed: false, enabled: false, warningVersion: WEB_ACCESS_WARNING_VERSION, provider: null, via: 'runtime' },
            { feature: 'subagents', allowed: false, enabled: false, warningVersion: null },
            { feature: 'agent_memory', allowed: false, enabled: false, warningVersion: null },
            { feature: 'personal_ai_providers', allowed: false, enabled: false, warningVersion: null },
            { feature: 'call_transcription', allowed: true, enabled: true, warningVersion: null },
            { feature: 'voice_note_transcription', allowed: true, enabled: true, warningVersion: null },
            { feature: 'cloud_transcription', allowed: false, enabled: false, warningVersion: null },
        ]);
    });

    test('PUT opt-in : 403 feature_not_allowed sans autorisation, 200 avec ; le serveur répond enabled: false si l\'avertissement a changé', async () => {
        expect(await call(url('/me/autonomous_mode/opt-in'), 'PUT', as(W.B), { warningVersion: AUTONOMY_WARNING_VERSION })).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        policyRow('autonomous_mode', 'all');
        expect(await call(url('/me/autonomous_mode/opt-in'), 'PUT', as(W.B), { warningVersion: AUTONOMY_WARNING_VERSION })).toEqual({ status: 200, body: { feature: 'autonomous_mode', enabled: true } });
        const me = await call(url('/me'), 'GET', as(W.B));
        expect((me.body as { features: Array<{ feature: string; enabled: boolean }> }).features[0]).toMatchObject({ allowed: true, enabled: true });
        fake.rows('aiFeatureOptIn')[0].warningVersion = 0;
        const stale = await call(url('/me'), 'GET', as(W.B));
        expect((stale.body as { features: Array<{ enabled: boolean }> }).features[0].enabled).toBe(false);
    });

    test('PUT opt-in 400 : warningVersion absent, < 1, non entier, version inconnue', async () => {
        policyRow('autonomous_mode', 'all');
        for (const body of [{}, { warningVersion: 0 }, { warningVersion: 1.5 }, { warningVersion: '1' }, { warningVersion: AUTONOMY_WARNING_VERSION + 1 }, undefined]) {
            expect(await call(url('/me/autonomous_mode/opt-in'), 'PUT', as(W.B), body)).toEqual({ status: 400, body: { error: 'invalid_body' } });
        }
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(0);
    });

    test('opt-in : 404 pour toute fonctionnalité sauf autonomous_mode (PUT et DELETE), réservées comprises', async () => {
        for (const f of ['runtime_mode', 'tool_auto_accept', 'subagents', 'agent_memory', 'personal_ai_providers', 'call_transcription', 'voice_note_transcription', 'inconnue']) {
            expect(await call(url(`/me/${f}/opt-in`), 'PUT', as(W.B), { warningVersion: 1 })).toEqual({ status: 404, body: { error: 'not_found' } });
            expect(await call(url(`/me/${f}/opt-in`), 'DELETE', as(W.B))).toEqual({ status: 404, body: { error: 'not_found' } });
        }
    });

    test('DELETE opt-in : 200 { enabled: false, revoked: [ids] }, pas de notification à l\'auteur', async () => {
        policyRow('autonomous_mode', 'all');
        fake.seed('aiFeatureOptIn', { orgId: W.O1, userId: W.B, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });
        fake.seed('aiRuntimeDelegation', {
            id: 'd-b', runtimeId: W.R1, orgId: W.O1, userId: W.B, scope: 'org', issuedAt: fake.now(), expiresAt: new Date(fake.now().getTime() + DAY),
            wrap: 'w', mandateSignature: 's', wrapHash: 'h', status: 'active', activeKey: `${W.B}:${W.R1}`, mandateVersion: 2, mode: 'auto',
        });
        const r = await call(url('/me/autonomous_mode/opt-in'), 'DELETE', as(W.B));
        expect(r).toEqual({ status: 200, body: { feature: 'autonomous_mode', enabled: false, revoked: ['d-b'] } });
        expect(fake.rows('aiRuntimeDelegation')[0]).toMatchObject({ status: 'revoked', revokedReason: 'autonomy_withdrawn' });
        expect(recorded.pushes).toEqual([]);
        // l'opt-in de l'utilisateur d'une autre org n'est jamais touché
        expect(fake.rows('aiFeatureOptIn')).toHaveLength(0);
    });

    test('DELETE n\'atteint que l\'opt-in de l\'appelant dans l\'org de l\'URL', async () => {
        fake.seed('aiFeatureOptIn', { orgId: W.O1, userId: D, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });
        fake.seed('aiFeatureOptIn', { orgId: W.O2, userId: W.A, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });
        fake.seed('aiFeatureOptIn', { orgId: W.O1, userId: W.A, feature: 'autonomous_mode', enabledAt: fake.now(), warningVersion: 1 });
        await call(url('/me/autonomous_mode/opt-in'), 'DELETE', as(W.A));
        expect(fake.rows('aiFeatureOptIn').map((o) => [o.orgId, o.userId]).sort()).toEqual([[W.O1, D], [W.O2, W.A]].sort());
    });
});

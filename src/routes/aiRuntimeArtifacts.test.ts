import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Prisma } from '@prisma/client';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startChannelApp, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { W, encMessage, gcm1, seedWorld } from '@/services/aiRuntime/conversationFixtures.js';
import { artifactDepositLimiter, inboxDepositLimiter } from '@/services/aiRuntime/conversationRateLimit.js';
import { ARTIFACT_META_MAX_CHARS, ARTIFACT_QUOTA, ARTIFACT_VALUE_MAX_CHARS } from '@/services/aiRuntime/artifactService.js';
import { RUNTIME_PLAN_BODY_LIMIT_BYTES, runtimeBodyLimit } from '@/services/aiRuntime/runtimeAuth.js';
import { isAiRuntimeUserApiPath, runtimeChannelLogPath } from '@/services/aiRuntime/runtimeHttpPolicy.js';
import { createAiRuntimeSessionsRouter } from './aiRuntimeSessions.js';
import { createRuntimeConversationsRouter } from './runtimeInternal/conversations.js';

// Artefacts (L03j, synco_ai_runtime/docs/plan/13) : dépôt par le runtime, liste et lecture par le propriétaire.
// Sur la FakeDb : la table `ai_chat_artifacts` et la colonne `artifactCount` n'existent pas encore en base (prisma db push).

let fake: FakeDb;
let users: TestServer;
let channel: TestServer;

const DAY = 86_400_000;
const DA = 'deleg-a';
const SES = 'conv-a';
const AUTH = 'auth-a';
const ART = '8e9f0a1b-2c3d-4e5f-8a6b-7c8d9e0f1a2b';
const ART2 = '9e9f0a1b-2c3d-4e5f-8a6b-7c8d9e0f1a2b';

const U = (p: string, org: string = W.O1, ses: string = SES) => `${users.url}/api/orgs/${org}/ai/sessions/${ses}${p}`;
const C = (p: string) => `${channel.url}/api/runtime/v1${p}`;
const asA: Record<string, string> = { 'x-test-user': W.A };
const asB: Record<string, string> = { 'x-test-user': W.B };
const H = { 'x-test-runtime': W.R1, 'x-test-org': W.O1, 'x-synco-auth': AUTH };

/** `gcm1:` suivi de `n` caractères b64 : forme acceptée si n est un multiple de 4 et ≥ 40. */
const filler = (n: number) => `gcm1:${'A'.repeat(n)}`;
const body = (o: Record<string, unknown> = {}) => ({ leaseEpoch: 1, id: ART, meta: gcm1('meta'), value: gcm1('value'), ...o });
const deposit = (b: unknown = body(), headers = H, ses = SES) => call(C(`/conversations/${ses}/artifacts`), 'POST', headers, b);
const rows = (): Row[] => fake.rows('aiChatArtifact');
const session = (id = SES): Row => fake.rows('aiChatSession').find((s) => s.id === id)!;

beforeEach(async () => {
    fake = new FakeDb();
    seedWorld(fake);
    inboxDepositLimiter.reset();
    artifactDepositLimiter.reset();
    const exp = new Date(fake.now().getTime() + DAY);
    fake.seed('aiRuntimeDelegation', {
        id: DA, userId: W.A, orgId: W.O1, runtimeId: W.R1, scope: 'org', issuedAt: fake.now(), expiresAt: exp, wrap: 'srd1.x',
        mandateSignature: 'sig', wrapHash: 'h', status: 'active', activeKey: `${W.A}:${W.R1}`,
    });
    for (const [id, userId, authId] of [[SES, W.A, AUTH], ['conv-b', W.B, 'auth-b']] as const) {
        fake.seed('aiChatSession', {
            id, userId, orgId: W.O1, regime: 'runtime', runtimeId: W.R1, status: 'running', encryptionScheme: 'conv-gcm1-v1',
            messages: JSON.stringify([encMessage('m1')]), title: gcm1('t'), rev: 1,
            leaseHolder: W.R1, leaseEpoch: 1, leaseExpiresAt: new Date(fake.now().getTime() + DAY),
        });
        fake.seed('aiSessionAuthorization', {
            id: authId, sessionId: id, activeSessionId: id, userId, orgId: W.O1, runtimeId: W.R1, delegationId: DA, expiresAt: exp,
        });
    }
    const t = makeTestDeps(fake, { policy: { toolPolicy: {} } });
    users = await startUserApp([['/api/orgs/:orgId/ai/sessions/:sessionId', createAiRuntimeSessionsRouter(t.deps)]]);
    channel = await startChannelApp([createRuntimeConversationsRouter(t.deps)]);
});
afterEach(async () => {
    await users.close();
    await channel.close();
});

describe('POST …/artifacts : dépôt par le runtime (13 §5.1)', () => {
    test('201 : meta et value stockés tels quels, size = longueur de value, compteur +1, aucun clair', async () => {
        const b = body();
        expect(await deposit(b)).toEqual({ status: 201, body: { id: ART } });
        expect(rows()).toHaveLength(1);
        expect(rows()[0]).toMatchObject({ sessionId: SES, artifactId: ART, meta: b.meta, value: b.value, size: b.value.length });
        expect(session().artifactCount).toBe(1);
        expect(Object.keys(rows()[0]).sort()).toEqual(['artifactId', 'createdAt', 'id', 'meta', 'sessionId', 'size', 'updatedAt', 'value']);
    });

    test('rejeu identique : 200, rien de réécrit, compteur inchangé ; autre valeur : 409 artifact_exists', async () => {
        await deposit();
        const before = JSON.stringify(rows());
        expect(await deposit()).toEqual({ status: 200, body: { id: ART } });
        expect(JSON.stringify(rows())).toBe(before);
        expect(session().artifactCount).toBe(1);
        expect((await deposit(body({ value: gcm1('autre') }))).body).toEqual({ error: 'artifact_exists' });
        expect((await deposit(body({ meta: gcm1('autre') }))).status).toBe(409);
        expect(rows()[0].value).toBe(gcm1('value'));
        expect(session().artifactCount).toBe(1);
    });

    test('le même identifiant est libre dans une autre conversation (unicité par conversation)', async () => {
        fake.seed('aiChatArtifact', { sessionId: 'conv-b', artifactId: ART, meta: gcm1('mB'), value: gcm1('vB'), size: 45 });
        expect((await deposit(body(), H)).status).toBe(201);
        expect(rows().map((r) => r.sessionId).sort()).toEqual(['conv-a', 'conv-b']);
        expect(rows().find((r) => r.sessionId === 'conv-b')!.value).toBe(gcm1('vB'));
    });

    test('formes refusées en 400 invalid_body : id non UUID, champ en trop, champ manquant, préfixe, base64', async () => {
        for (const bad of [
            body({ id: 'pas-un-uuid' }), body({ id: ART.toUpperCase() }), { ...body(), extra: 1 },
            { leaseEpoch: 1, id: ART, meta: gcm1('m') }, body({ meta: 'm'.repeat(60) }), body({ value: 'v'.repeat(60) }),
            body({ meta: 'gcm1:!!!' }), body({ leaseEpoch: -1 }), body({ leaseEpoch: 'x' }), 'texte', null,
        ]) {
            const r = await deposit(bad);
            expect([r.status, (r.body as { error: string }).error]).toEqual([400, 'invalid_body']);
        }
        expect(rows()).toHaveLength(0);
        expect(session().artifactCount).toBe(0);
    });

    // Vecteurs boundCases de 13 (vectors/artifacts.json).
    const BOUNDS: Array<[string, 'meta' | 'value', string, number, 201 | 400 | 413]> = [
        ['value de 349 569 caractères', 'value', 'gcm1:', 349_564, 201],
        ['value de 349 573 caractères', 'value', 'gcm1:', 349_568, 413],
        ['meta de 1 409 caractères', 'meta', 'gcm1:', 1404, 201],
        ['meta de 1 413 caractères', 'meta', 'gcm1:', 1408, 400],
        ['value sans préfixe gcm1:', 'value', '', 64, 400],
    ];
    for (const [name, field, prefix, fill, status] of BOUNDS) {
        test(`borne : ${name} → ${status}`, async () => {
            const r = await deposit(body({ [field]: `${prefix}${'A'.repeat(fill)}` }));
            expect(r.status).toBe(status);
            if (status === 413) expect(r.body).toEqual({ error: 'artifact_too_large' });
            expect(rows()).toHaveLength(status === 201 ? 1 : 0);
            expect(session().artifactCount).toBe(status === 201 ? 1 : 0);
        });
    }

    test('constantes de la spec', () => {
        expect(ARTIFACT_META_MAX_CHARS).toBe(1409);
        expect(ARTIFACT_VALUE_MAX_CHARS).toBe(349_569);
        expect(ARTIFACT_QUOTA).toBe(20);
        expect(filler(349_564).length).toBe(ARTIFACT_VALUE_MAX_CHARS);
    });

    test('quota : le 20e est accepté, le 21e refusé en 409 artifact_quota, sans ligne ni compteur de plus', async () => {
        session().artifactCount = 19;
        expect((await deposit(body({ id: ART }))).status).toBe(201);
        expect(session().artifactCount).toBe(20);
        expect(await deposit(body({ id: ART2 }))).toEqual({ status: 409, body: { error: 'artifact_quota' } });
        expect(rows()).toHaveLength(1);
        expect(session().artifactCount).toBe(20);
        // Un rejeu identique d'un artefact déjà déposé reste accepté au quota plein.
        expect((await deposit(body({ id: ART }))).status).toBe(200);
    });

    test('quota : un orphelin compte (le compteur ne redescend jamais, même sans ligne)', async () => {
        session().artifactCount = 20;
        expect((await deposit()).body).toEqual({ error: 'artifact_quota' });
    });

    test('quota : 20 dépôts successifs réussissent (au rythme du limiteur), le 21e est refusé', async () => {
        for (let i = 0; i < ARTIFACT_QUOTA; i++) {
            artifactDepositLimiter.reset();
            const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
            expect((await deposit(body({ id }))).status).toBe(201);
        }
        artifactDepositLimiter.reset();
        expect((await deposit(body({ id: ART }))).body).toEqual({ error: 'artifact_quota' });
        expect(rows()).toHaveLength(ARTIFACT_QUOTA);
    });

    test('débit : 10 dépôts par minute et par conversation, le 11e est refusé en 429 rt_rate_limited', async () => {
        for (let i = 0; i < 10; i++) {
            expect((await deposit(body({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }))).status).toBe(201);
        }
        expect(await deposit(body({ id: ART }))).toEqual({ status: 429, body: { error: 'rt_rate_limited' } });
        // Le compteur est propre à la conversation.
        expect(artifactDepositLimiter.take('conv-b')).toBe(true);
    });

    test('bail : mauvaise époque, bail expiré, autre détenteur → 409 lease_conflict, rien d’écrit', async () => {
        expect((await deposit(body({ leaseEpoch: 2 }))).body).toEqual({ error: 'lease_conflict' });
        session().leaseExpiresAt = new Date(fake.now().getTime() - 1000);
        expect((await deposit()).body).toEqual({ error: 'lease_conflict' });
        session().leaseExpiresAt = new Date(fake.now().getTime() + DAY);
        session().leaseHolder = 'autre-runtime';
        expect((await deposit()).body).toEqual({ error: 'lease_conflict' });
        expect(rows()).toHaveLength(0);
        expect(session().artifactCount).toBe(0);
    });

    test('régime : sans chiffrement conv-gcm1-v1 → 409 not_runtime ; repassée en local → refus', async () => {
        session().encryptionScheme = null;
        expect((await deposit()).body).toEqual({ error: 'not_runtime' });
        session().encryptionScheme = 'conv-gcm1-v1';
        session().regime = 'client';
        // Le retour en local révoque l'autorisation : refus par le contrôle d'autorisation, avant le service.
        expect((await deposit()).status).toBeGreaterThanOrEqual(403);
        expect(rows()).toHaveLength(0);
    });

    test('autorisation d’une autre conversation sur ce chemin : refusée, rien d’écrit', async () => {
        const r = await deposit(body(), { ...H, 'x-synco-auth': 'auth-b' }, SES);
        expect(r.status).toBe(403);
        expect(rows()).toHaveLength(0);
    });

    test('aucune route de lecture côté runtime', async () => {
        await deposit();
        expect((await call(C(`/conversations/${SES}/artifacts`), 'GET', H)).status).toBe(404);
        expect((await call(C(`/conversations/${SES}/artifacts/${ART}`), 'GET', H)).status).toBe(404);
    });

    test('plafond de corps 1 Mio pour le dépôt, journal sans identifiant, chemin du compteur utilisateur', () => {
        expect(runtimeBodyLimit('POST', `/api/runtime/v1/conversations/${SES}/artifacts`)).toBe(RUNTIME_PLAN_BODY_LIMIT_BYTES);
        expect(runtimeBodyLimit('GET', `/api/runtime/v1/conversations/${SES}/artifacts`)).toBe(256 * 1024);
        expect(runtimeChannelLogPath(`/api/runtime/v1/conversations/${SES}/artifacts`)).toBe('/api/runtime/v1/conversations/:id/artifacts');
        expect(isAiRuntimeUserApiPath(`/sessions/${SES}/artifacts`)).toBe(true);
        expect(isAiRuntimeUserApiPath(`/sessions/${SES}/artifacts/${ART}`)).toBe(true);
    });
});

describe('GET …/artifacts : liste et lecture, propriétaire seulement (13 §5.2)', () => {
    beforeEach(async () => {
        await deposit(body({ id: ART, meta: gcm1('m1'), value: gcm1('v1') }));
        await deposit(body({ id: ART2, meta: gcm1('m2'), value: gcm1('v2') }));
        // Un artefact de la conversation de B, avec le même identifiant que l'un des nôtres.
        fake.seed('aiChatArtifact', { sessionId: 'conv-b', artifactId: ART, meta: gcm1('mB'), value: gcm1('vB'), size: 45 });
        rows().find((r) => r.artifactId === ART2)!.createdAt = new Date(fake.now().getTime() + 1000);
    });

    test('liste : métadonnées chiffrées, taille, date, sans value, par date croissante, no-store', async () => {
        const res = await fetch(U('/artifacts'), { headers: asA });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const j = (await res.json()) as { items: Array<Record<string, unknown>> };
        expect(j.items.map((i) => i.id)).toEqual([ART, ART2]);
        expect(j.items[0]).toEqual({ id: ART, meta: gcm1('m1'), size: gcm1('v1').length, createdAt: expect.any(String) });
        expect(JSON.stringify(j)).not.toContain(gcm1('v1'));
    });

    test('lecture : id, meta et value ; no-store', async () => {
        const res = await fetch(U(`/artifacts/${ART2}`), { headers: asA });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ id: ART2, meta: gcm1('m2'), value: gcm1('v2') });
    });

    test('lisible après retour en local (quel que soit le régime)', async () => {
        session().regime = 'client';
        expect((await call(U('/artifacts'), 'GET', asA)).status).toBe(200);
        expect((await call(U(`/artifacts/${ART}`), 'GET', asA)).status).toBe(200);
    });

    test('un autre utilisateur de l’org : 404 partout, même réponse que pour un inconnu', async () => {
        const unknown = await call(U('/artifacts/00000000-0000-4000-8000-00000000ffff'), 'GET', asA);
        expect(unknown).toEqual({ status: 404, body: { error: 'not_found' } });
        expect(await call(U('/artifacts', W.O1, SES), 'GET', asB)).toEqual({ status: 404, body: { error: 'not_found' } });
        expect(await call(U(`/artifacts/${ART}`, W.O1, SES), 'GET', asB)).toEqual(unknown);
        expect(await call(U(`/artifacts/${ART2}`, W.O1, SES), 'GET', asB)).toEqual(unknown);
    });

    test('une autre org dans le chemin : 404', async () => {
        expect((await call(U('/artifacts', W.O2), 'GET', asA)).status).toBe(404);
        expect((await call(U(`/artifacts/${ART}`, W.O2), 'GET', asA)).status).toBe(404);
    });

    test('un artefact d’une autre conversation n’est pas atteignable par la mienne', async () => {
        // ART2 n'existe que dans conv-a ; A ne peut ni le lire par conv-b (pas sa conversation) ni voir celui de B.
        expect((await call(U(`/artifacts/${ART2}`, W.O1, 'conv-b'), 'GET', asA)).status).toBe(404);
        const mine = (await call(U(`/artifacts/${ART}`), 'GET', asA)).body as { value: string };
        expect(mine.value).toBe(gcm1('v1'));
        const theirs = (await call(U(`/artifacts/${ART}`, W.O1, 'conv-b'), 'GET', asB)).body as { value: string };
        expect(theirs.value).toBe(gcm1('vB'));
    });

    test('identifiant mal formé : 404', async () => {
        expect((await call(U('/artifacts/..%2Fplans'), 'GET', asA)).status).toBe(404);
        expect((await call(U('/artifacts/x'), 'GET', asA)).status).toBe(404);
    });

    test('20 éléments au plus', async () => {
        for (let i = 0; i < 25; i++) {
            fake.seed('aiChatArtifact', { sessionId: SES, artifactId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, meta: gcm1('m'), value: gcm1('v'), size: 45 });
        }
        const j = (await call(U('/artifacts'), 'GET', asA)).body as { items: unknown[] };
        expect(j.items).toHaveLength(20);
    });
});

describe('schéma : cascade avec la conversation (13 §4.3)', () => {
    test('AiChatArtifact.session : onDelete Cascade, unique (sessionId, artifactId), meta et value chiffrés', () => {
        const model = Prisma.dmmf.datamodel.models.find((m) => m.name === 'AiChatArtifact')!;
        const rel = model.fields.find((f) => f.name === 'session')!;
        expect(rel.relationOnDelete).toBe('Cascade');
        expect(model.uniqueFields).toContainEqual(['sessionId', 'artifactId']);
        expect(model.fields.map((f) => f.name).sort()).toEqual(['artifactId', 'createdAt', 'meta', 'pk', 'session', 'sessionId', 'size', 'value']);
    });
});

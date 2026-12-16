import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { FakeDb, type Row } from '@/services/aiRuntime/conversationTestkit.js';
import { call, makeTestDeps, startUserApp, type TestServer } from '@/services/aiRuntime/conversationTestApp.js';
import { isFeatureAllowed } from '@/services/aiRuntime/featurePolicy.js';
import { writeVerdict } from '@/services/keyRotation/logic.js';
import { createCallTranscriptionsRouter } from './callTranscriptions.js';
import {
    AUTO_STOP_MS,
    INFO_FILE_NAME,
    LEASE_MS,
    MERGED_FILE_NAME,
    PARTICIPANT_MAX,
    SEGMENT_MAX,
    type TranscriptionEvent,
} from '@/services/callTranscripts/callTranscriptContract.js';
import {
    revokeTranscriptAccess,
    sweepActiveTranscripts,
    transcriptionForToken,
    type TranscriptDeps,
} from '@/services/callTranscripts/callTranscriptService.js';

// Transcription des appels (L19a) sur la base en mémoire. La garde de rotation est celle du dépôt (`writeVerdict`,
// logique pure rejouée par les vecteurs de rotation) appliquée aux lignes en mémoire : `guardThreadWriteTx` réel importe
// Prisma et Socket.IO.

const O1 = 'org-1';
const O2 = 'org-2';
const S1 = 'space-1';
const A = 'user-a'; // propriétaire de l'org
const B = 'user-b';
const C = 'user-c';
const D = 'user-d'; // membre de l'espace, pas du salon privé
const X = 'user-x'; // autre org
const T = 'thread-vocal';
const T_PRIVATE = 'thread-private';
const T_TEXT = 'thread-text';
const T_NOKEY = 'thread-nokey';
const CT = (n = 40) => `gcm1:${'A'.repeat(n)}`;

let fake: FakeDb;
let server: TestServer;
let notified: Array<{ users: string[]; event: TranscriptionEvent }>;
let rights: Array<{ users: string[]; spaceId: string | null; folderId: string }>;
let guardCalls: string[];
let room: string[] | null;
let deps: TranscriptDeps;

const as = (u: string) => ({ 'x-test-user': u });
const base = (t = T, org = O1) => `${server.url}/api/orgs/${org}/threads/${t}/call-transcriptions`;
const rows = (m: string): Row[] => fake.rows(m);
const tr = (): Row => rows('callTranscript')[0]!;

beforeEach(async () => {
    fake = new FakeDb();
    notified = [];
    rights = [];
    guardCalls = [];
    room = [A, B, C];
    fake.seed('organization', { id: O1, ownerId: A });
    fake.seed('organization', { id: O2, ownerId: X });
    for (const [org, u, role] of [[O1, A, 'ADMIN'], [O1, B, 'MEMBER'], [O1, C, 'MEMBER'], [O1, D, 'MEMBER'], [O2, X, 'ADMIN']] as const) fake.seed('orgMember', { organizationId: org, userId: u, role });
    fake.seed('workSpace', { id: S1, orgId: O1, membersId: [A, B, C, D] });
    fake.seed('thread', { id: T, workspaceId: S1, type: 'vocal', membersId: [A, B, C], ownerId: A, keyVersion: 1 });
    fake.seed('thread', { id: T_PRIVATE, workspaceId: S1, type: 'vocal', isPrivate: true, membersId: [A, B], ownerId: A });
    fake.seed('thread', { id: T_TEXT, workspaceId: S1, type: 'text', membersId: [A, B, C], ownerId: A });
    fake.seed('thread', { id: T_NOKEY, workspaceId: S1, type: 'vocal', membersId: [A, B, C], ownerId: A });
    for (const t of [T, T_PRIVATE, T_TEXT]) for (const u of [A, B, C]) fake.seed('threadKey', { threadId: t, userId: u, version: 1 });
    fake.seed('aiFeaturePolicy', { orgId: O1, feature: 'call_transcription', mode: 'all' });
    fake.seed('role', { orgId: O1, name: 'MEMBER' });
    fake.seed('role', { orgId: O1, name: 'ADMIN' });

    const base0 = makeTestDeps(fake).deps;
    deps = {
        db: async () => fake.asDb(),
        now: () => fake.now(),
        requireThreadAccess: (userId, threadId) => base0.requireThreadAccess(userId, threadId),
        isFeatureAllowed: async (db, orgId, userId) => (await isFeatureAllowed(db, orgId, userId, 'call_transcription', fake.now())).allowed,
        async guardThreadWriteTx(db, threadId, keyVersion) {
            guardCalls.push(threadId);
            const t = await db.thread.findUnique({ where: { id: threadId }, select: { keyVersion: true } });
            const pending = await (db as unknown as ReturnType<FakeDb['asDb']>).e2eeKeyRotation.findFirst({ where: { kind: 'thread', ref: threadId, fromVersion: t!.keyVersion, completedAt: null } });
            const verdict = writeVerdict({ current: t!.keyVersion, pending: pending !== null, keyVersion });
            if (verdict !== 'ok') return { ok: false, status: verdict === 'invalid_body' ? 400 : 409, error: verdict };
            return { ok: true, version: t!.keyVersion };
        },
        roomParticipants: async () => room,
        isInRoom: async (_threadId, userId) => room?.includes(userId) ?? false,
        notify: (users, event) => void notified.push({ users, event }),
        afterRightsChanged: (users, spaceId, folderId) => void rights.push({ users, spaceId, folderId }),
    };
    server = await startUserApp([['/api/orgs/:orgId/threads/:threadId/call-transcriptions', createCallTranscriptionsRouter(deps)]]);
});
afterEach(async () => {
    await server.close();
});

const start = (u = B, t = T, body: unknown = { keyVersion: 1 }) => call(base(t) + '/', 'POST', as(u), body);
const id = (): string => String(tr().id);
const url = (path: string, t = T) => `${base(t)}/${id()}${path}`;
const accept = (u: string, accepted = true) => call(url('/consent'), 'POST', as(u), { accepted });
const seg = (u: string, seq: number, extra: Record<string, unknown> = {}) => call(url('/segments'), 'POST', as(u), { seq, keyVersion: 1, ciphertext: CT(40 + seq), ...extra });
const rotationPending = () => fake.seed('e2eeKeyRotation', { kind: 'thread', ref: T, fromVersion: 1, orgId: O1, reason: 'member_removed' });

/** B démarre, A et C arrivent, tous acceptent sauf C (sans réponse). */
async function ongoing() {
    expect((await start()).status).toBe(201);
    expect((await call(url('/presence'), 'POST', as(A), { present: true })).status).toBe(200);
    expect((await call(url('/presence'), 'POST', as(C), { present: true })).status).toBe(200);
    expect((await accept(B)).status).toBe(200);
    expect((await accept(A)).status).toBe(200);
}

describe('accès au salon', () => {
    test('sans jeton, hors org, salon d\'une autre org, salon privé : refus ; rien n\'est créé', async () => {
        expect((await call(base() + '/', 'POST', {}, { keyVersion: 1 })).status).toBe(403);
        expect((await start(X)).status).toBe(403);
        // Le salon n'appartient pas à l'org de l'URL : 404, sans confirmer l'existence
        expect((await call(base(T, O2) + '/', 'POST', as(X), { keyVersion: 1 })).status).toBe(404);
        // D est membre de l'espace mais pas du salon privé
        expect((await start(D, T_PRIVATE)).status).toBe(403);
        expect(rows('callTranscript')).toHaveLength(0);
    });
});

describe('démarrage (4.1)', () => {
    test('politique fermée : 403 feature_not_allowed ; liste : seulement les personnes listées', async () => {
        fake.rows('aiFeaturePolicy')[0]!.mode = 'none';
        expect(await start()).toEqual({ status: 403, body: { error: 'feature_not_allowed' } });
        fake.rows('aiFeaturePolicy')[0]!.mode = 'list';
        fake.seed('aiFeaturePolicyMember', { orgId: O1, feature: 'call_transcription', userId: B });
        expect((await start(C)).status).toBe(403);
        expect((await start(B)).status).toBe(201);
    });

    test('salon texte : 409 thread_not_vocal ; salon sans ThreadKey : 409 thread_not_encrypted ; sans copie de la clé : 409 thread_key_missing', async () => {
        expect((await start(B, T_TEXT)).body).toEqual({ error: 'thread_not_vocal' });
        expect((await start(B, T_NOKEY)).body).toEqual({ error: 'thread_not_encrypted' });
        fake.seed('threadKey', { threadId: T_NOKEY, userId: A, version: 1 });
        expect((await start(B, T_NOKEY)).body).toEqual({ error: 'thread_key_missing' });
        expect(rows('callTranscript')).toHaveLength(0);
    });

    test('crée l\'état actif, le démarreur est participant, les personnes de la salle sont prévenues ; un seul actif par salon', async () => {
        const r = await start();
        expect(r.status).toBe(201);
        expect(r.body).toMatchObject({ status: 'active', startedBy: B, folderId: null });
        expect(tr()).toMatchObject({ orgId: O1, threadId: T, livekitRoom: T, startedBy: B, status: 'active', activeKey: T });
        expect(rows('callTranscriptParticipant')).toMatchObject([{ userId: B, consent: 'pending' }]);
        expect(notified[0]!.event).toMatchObject({ type: 'started', threadId: T });
        expect(notified[0]!.users.sort()).toEqual([A, B, C]);
        expect(await start(C)).toEqual({ status: 409, body: { error: 'transcription_active' } });
        expect(rows('callTranscript')).toHaveLength(1);
    });

    test('salon d\'organisation sans espace : 409 thread_no_space, rien n\'est créé (revue M9)', async () => {
        fake.seed('thread', { id: 'thread-org', organizationId: O1, type: 'vocal', membersId: [A, B], ownerId: A, keyVersion: 1 });
        for (const u of [A, B]) fake.seed('threadKey', { threadId: 'thread-org', userId: u, version: 1 });
        expect(await start(B, 'thread-org')).toEqual({ status: 409, body: { error: 'thread_no_space' } });
        expect(rows('callTranscript')).toHaveLength(0);
    });

    test('corps invalide ou champ en trop : 400', async () => {
        for (const body of [{}, { keyVersion: 0 }, { keyVersion: '1' }, { keyVersion: 1, orgId: O2 }]) expect((await start(B, T, body)).status).toBe(400);
        expect(rows('callTranscript')).toHaveLength(0);
    });

    test('garde de rotation : rotation exigée ou clé périmée refusent le démarrage, sans rien écrire (échoue sans guardThreadWriteTx)', async () => {
        const stale = await start(B, T, { keyVersion: 2 });
        expect(stale).toEqual({ status: 409, body: { error: 'key_rotated' } });
        rotationPending();
        expect(await start()).toEqual({ status: 409, body: { error: 'key_rotation_required' } });
        expect(guardCalls).toEqual([T, T]);
        expect(rows('callTranscript')).toHaveLength(0);
        expect(rows('callTranscriptParticipant')).toHaveLength(0);
    });
});

describe('consentement (4.2) et segments (4.4, 4.6)', () => {
    test('sans accord : 403 consent_required ; accord : 201 ; refus en cours d\'appel : de nouveau 403 (échoue sans le contrôle de consentement)', async () => {
        await ongoing();
        // C n'a pas répondu
        expect(await seg(C, 0)).toEqual({ status: 403, body: { error: 'consent_required' } });
        expect((await seg(B, 0)).status).toBe(201);
        expect((await accept(B, false)).body).toMatchObject({ consent: 'refused' });
        expect(await seg(B, 1)).toEqual({ status: 403, body: { error: 'consent_required' } });
        expect((await accept(B)).status).toBe(200); // « Reprendre »
        expect((await seg(B, 1)).status).toBe(201);
        expect(rows('callTranscriptSegment').map((s) => [s.speakerUserId, s.seq])).toEqual([[B, 0], [B, 1]]);
        expect(tr().segmentCount).toBe(2);
    });

    test('speakerUserId : autre que l\'appelant 403 speaker_mismatch, sans rien écrire ; l\'orateur stocké est toujours l\'appelant', async () => {
        await ongoing();
        expect(await seg(B, 0, { speakerUserId: A })).toEqual({ status: 403, body: { error: 'speaker_mismatch' } });
        expect(rows('callTranscriptSegment')).toHaveLength(0);
        expect((await seg(B, 0, { speakerUserId: B })).status).toBe(201);
        expect((await seg(A, 0)).status).toBe(201); // même seq, autre orateur : permis
        expect(rows('callTranscriptSegment').map((s) => s.speakerUserId).sort()).toEqual([A, B]);
    });

    test('un non-participant (même membre du salon), un ancien membre ou une autre org ne peuvent rien écrire', async () => {
        await ongoing();
        expect(await call(url('/segments'), 'POST', as(C), { seq: 0, keyVersion: 1, ciphertext: CT() })).toEqual({ status: 403, body: { error: 'consent_required' } });
        fake.seed('threadKey', { threadId: T, userId: D, version: 1 });
        expect((await call(url('/segments'), 'POST', as(D), { seq: 0, keyVersion: 1, ciphertext: CT() })).status).toBe(403); // D : ni salon ni accord
        expect((await call(url('/segments'), 'POST', as(X), { seq: 0, keyVersion: 1, ciphertext: CT() })).status).toBe(403);
        expect(rows('callTranscriptSegment')).toHaveLength(0);
    });

    test('garde de rotation sur chaque segment : rotation exigée, version périmée ; rien n\'est écrit ni compté', async () => {
        await ongoing();
        expect((await seg(B, 0)).status).toBe(201);
        rotationPending();
        expect(await seg(B, 1)).toEqual({ status: 409, body: { error: 'key_rotation_required' } });
        expect(await seg(B, 2, { keyVersion: 7 })).toEqual({ status: 409, body: { error: 'key_rotation_required' } });
        expect(rows('callTranscriptSegment')).toHaveLength(1);
        expect(tr().segmentCount).toBe(1);
        fake.rows('e2eeKeyRotation').length = 0;
        expect(await seg(B, 2, { keyVersion: 7 })).toEqual({ status: 409, body: { error: 'key_rotated' } });
    });

    test('même segment renvoyé : 200 sans doublon ; autre contenu pour le même seq : 409 segment_exists', async () => {
        await ongoing();
        const body = { seq: 3, keyVersion: 1, ciphertext: CT(60) };
        expect((await call(url('/segments'), 'POST', as(B), body)).status).toBe(201);
        expect((await call(url('/segments'), 'POST', as(B), body)).status).toBe(200);
        expect(await call(url('/segments'), 'POST', as(B), { ...body, ciphertext: CT(61) })).toEqual({ status: 409, body: { error: 'segment_exists' } });
        expect(rows('callTranscriptSegment')).toHaveLength(1);
        expect(tr().segmentCount).toBe(1);
    });

    test('formats : pas un gcm1, plus de 6 Kio, champ en trop, seq négatif : 400', async () => {
        await ongoing();
        for (const body of [
            { seq: 0, keyVersion: 1, ciphertext: '{"text":"clair"}' },
            { seq: 0, keyVersion: 1, ciphertext: 'gcm1:' + 'A'.repeat(6 * 1024) },
            { seq: 0, keyVersion: 1, ciphertext: CT(), kind: 'draft' },
            { seq: -1, keyVersion: 1, ciphertext: CT() },
        ]) expect((await call(url('/segments'), 'POST', as(B), body)).status).toBe(400);
        expect((await call(url('/segments'), 'POST', as(B), { seq: 0, keyVersion: 1, ciphertext: 'gcm1:' + 'A'.repeat(6 * 1024 - 5) })).status).toBe(201);
    });

    test('plafond de 20 000 segments : 409 segment_limit', async () => {
        await ongoing();
        tr().segmentCount = SEGMENT_MAX;
        expect(await seg(B, 0)).toEqual({ status: 409, body: { error: 'segment_limit' } });
        expect(rows('callTranscriptSegment')).toHaveLength(0);
    });

    test('transcription arrêtée : plus de segment ni de consentement', async () => {
        await ongoing();
        expect((await call(url('/stop'), 'POST', as(B))).status).toBe(200);
        expect(await seg(B, 0)).toEqual({ status: 409, body: { error: 'transcription_not_active' } });
        expect(await accept(A)).toEqual({ status: 409, body: { error: 'transcription_not_active' } });
    });

    test('appareil incapable : le signal est enregistré, il n\'est pas un accord', async () => {
        await ongoing();
        expect((await call(url('/consent'), 'POST', as(C), { deviceUnable: true })).body).toEqual({ consent: 'pending', deviceUnable: true });
        expect(await seg(C, 0)).toEqual({ status: 403, body: { error: 'consent_required' } });
        expect((await call(url('/consent'), 'POST', as(C), {})).status).toBe(400);
        expect((await call(url('/consent'), 'POST', as(C), { accepted: 'oui' })).status).toBe(400);
    });

    test('lecture paginée : participants seulement, par 500 au plus, après un curseur', async () => {
        await ongoing();
        for (let i = 0; i < 3; i++) await seg(B, i);
        const page = await call(url('/segments?limit=2'), 'GET', as(A));
        expect(page.status).toBe(200);
        const body = page.body as { segments: Row[]; next: number | null };
        expect(body.segments.map((s) => s.seq)).toEqual([0, 1]);
        expect(body.segments[0]).toMatchObject({ speakerUserId: B, keyVersion: 1 });
        expect(body.next).not.toBeNull();
        const rest = (await call(url(`/segments?after=${body.next}`), 'GET', as(A))).body as { segments: Row[]; next: number | null };
        expect(rest.segments.map((s) => s.seq)).toEqual([2]);
        expect(rest.next).toBeNull();
        expect((await call(url('/segments?limit=501'), 'GET', as(A))).status).toBe(400);
        // D est membre de l'espace mais ni du salon ni participant ; C est du salon mais n'a jamais été ajoutée comme participante ? (elle l'est : présence)
        expect((await call(url('/segments'), 'GET', as(D))).status).toBe(403);
        fake.rows('callTranscriptParticipant').splice(0, fake.rows('callTranscriptParticipant').length, ...fake.rows('callTranscriptParticipant').filter((p) => p.userId !== C));
        expect((await call(url('/segments'), 'GET', as(C))).status).toBe(403);
    });
});

describe('inscription : seulement dans la salle LiveKit (revue I2)', () => {
    test('présence ou consentement sans être dans la salle : 403 not_in_call, aucune ligne ; dans la salle : inscrit (échoue sans la confirmation LiveKit)', async () => {
        await ongoing();
        fake.rows('thread').find((t) => t.id === T)!.membersId = [A, B, C, D];
        fake.seed('threadKey', { threadId: T, userId: D, version: 1 });
        expect(await call(url('/presence'), 'POST', as(D), { present: true })).toEqual({ status: 403, body: { error: 'not_in_call' } });
        expect(await accept(D)).toEqual({ status: 403, body: { error: 'not_in_call' } });
        expect(await call(url('/consent'), 'POST', as(D), { deviceUnable: true })).toEqual({ status: 403, body: { error: 'not_in_call' } });
        expect(rows('callTranscriptParticipant').map((p) => p.userId)).not.toContain(D);
        room = [A, B, C, D];
        expect((await accept(D)).status).toBe(200);
        expect(rows('callTranscriptParticipant').map((p) => p.userId)).toContain(D);
    });

    test('serveur d\'appel muet : aucune inscription (échec fermé) ; un participant déjà présent n\'a pas besoin de la preuve', async () => {
        await ongoing();
        room = null;
        fake.rows('thread').find((t) => t.id === T)!.membersId = [A, B, C, D];
        expect((await call(url('/presence'), 'POST', as(D), { present: true })).status).toBe(403);
        expect((await accept(C)).status).toBe(200); // C est inscrite et présente
    });

    test('un participant parti, revenu sans être dans la salle, n\'est pas remis présent', async () => {
        await ongoing();
        await call(url('/presence'), 'POST', as(C), { present: false });
        room = [A, B];
        expect((await call(url('/presence'), 'POST', as(C), { present: true })).status).toBe(403);
        expect(rows('callTranscriptParticipant').find((p) => p.userId === C)!.lastLeftAt).not.toBeNull();
    });

    test('le démarreur est inscrit au démarrage s\'il est dans la salle, sinon il attend sa présence', async () => {
        room = [A];
        expect((await start(B)).status).toBe(201);
        expect(rows('callTranscriptParticipant')).toHaveLength(0);
        expect((await call(url('/presence'), 'POST', as(B), { present: true })).status).toBe(403);
        room = [A, B];
        expect((await call(url('/presence'), 'POST', as(B), { present: true })).status).toBe(200);
        expect(rows('callTranscriptParticipant').map((p) => p.userId)).toEqual([B]);
    });
});

describe('arrêt, présence, état', () => {
    test('arrêt : l\'auteur ou un gestionnaire du salon ; un autre membre : 403 ; deux arrêts : 409', async () => {
        await ongoing();
        expect((await call(url('/stop'), 'POST', as(C))).status).toBe(403);
        expect(tr().status).toBe('active');
        expect((await call(url('/stop'), 'POST', as(A))).status).toBe(200); // propriétaire de l'org
        expect(tr()).toMatchObject({ status: 'finalizing', endedBy: A, activeKey: null });
        expect(await call(url('/stop'), 'POST', as(B))).toEqual({ status: 409, body: { error: 'transcription_not_active' } });
    });

    test('à l\'arrêt, le bail va à l\'auteur s\'il est là, sinon au dernier arrivé qui a la clé ; personne : pas de bail', async () => {
        await ongoing();
        await call(url('/stop'), 'POST', as(B));
        expect(tr().finalizerUserId).toBe(B);
        expect((tr().finalizerLeaseUntil as Date).getTime()).toBe(fake.now().getTime() + LEASE_MS);
        // l'auteur est parti avant l'arrêt
        rows('callTranscript').length = 0;
        rows('callTranscriptParticipant').length = 0;
        await start(B);
        await call(url('/presence'), 'POST', as(A), { present: true });
        fake.advance(1000);
        await call(url('/presence'), 'POST', as(C), { present: true });
        await call(url('/presence'), 'POST', as(B), { present: false });
        await call(url('/stop'), 'POST', as(A));
        expect(tr().finalizerUserId).toBe(C);
        // personne n'est connecté
        rows('callTranscript').length = 0;
        rows('callTranscriptParticipant').length = 0;
        await start(B);
        expect((await call(url('/presence'), 'POST', as(B), { present: false })).body).toEqual({ stopped: true });
        expect(tr()).toMatchObject({ status: 'finalizing', endedBy: null, finalizerUserId: null, finalizerLeaseUntil: null });
    });

    test('le départ du dernier participant arrête la transcription ; un départ parmi d\'autres, non', async () => {
        await ongoing();
        expect((await call(url('/presence'), 'POST', as(C), { present: false })).body).toEqual({ stopped: false });
        expect((await call(url('/presence'), 'POST', as(A), { present: false })).body).toEqual({ stopped: false });
        expect((await call(url('/presence'), 'POST', as(B), { present: false })).body).toEqual({ stopped: true });
        expect(tr().status).toBe('finalizing');
        expect((await call(url('/presence'), 'POST', as(A), { present: true })).status).toBe(409);
        expect((await call(url('/presence'), 'POST', as(D), { present: false })).status).toBe(404); // D a accès au salon, mais n'a jamais été présente
    });

    test('un membre retiré du salon (clé supprimée), même auteur du démarrage, ne reçoit plus les évènements (revue M1, échoue sans le filtre de clé)', async () => {
        await ongoing();
        fake.setTable('threadKey', rows('threadKey').filter((k) => !(k.threadId === T && k.userId === B)));
        notified.length = 0;
        expect((await accept(A, false)).status).toBe(200);
        expect(notified[notified.length - 1]!.event.type).toBe('consent');
        expect(notified[notified.length - 1]!.users.sort()).toEqual([A, C]);
    });

    test('le retrait d\'un membre du salon le marque parti des transcriptions en cours, pas des autres ni des terminées (revue M1)', async () => {
        await ongoing();
        fake.seed('callTranscript', { orgId: O1, threadId: T_PRIVATE, livekitRoom: T_PRIVATE, startedBy: B, startedAt: fake.now(), status: 'done', folderId: 'f-x' });
        fake.seed('callTranscriptParticipant', { transcriptId: rows('callTranscript')[1]!.id, userId: B, firstJoinedAt: fake.now() });
        await revokeTranscriptAccess(fake.asDb(), [T, T_PRIVATE], [B]);
        const left = (u: string, tid: unknown) => rows('callTranscriptParticipant').find((p) => p.userId === u && p.transcriptId === tid)!.lastLeftAt;
        expect(left(B, id())).not.toBeNull();
        expect(left(A, id())).toBeNull();
        expect(left(B, rows('callTranscript')[1]!.id)).toBeNull();
    });

    test('200 participants au plus : le suivant reçoit 409 participant_limit', async () => {
        await ongoing();
        for (let i = 0; rows('callTranscriptParticipant').length < PARTICIPANT_MAX; i++) fake.seed('callTranscriptParticipant', { transcriptId: id(), userId: `extra-${i}`, firstJoinedAt: fake.now() });
        fake.seed('threadKey', { threadId: T, userId: D, version: 1 });
        fake.rows('thread').find((t) => t.id === T)!.membersId = [A, B, C, D];
        room = [A, B, C, D];
        expect((await call(url('/presence'), 'POST', as(D), { present: true })).body).toEqual({ error: 'participant_limit' });
        expect(rows('callTranscriptParticipant')).toHaveLength(PARTICIPANT_MAX);
    });

    test('état : participants seulement ; consentements et présence visibles ; l\'accord est diffusé', async () => {
        await ongoing();
        const s = await call(url(''), 'GET', as(C));
        expect(s.status).toBe(200);
        expect((s.body as { participants: Row[] }).participants.map((p) => [p.userId, p.consent, p.present])).toEqual([[B, 'accepted', true], [A, 'accepted', true], [C, 'pending', true]]);
        expect((await call(url(''), 'GET', as(D))).status).toBe(403);
        expect(notified.some((n) => n.event.type === 'consent' && n.event.userId === A && n.event.consent === 'accepted')).toBe(true);
    });

    test('liste : seulement les transcriptions dont on est participant, la perdue est signalée', async () => {
        await ongoing();
        fake.seed('callTranscript', { orgId: O1, threadId: T, livekitRoom: T, startedBy: A, startedAt: new Date('2026-11-01T10:00:00Z'), status: 'lost' });
        const lost = rows('callTranscript')[1]!;
        fake.seed('callTranscriptParticipant', { transcriptId: lost.id, userId: B, firstJoinedAt: fake.now() });
        fake.seed('callTranscript', { orgId: O1, threadId: T, livekitRoom: T, startedBy: A, startedAt: new Date('2026-10-01T10:00:00Z'), status: 'done', folderId: 'f-1' });
        const r = (await call(`${base()}/`, 'GET', as(B))).body as { transcriptions: Array<Record<string, unknown>> };
        expect(r.transcriptions.map((t) => [t.status, t.lost])).toEqual([['active', false], ['lost', true]]);
        expect((await call(`${base()}/`, 'GET', as(C))).body).toMatchObject({ transcriptions: [{ status: 'active' }] });
    });
});

describe('pause et reprise', () => {
    test('l\'auteur ou un gestionnaire met en pause puis reprend la MÊME transcription ; un autre membre : 403', async () => {
        await ongoing();
        const before = id();
        expect((await call(url('/pause'), 'POST', as(C))).status).toBe(403);
        notified.length = 0;
        const paused = await call(url('/pause'), 'POST', as(B));
        expect(paused.status).toBe(200);
        expect(paused.body).toMatchObject({ status: 'active', paused: true });
        expect(tr()).toMatchObject({ status: 'active', activeKey: T });
        expect(notified[0]!.event).toMatchObject({ type: 'paused', paused: true, userId: B });
        expect(await call(url('/pause'), 'POST', as(A))).toEqual({ status: 409, body: { error: 'transcription_paused' } });
        // le salon reste occupé : pas de seconde transcription pendant la pause
        expect((await start(A)).status).toBe(409);
        // une phrase dite juste avant la pause, encore en route, est acceptée ; les accords tiennent
        expect((await seg(B, 0)).status).toBe(201);
        const resumed = await call(url('/resume'), 'POST', as(A));
        expect(resumed.body).toMatchObject({ status: 'active', paused: false });
        expect(id()).toBe(before);
        expect(tr().pausedAt).toBeNull();
        expect(notified[notified.length - 1]!.event).toMatchObject({ type: 'resumed', paused: false });
        expect(await call(url('/resume'), 'POST', as(A))).toEqual({ status: 409, body: { error: 'transcription_not_paused' } });
        expect((await seg(B, 1)).status).toBe(201);
    });

    test('l\'arrêt d\'une transcription en pause la finalise et efface la pause ; plus de pause ensuite', async () => {
        await ongoing();
        await call(url('/pause'), 'POST', as(B));
        const stopped = await call(url('/stop'), 'POST', as(B));
        expect(stopped.body).toMatchObject({ status: 'finalizing', paused: false });
        expect(tr().pausedAt).toBeNull();
        expect(await call(url('/resume'), 'POST', as(B))).toEqual({ status: 409, body: { error: 'transcription_not_active' } });
    });

    test('le jeton LiveKit annonce la pause à un arrivant', async () => {
        await ongoing();
        await call(url('/pause'), 'POST', as(B));
        expect(await transcriptionForToken(deps, { userId: C, threadId: T })).toMatchObject({ status: 'active', paused: true });
    });
});

describe('jeton LiveKit, entretien', () => {
    test('l\'état suit le jeton : arrivée enregistrée, consentement rendu ; finalisation : seulement un ancien participant', async () => {
        await ongoing();
        expect(await transcriptionForToken(deps, { userId: D, threadId: T })).toMatchObject({ transcriptId: id(), status: 'active', consent: 'pending', startedBy: B, participantLimitReached: false });
        // le jeton informe, il n'inscrit pas (échoue si le jeton inscrit)
        expect(rows('callTranscriptParticipant').map((p) => p.userId)).not.toContain(D);
        expect(await transcriptionForToken(deps, { userId: A, threadId: T })).toMatchObject({ consent: 'accepted' });
        expect(await transcriptionForToken(deps, { userId: A, threadId: T_TEXT })).toBeNull();
        await call(url('/stop'), 'POST', as(B));
        expect(await transcriptionForToken(deps, { userId: A, threadId: T })).toMatchObject({ status: 'finalizing' });
        expect(await transcriptionForToken(deps, { userId: X, threadId: T })).toBeNull();
    });

    test('arrêt automatique : après 4 h, ou salle vide ; une panne du serveur d\'appel n\'arrête rien', async () => {
        await ongoing();
        room = null;
        fake.advance(10 * 60 * 1000);
        expect(await sweepActiveTranscripts(deps)).toBe(0);
        room = [A];
        expect(await sweepActiveTranscripts(deps)).toBe(0);
        room = [];
        expect(await sweepActiveTranscripts(deps)).toBe(1);
        expect(tr()).toMatchObject({ status: 'finalizing', endedBy: null });
        rows('callTranscript').length = 0;
        room = [A];
        await start(B);
        fake.advance(AUTO_STOP_MS);
        expect(await sweepActiveTranscripts(deps)).toBe(1);
    });
});

// ───────────────────────── Finalisation ─────────────────────────

const F = 'folder-call';

function seedFolder(over: Partial<Row> = {}, files: Array<Partial<Row>> = [{ originalName: INFO_FILE_NAME }, { originalName: MERGED_FILE_NAME }, { originalName: 'Transcription — Bob.md' }]) {
    fake.seed('folder', { id: F, orgId: O1, workspaceId: S1, parentId: 'folder-salon', ownerId: B, name: 'Transcription de l\'appel', ...over });
    for (const f of files) fake.seed('storedFile', { orgId: O1, workspaceId: S1, folderId: F, ownerId: B, threadId: T, keyVersion: 1, ...f });
    // Le dossier a été créé par l'API pour le finaliseur (POST /:id/folder) : il est celui de la transcription.
    rows('callTranscript')[0]!.pendingFolderId = String(over.id ?? F);
}

async function finalizing() {
    await ongoing();
    await seg(B, 0);
    await seg(A, 0);
    expect((await call(url('/stop'), 'POST', as(B))).status).toBe(200);
    expect(tr().finalizerUserId).toBe(B);
}
const finalize = (u = B, body: Record<string, unknown> = { folderId: F, keyVersion: 1 }) => call(url('/finalize'), 'POST', as(u), body);

describe('bail de finalisation (4.7)', () => {
    test('premier venu quand personne n\'a le bail ; le bail d\'un autre encore valide : 409 lease_held ; expiré : repris (échoue sans le test du bail)', async () => {
        await finalizing();
        expect(await call(url('/finalizer'), 'POST', as(A))).toEqual({ status: 409, body: { error: 'lease_held' } });
        expect(tr().finalizerUserId).toBe(B);
        // le titulaire renouvelle
        fake.advance(60_000);
        const renewed = await call(url('/finalizer'), 'POST', as(B));
        expect(renewed.status).toBe(200);
        expect((tr().finalizerLeaseUntil as Date).getTime()).toBe(fake.now().getTime() + LEASE_MS);
        // il disparaît : le bail expire, A le prend
        fake.advance(LEASE_MS + 1);
        expect((await call(url('/finalizer'), 'POST', as(A))).status).toBe(200);
        expect(tr().finalizerUserId).toBe(A);
        expect(await call(url('/finalizer'), 'POST', as(B))).toEqual({ status: 409, body: { error: 'lease_held' } });
    });

    test('réservé aux participants qui ont la ThreadKey ; seulement une transcription en finalisation', async () => {
        await ongoing();
        expect(await call(url('/finalizer'), 'POST', as(A))).toEqual({ status: 409, body: { error: 'transcription_not_finalizing' } });
        await call(url('/stop'), 'POST', as(B));
        fake.advance(LEASE_MS + 1);
        expect((await call(url('/finalizer'), 'POST', as(D))).status).toBe(403);
        fake.rows('threadKey').splice(0, fake.rows('threadKey').length, ...fake.rows('threadKey').filter((k) => !(k.threadId === T && k.userId === A)));
        expect(await call(url('/finalizer'), 'POST', as(A))).toEqual({ status: 409, body: { error: 'thread_key_missing' } });
        expect((await call(url('/finalizer'), 'POST', as(C))).status).toBe(200);
    });
});

const PARENT = 'folder-salon';
const folderCall = (u = B, body: Record<string, unknown> = { parentId: PARENT, name: 'Transcription de l\'appel — salon', keyVersion: 1 }) => call(url('/folder'), 'POST', as(u), body);

describe('dossier de l\'appel créé par l\'API (revue I1)', () => {
    beforeEach(() => {
        fake.seed('folder', { id: PARENT, orgId: O1, workspaceId: S1, parentId: 'root-appels', ownerId: A, name: 'salon' });
        fake.seed('folder', { id: 'root-appels', orgId: O1, workspaceId: S1, parentId: null, ownerId: A, name: 'Transcriptions d\'appels' });
    });

    test('crée le dossier AVEC ses droits (participants ALLOW, rôles DENY) avant tout fichier, propriétaire = finaliseur, enregistré en attente', async () => {
        await finalizing();
        const r = await folderCall();
        expect(r.status).toBe(201);
        const folderId = (r.body as { folderId: string }).folderId;
        expect(rows('folder').find((f) => f.id === folderId)).toMatchObject({ parentId: PARENT, workspaceId: S1, orgId: O1, ownerId: B, name: 'Transcription de l\'appel — salon' });
        expect(tr().pendingFolderId).toBe(folderId);
        const perms = rows('folderPermission').filter((p) => p.folderId === folderId);
        expect([...new Set(perms.filter((p) => p.value === 'ALLOW').map((p) => p.userId))].sort()).toEqual([A, B, C].sort());
        expect(new Set(perms.filter((p) => p.value === 'DENY').map((p) => p.roleId))).toEqual(new Set(rows('role').map((x) => x.id)));
        expect(rights).toEqual([{ users: expect.arrayContaining([A, B]), spaceId: S1, folderId }]);
        expect(tr().status).toBe('finalizing');
    });

    test('reprise : le même dossier (200), le nom redemandé est ignoré, une seule création et un seul jeu de droits', async () => {
        await finalizing();
        const first = (await folderCall()).body as { folderId: string };
        const permCount = rows('folderPermission').length;
        const again = await folderCall(B, { parentId: PARENT, name: 'Autre nom', keyVersion: 1 });
        expect(again).toEqual({ status: 200, body: { folderId: first.folderId } });
        expect(rows('folder').filter((f) => f.ownerId === B)).toHaveLength(1);
        expect(rows('folderPermission')).toHaveLength(permCount);
        // le dossier en attente a été supprimé par un participant : un nouveau est créé
        fake.setTable('folder', rows('folder').filter((f) => f.id !== first.folderId));
        const fresh = await folderCall();
        expect(fresh.status).toBe(201);
        expect((fresh.body as { folderId: string }).folderId).not.toBe(first.folderId);
        expect(tr().pendingFolderId).toBe((fresh.body as { folderId: string }).folderId);
    });

    test('seul le titulaire du bail, bail valide, transcription en finalisation, participant (échoue sans ces contrôles)', async () => {
        await ongoing();
        expect(await folderCall()).toEqual({ status: 409, body: { error: 'transcription_not_finalizing' } });
        await call(url('/stop'), 'POST', as(B));
        expect(await folderCall(A)).toEqual({ status: 403, body: { error: 'not_finalizer' } });
        expect(await folderCall(D)).toEqual({ status: 403, body: { error: 'forbidden' } });
        fake.advance(LEASE_MS + 1);
        expect(await folderCall()).toEqual({ status: 409, body: { error: 'lease_expired' } });
        expect(rows('folder').filter((f) => f.ownerId === B)).toHaveLength(0);
        expect(tr().pendingFolderId).toBeNull();
        expect(rows('folderPermission')).toHaveLength(0);
    });

    test('garde de rotation : clé périmée ou rotation exigée refusent, sans dossier ni droits (échoue sans guardThreadWriteTx)', async () => {
        await finalizing();
        expect(await folderCall(B, { parentId: PARENT, name: 'x', keyVersion: 3 })).toEqual({ status: 409, body: { error: 'key_rotated' } });
        rotationPending();
        expect(await folderCall()).toEqual({ status: 409, body: { error: 'key_rotation_required' } });
        expect(rows('folder').filter((f) => f.ownerId === B)).toHaveLength(0);
        expect(rows('folderPermission')).toHaveLength(0);
    });

    test('le parent doit être un dossier sous la racine « Transcriptions d\'appels » à la racine de l\'espace (revue M9, échoue sans ce contrôle)', async () => {
        await finalizing();
        fake.seed('folder', { id: 'racine-sans-parent', orgId: O1, workspaceId: S1, parentId: null, ownerId: A, name: 'Docs' }); // à la racine : pas de grand-parent
        fake.seed('folder', { id: 'sous-docs', orgId: O1, workspaceId: S1, parentId: 'racine-sans-parent', ownerId: A, name: 'salon' }); // grand-parent mal nommé
        fake.seed('folder', { id: 'profond', orgId: O1, workspaceId: S1, parentId: PARENT, ownerId: A, name: 'trop profond' }); // grand-parent = salon, pas la racine
        for (const parentId of ['racine-sans-parent', 'sous-docs', 'profond', 'root-appels']) expect(await folderCall(B, { parentId, name: 'x', keyVersion: 1 }), parentId).toEqual({ status: 409, body: { error: 'folder_invalid' } });
        expect(rows('folder').filter((f) => f.ownerId === B)).toHaveLength(0);
        expect((await folderCall()).status).toBe(201);
    });

    test('parent hors de l\'espace du salon ou inconnu : 409 folder_invalid ; nom ou corps invalide : 400', async () => {
        await finalizing();
        fake.seed('folder', { id: 'autre-espace', orgId: O1, workspaceId: 'space-x', parentId: null, ownerId: A, name: 'x' });
        for (const parentId of ['autre-espace', 'inconnu']) expect(await folderCall(B, { parentId, name: 'x', keyVersion: 1 })).toEqual({ status: 409, body: { error: 'folder_invalid' } });
        for (const body of [{}, { parentId: PARENT, name: 'a/b', keyVersion: 1 }, { parentId: PARENT, name: 'a:b', keyVersion: 1 }, { parentId: PARENT, name: '', keyVersion: 1 }, { parentId: PARENT, name: 'x', keyVersion: 1, extra: 1 }]) expect((await folderCall(B, body)).status).toBe(400);
        expect(rows('folder').filter((f) => f.ownerId === B)).toHaveLength(0);
    });

    test('finalisation : seul le dossier en attente passe, les droits sont resynchronisés (un participant sans clé les perd)', async () => {
        await finalizing();
        const folderId = ((await folderCall()).body as { folderId: string }).folderId;
        for (const n of [INFO_FILE_NAME, MERGED_FILE_NAME]) fake.seed('storedFile', { orgId: O1, workspaceId: S1, folderId, ownerId: B, threadId: T, keyVersion: 1, originalName: n });
        // C perd la clé du salon avant la fin
        fake.setTable('threadKey', rows('threadKey').filter((k) => !(k.threadId === T && k.userId === C)));
        expect(await finalize(B, { folderId: 'autre-dossier', keyVersion: 1 })).toEqual({ status: 409, body: { error: 'folder_invalid' } });
        const done = await finalize(B, { folderId, keyVersion: 1 });
        expect(done.status).toBe(200);
        expect(tr()).toMatchObject({ status: 'done', folderId, pendingFolderId: null });
        expect(rows('folderPermission').some((p) => p.userId === C)).toBe(false);
        expect(rows('folderPermission').some((p) => p.userId === A && p.value === 'ALLOW')).toBe(true);
    });

    test('rotation de clé en cours de route : les fichiers sous l\'ancienne version font refuser la finalisation, le dossier reste (l\'app les remplace)', async () => {
        await finalizing();
        const folderId = ((await folderCall()).body as { folderId: string }).folderId;
        for (const n of [INFO_FILE_NAME, MERGED_FILE_NAME]) fake.seed('storedFile', { orgId: O1, workspaceId: S1, folderId, ownerId: B, threadId: T, keyVersion: 1, originalName: n });
        fake.rows('thread').find((t) => t.id === T)!.keyVersion = 2;
        expect(await finalize(B, { folderId, keyVersion: 2 })).toEqual({ status: 409, body: { error: 'folder_invalid' } });
        expect((await folderCall(B, { parentId: PARENT, name: 'x', keyVersion: 2 })).body).toEqual({ folderId });
    });
});

describe('finalisation (4.7, 4.9)', () => {
    test('seul le titulaire du bail finalise, bail valide ; sinon rien ne change', async () => {
        await finalizing();
        seedFolder();
        expect(await finalize(A)).toEqual({ status: 403, body: { error: 'not_finalizer' } });
        fake.advance(LEASE_MS + 1);
        expect(await finalize(B)).toEqual({ status: 409, body: { error: 'lease_expired' } });
        expect(tr().status).toBe('finalizing');
        expect(rows('folderPermission')).toHaveLength(0);
        expect(rows('callTranscriptSegment')).toHaveLength(2);
    });

    test('garde de rotation : clé périmée ou rotation exigée refusent la finalisation, sans droits ni purge (échoue sans guardThreadWriteTx)', async () => {
        await finalizing();
        seedFolder();
        expect(await finalize(B, { folderId: F, keyVersion: 3 })).toEqual({ status: 409, body: { error: 'key_rotated' } });
        rotationPending();
        expect(await finalize()).toEqual({ status: 409, body: { error: 'key_rotation_required' } });
        expect(tr().status).toBe('finalizing');
        expect(rows('folderPermission')).toHaveLength(0);
        expect(rows('callTranscriptSegment')).toHaveLength(2);
        expect(rights).toHaveLength(0);
    });

    test('dossier refusé : autre propriétaire, racine, autre espace, déjà utilisé, droits déjà posés, sous-dossier', async () => {
        await finalizing();
        const cases: Array<[string, () => void]> = [
            ['propriétaire', () => seedFolder({ ownerId: C })],
            ['racine', () => seedFolder({ parentId: null })],
            ['espace', () => seedFolder({ workspaceId: 'autre-espace' })],
            ['pas le dossier en attente (créé hors de l\'API)', () => { seedFolder(); rows('callTranscript')[0]!.pendingFolderId = 'autre'; }],
            ['aucun dossier en attente', () => { seedFolder(); rows('callTranscript')[0]!.pendingFolderId = null; }],
            ['sous-dossier', () => { seedFolder(); fake.seed('folder', { id: 'sub', orgId: O1, workspaceId: S1, parentId: F, ownerId: B }); }],
            ['déjà une transcription', () => { seedFolder(); fake.seed('callTranscript', { orgId: O1, threadId: T_TEXT, livekitRoom: 'x', startedBy: A, startedAt: fake.now(), status: 'done', folderId: F }); }],
        ];
        for (const [name, seed] of cases) {
            for (const m of ['folder', 'storedFile', 'folderPermission']) fake.setTable(m, []);
            rows('callTranscript').splice(1);
            seed();
            expect(await finalize(), name).toEqual({ status: 409, body: { error: 'folder_invalid' } });
        }
        expect(tr().status).toBe('finalizing');
        expect(await finalize(B, { folderId: 'inconnu', keyVersion: 1 })).toEqual({ status: 409, body: { error: 'folder_invalid' } });
    });

    test('fichiers refusés : pas du finaliseur, pas des fichiers du salon, mauvaise version de clé, nom inconnu ; informations et fusionnée obligatoires', async () => {
        await finalizing();
        const bad: Array<[string, Partial<Row>, string]> = [
            ['propriétaire', { ownerId: C }, 'folder_invalid'],
            ['threadId absent', { threadId: null }, 'folder_invalid'],
            ['autre salon', { threadId: T_TEXT }, 'folder_invalid'],
            ['version de clé', { keyVersion: 2 }, 'folder_invalid'],
            ['nom', { originalName: 'photo.png' }, 'folder_invalid'],
        ];
        for (const [name, override, code] of bad) {
            for (const m of ['folder', 'storedFile']) fake.setTable(m, []);
            seedFolder({}, [{ originalName: INFO_FILE_NAME }, { originalName: MERGED_FILE_NAME }, { originalName: 'Transcription — Bob.md', ...override }]);
            expect(await finalize(), name).toEqual({ status: 409, body: { error: code } });
        }
        for (const m of ['folder', 'storedFile']) fake.setTable(m, []);
        seedFolder({}, [{ originalName: INFO_FILE_NAME }]);
        expect(await finalize()).toEqual({ status: 409, body: { error: 'folder_incomplete' } });
        expect(tr().status).toBe('finalizing');
    });

    test('succès : droits (participants ALLOW, rôles DENY), un retiré sans clé exclu, segments supprimés, état done, évènement', async () => {
        await finalizing();
        // C était présente sans accord ; elle a été retirée du salon en cours d'appel : sa clé a disparu
        fake.setTable('threadKey', rows('threadKey').filter((k) => !(k.threadId === T && k.userId === C)));
        seedFolder();
        const r = await finalize();
        expect(r.status).toBe(200);
        expect(r.body).toEqual({ transcriptId: id(), folderId: F, participants: 2 });
        const perms = rows('folderPermission');
        const allow = perms.filter((p) => p.value === 'ALLOW');
        const deny = perms.filter((p) => p.value === 'DENY');
        expect([...new Set(allow.map((p) => p.userId))].sort()).toEqual([A, B]);
        expect(allow.filter((p) => p.userId === A).map((p) => p.permission).sort()).toEqual(['FILE_DELETE', 'READ', 'UPLOAD', 'VIEW', 'WRITE']);
        expect(allow.every((p) => p.roleId === null && p.folderId === F)).toBe(true);
        const roles = rows('role').map((x) => x.id);
        expect([...new Set(deny.map((p) => p.roleId))].sort()).toEqual([...roles].sort());
        expect(deny.every((p) => p.userId === null)).toBe(true);
        expect(deny.filter((p) => p.roleId === roles[0]).map((p) => p.permission).sort()).toEqual(['FILE_DELETE', 'FILE_ORGANIZE', 'READ', 'SHARE', 'UPLOAD', 'VIEW', 'WRITE']);
        expect(tr()).toMatchObject({ status: 'done', folderId: F, activeKey: null });
        expect(rows('callTranscriptSegment')).toHaveLength(0);
        expect(rights).toEqual([{ users: expect.arrayContaining([A, B]), spaceId: S1, folderId: F }]);
        expect(notified[notified.length - 1]!.event).toMatchObject({ type: 'done', folderId: F });
        // la transcription terminée ne se finalise plus, et ne se relit plus
        expect(await finalize()).toEqual({ status: 409, body: { error: 'transcription_not_finalizing' } });
        expect((await call(url('/segments'), 'GET', as(A))).status).toBe(410);
        // le dossier est visible dans la liste, avec son identifiant, pour ses participants seulement
        const list = (await call(`${base()}/`, 'GET', as(A))).body as { transcriptions: Array<Record<string, unknown>> };
        expect(list.transcriptions[0]).toMatchObject({ status: 'done', folderId: F });
    });

    test('un membre retiré (clé supprimée) perd ses droits sur les dossiers existants, les autres les gardent', async () => {
        await finalizing();
        seedFolder();
        expect((await finalize()).status).toBe(200);
        const before = rows('folderPermission').length;
        const removed = await revokeTranscriptAccess(fake.asDb(), [T], [B]);
        expect(removed).toBe(5);
        expect(rows('folderPermission')).toHaveLength(before - 5);
        expect(rows('folderPermission').some((p) => p.userId === B)).toBe(false);
        expect(rows('folderPermission').some((p) => p.userId === A)).toBe(true);
        expect(await revokeTranscriptAccess(fake.asDb(), [], [B])).toBe(0);
        expect(await revokeTranscriptAccess(fake.asDb(), [T], [])).toBe(0);
    });

    test('corps invalide : 400', async () => {
        await finalizing();
        for (const body of [{}, { folderId: F }, { folderId: F, keyVersion: 1, extra: 1 }]) expect((await finalize(B, body)).status).toBe(400);
    });
});
